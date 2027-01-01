import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { ensureDataDirs } from './config';

const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'macos')),
        bundle_id TEXT NOT NULL,
        name TEXT NOT NULL,
        custom_name TEXT,
        icon_path TEXT,
        custom_icon_path TEXT,
        min_os_version TEXT,
        description TEXT NOT NULL DEFAULT '',
        homepage TEXT,
        source_url TEXT,
        is_favorite INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        include_in_global_source INTEGER NOT NULL DEFAULT 1,
        settings_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, bundle_id)
      );
      CREATE TABLE versions (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(app_id, version)
      );
      CREATE TABLE builds (
        id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
        build_number TEXT NOT NULL,
        original_build_number TEXT,
        changelog TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL UNIQUE,
        file_size INTEGER NOT NULL,
        original_filename TEXT NOT NULL,
        storage_id TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'published',
        source TEXT NOT NULL DEFAULT 'web',
        upload_token_id TEXT,
        upload_token_name TEXT,
        locked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(version_id, build_number)
      );
      CREATE INDEX idx_versions_app ON versions(app_id);
      CREATE INDEX idx_builds_version ON builds(version_id);
      CREATE TABLE deleted_builds (
        app_id TEXT NOT NULL,
        version TEXT NOT NULL,
        build_number TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY(app_id, version, build_number)
      );
      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        principal_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE upload_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        app_ids_json TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        revoked_at TEXT,
        expires_at TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE storages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        driver TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        icon_url TEXT,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        is_global INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE source_members (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'latest' CHECK (mode IN ('latest', 'pinned')),
        pinned_build_id TEXT REFERENCES builds(id) ON DELETE RESTRICT,
        PRIMARY KEY(source_id, app_id)
      );
      CREATE TABLE upload_tasks (
        id TEXT PRIMARY KEY,
        token_id TEXT,
        token_name TEXT,
        original_filename TEXT NOT NULL,
        temp_path TEXT NOT NULL,
        total_size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        missing_fields_json TEXT NOT NULL DEFAULT '[]',
        prefill_json TEXT NOT NULL DEFAULT '{}',
        changelog TEXT NOT NULL DEFAULT '',
        error_message TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE operation_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#3b82f6'
      );
      CREATE TABLE app_tags (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY(app_id, tag_id)
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE chunk_sessions (
        id TEXT PRIMARY KEY,
        token_id TEXT,
        filename TEXT NOT NULL,
        total_size INTEGER NOT NULL,
        chunk_size INTEGER NOT NULL,
        expected_sha256 TEXT,
        status TEXT NOT NULL DEFAULT 'uploading',
        result_json TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE chunk_parts (
        session_id TEXT NOT NULL REFERENCES chunk_sessions(id) ON DELETE CASCADE,
        part_index INTEGER NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY(session_id, part_index)
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE backup_records (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE backup_records ADD COLUMN remote_storage_id TEXT;
      ALTER TABLE backup_records ADD COLUMN remote_key TEXT;
      ALTER TABLE backup_records ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
    `,
  },
];

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  siteName: 'Distly',
  autoIncrement: false,
  autoPublish: true,
  maxFileSize: 10 * 1024 * 1024 * 1024,
  concurrency: 3,
  chunkSize: 10 * 1024 * 1024,
  resumeEnabled: true,
  uploadRetentionHours: 24,
  cleanupEnabled: false,
  cleanupKeepVersions: 10,
  cleanupKeepBuilds: 5,
  logRetentionDays: 30,
  theme: 'system',
  language: 'zh-CN',
  baseUrl: '',
  backupEnabled: false,
  backupType: 'light',
  backupTime: '02:00',
  backupKeep: 7,
  backupStorageId: '',
};

export function openDb(dataDir: string): Database {
  ensureDataDirs(dataDir);
  const db = new Database(join(dataDir, 'distly.db'), { create: true });
  db.run('PRAGMA journal_mode = WAL;');
  db.run('PRAGMA foreign_keys = ON;');
  db.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);');
  const applied = new Set(
    (db.query('SELECT version FROM schema_migrations').all() as { version: number }[]).map((r) => r.version),
  );
  for (const m of MIGRATIONS) {
    if (!applied.has(m.version)) {
      const run = db.transaction(() => {
        db.run(m.sql);
        db.query('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(m.version, new Date().toISOString());
      });
      run();
    }
  }
  seedDefaults(db);
  return db;
}

const GLOBAL_SOURCE_DESCRIPTION = 'Distly 全局软件源，默认收录所有平台的应用';
const LEGACY_GLOBAL_SOURCE_DESCRIPTION = 'Distly 全局软件源，默认收录 iOS 应用';

function seedDefaults(db: Database): void {
  const now = new Date().toISOString();
  db.query('INSERT OR IGNORE INTO storages (id, name, driver, config_json, is_default, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
    'local-default',
    'Local 默认存储',
    'local',
    '{}',
    now,
  );
  db.query(
    'INSERT OR IGNORE INTO sources (id, slug, name, description, enabled, is_global, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)',
  ).run('source-global', 'global', '全局兼容源', GLOBAL_SOURCE_DESCRIPTION, now);
  db.query('UPDATE sources SET description = ? WHERE is_global = 1 AND description = ?').run(
    GLOBAL_SOURCE_DESCRIPTION,
    LEGACY_GLOBAL_SOURCE_DESCRIPTION,
  );
  db.query('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run('settings', JSON.stringify(DEFAULT_SETTINGS));
}

export function getSetting<T = unknown>(db: Database, key: string): T | undefined {
  const row = db.query('SELECT value FROM kv WHERE key = ?').get('settings') as { value: string } | null;
  const all = row ? (JSON.parse(row.value) as Record<string, unknown>) : { ...DEFAULT_SETTINGS };
  return (all[key] as T) ?? (DEFAULT_SETTINGS[key] as T | undefined);
}

export function getAllSettings(db: Database): Record<string, unknown> {
  const row = db.query('SELECT value FROM kv WHERE key = ?').get('settings') as { value: string } | null;
  const saved = row ? (JSON.parse(row.value) as Record<string, unknown>) : {};
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function updateSettings(db: Database, patch: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...getAllSettings(db), ...patch };
  db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    'settings',
    JSON.stringify(merged),
  );
  return merged;
}

export function getKv(db: Database, key: string): string | null {
  const r = db.query('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | null;
  return r?.value ?? null;
}

export function setKv(db: Database, key: string, value: string): void {
  db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
