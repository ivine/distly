import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getAllSettings } from './db';
import { secretKeyFingerprint } from './crypto-box';
import { logOperation } from './auth';
import { assertSafeZipEntryName, listZipStore, type ZipEntrySpec } from './zip-store';
import { extractZipEntriesInWorker, writeZipStoreInWorker, type ZipJobProgress } from './zip-jobs';
import { decryptStorageConfig, downloadPackageToFile, getStorageTarget, localPackagePath, removePackageAsync, writePackageAsync, type StorageTarget } from './storage';
import { beginMaintenance } from './maintenance';

export const BACKUP_FORMAT_VERSION = 1;
const STORAGE_PKG_PREFIX = 'storage-packages/';

interface ManifestFile { storageId: string; storageKey: string; entryName: string; size: number }
interface BackupManifest {
  formatVersion: number;
  appVersion: string;
  dbSchemaVersion: number;
  type: 'light' | 'full';
  createdAt: string;
  secretKeyFingerprint: string;
  counts: { apps: number; versions: number; builds: number };
  files?: ManifestFile[];
}

export interface BackupProgressInfo {
  id: string;
  kind: 'create' | 'restore';
  phase: string;
  processedBytes: number;
  totalBytes: number;
  entryName?: string;
  updatedAt: string;
}

const progressByDb = new Map<Database, BackupProgressInfo>();
export function getBackupProgress(db: Database): BackupProgressInfo | null {
  return progressByDb.get(db) || null;
}

function trackProgress(db: Database, info: Omit<BackupProgressInfo, 'id' | 'updatedAt'>, id: string) {
  progressByDb.set(db, { ...info, id, updatedAt: new Date().toISOString() });
}

function listFilesRecursive(dir: string, prefix: string, out: ZipEntrySpec[]) {
  if (!existsSync(dir)) return;
  const { readdirSync } = require('node:fs') as typeof import('node:fs');
  const files = (readdirSync(dir, { withFileTypes: true }) as import('node:fs').Dirent[]).sort((a, b) => a.name.localeCompare(b.name));
  for (const f of files) {
    const full = join(dir, f.name);
    if (f.isDirectory()) listFilesRecursive(full, `${prefix}${f.name}/`, out);
    else if (f.isFile()) out.push({ name: `${prefix}${f.name}`, filePath: full });
  }
}

function entryNameForStorage(storageId: string, storageKey: string, used: Set<string>): string {
  const cleanKey = storageKey.split('/').map((s) => encodeURIComponent(s)).join('/');
  let name = `${STORAGE_PKG_PREFIX}${encodeURIComponent(storageId)}/${cleanKey}`;
  let n = 1;
  while (used.has(name)) name = `${STORAGE_PKG_PREFIX}${encodeURIComponent(storageId)}/${n++}-${cleanKey}`;
  used.add(name);
  return name;
}

export async function createLocalBackup(
  db: Database,
  dataDir: string,
  type: 'light' | 'full',
  envKey?: string,
  origin: 'manual' | 'auto' = 'manual',
  onProgress?: (p: ZipJobProgress) => void,
) {
  const backupsDir = join(dataDir, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const id = crypto.randomUUID();
  const name = `distly-${type}-${ts}.zip`;
  const zipPath = join(backupsDir, name);
  const snapPath = join(dataDir, 'temp', `snap-${id}.db`);
  try {
    db.query(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`).run();
    const maxMig = (db.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v || 1;
    const counts = {
      apps: (db.query('SELECT COUNT(*) AS n FROM apps').get() as { n: number }).n,
      versions: (db.query('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
      builds: (db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n,
    };
    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: '0.1.0',
      dbSchemaVersion: maxMig,
      type,
      createdAt: new Date().toISOString(),
      secretKeyFingerprint: secretKeyFingerprint(db, envKey),
      counts,
    };
    const entries: ZipEntrySpec[] = [
      { name: 'manifest.json', data: Buffer.from('{}') },
      { name: 'distly.db', filePath: snapPath },
    ];
    listFilesRecursive(join(dataDir, 'icons'), 'icons/', entries);
    if (type === 'full') {
      const used = new Set<string>();
      const rows = db.query('SELECT DISTINCT storage_id, storage_key FROM builds ORDER BY storage_id, storage_key').all() as { storage_id: string; storage_key: string }[];
      manifest.files = [];
      for (const r of rows) {
        const target = getStorageTarget(db, dataDir, r.storage_id, envKey);
        if (target.driver !== 'local') continue;
        const src = localPackagePath(target, r.storage_key);
        if (!existsSync(src)) {
          logOperation(db, 'backup.missing_source', { storageId: r.storage_id, storageKey: r.storage_key });
          throw new Error(`完整备份失败：本地安装包文件缺失 (storageId=${r.storage_id}, storageKey=${r.storage_key})`);
        }
        const entryName = entryNameForStorage(r.storage_id, r.storage_key, used);
        entries.push({ name: entryName, filePath: src });
        manifest.files.push({ storageId: r.storage_id, storageKey: r.storage_key, entryName, size: statSync(src).size });
      }
    }
    (entries[0].data as Buffer) = Buffer.from(JSON.stringify(manifest, null, 2));
    await writeZipStoreInWorker(zipPath, entries, (p) => {
      trackProgress(db, { kind: 'create', ...p }, id);
      onProgress?.(p);
    });
    const size = statSync(zipPath).size;
    db.query('INSERT INTO backup_records (id, name, type, size, manifest_json, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, name, type, size, JSON.stringify(manifest), manifest.createdAt, origin,
    );
    logOperation(db, 'backup.create', { id, type, size, counts });
    return { id, name, type, size, manifest };
  } catch (err) {
    if (existsSync(zipPath)) {
      try { unlinkSync(zipPath); } catch {}
    }
    throw err;
  } finally {
    if (existsSync(snapPath)) unlinkSync(snapPath);
  }
}

export async function createConfiguredBackup(
  db: Database,
  dataDir: string,
  type: 'light' | 'full',
  opts: { envKey?: string; remoteStorageId?: string; origin?: 'manual' | 'auto' } = {},
) {
  const settings = getAllSettings(db);
  const rec = await createLocalBackup(db, dataDir, type, opts.envKey, opts.origin || 'manual');
  const remoteId = (opts.remoteStorageId ?? String(settings.backupStorageId || '')).trim();
  if (remoteId && remoteId !== 'local') {
    try {
      const target = getStorageTarget(db, dataDir, remoteId, opts.envKey);
      const key = `backups/${rec.name}`;
      await writePackageAsync(target, key, join(dataDir, 'backups', rec.name));
      db.query('UPDATE backup_records SET remote_storage_id = ?, remote_key = ? WHERE id = ?').run(remoteId, key, rec.id);
    } catch (err) {
      logOperation(db, 'backup.remote_failed', { id: rec.id, error: (err as Error).message });
      throw new Error(`本地备份已生成，但写入远程备份目标失败: ${(err as Error).message}`);
    }
  }
  if (opts.origin === 'auto') {
    const keepRaw = settings.backupKeep;
    const keep = keepRaw === undefined || keepRaw === null || keepRaw === '' ? 7 : Math.max(0, Number(keepRaw) || 0);
    await pruneAutoBackups(db, dataDir, keep, opts.envKey);
  }
  return { ...rec, remoteStorageId: remoteId || null };
}

export async function pruneAutoBackups(db: Database, dataDir: string, keep: number, envKey?: string): Promise<number> {
  const rows = db.query("SELECT id, name, remote_storage_id, remote_key FROM backup_records WHERE origin = 'auto' ORDER BY created_at DESC, rowid DESC").all() as { id: string; name: string; remote_storage_id: string | null; remote_key: string | null }[];
  let removed = 0;
  for (const r of rows.slice(Math.max(0, keep))) {
    const local = join(dataDir, 'backups', r.name);
    if (existsSync(local)) unlinkSync(local);
    if (r.remote_storage_id && r.remote_key) {
      try {
        await removePackageAsync(getStorageTarget(db, dataDir, r.remote_storage_id, envKey), r.remote_key);
      } catch {}
    }
    db.query('DELETE FROM backup_records WHERE id = ?').run(r.id);
    removed++;
  }
  return removed;
}

export interface RestoreHooks {
  failWriteIndex?: number;
  failDbCommit?: boolean;
  beforeFileApply?: () => Promise<void> | void;
  beforeDbCommit?: () => Promise<void> | void;
}

function rollbackFiles(applied: { dest: string; tmp: string; backup: string; hadOriginal: boolean }[]) {
  for (const item of [...applied].reverse()) {
    try {
      if (existsSync(item.dest)) unlinkSync(item.dest);
      if (item.hadOriginal && existsSync(item.backup)) renameSync(item.backup, item.dest);
    } catch {}
    try { if (existsSync(item.tmp)) unlinkSync(item.tmp); } catch {}
  }
}

export async function restoreLocalBackup(
  db: Database,
  dataDir: string,
  backupId: string,
  envKey?: string,
  opts: { hooks?: RestoreHooks } = {},
) {
  const rec = db.query('SELECT * FROM backup_records WHERE id = ?').get(backupId) as { id: string; name: string; type: string; remote_storage_id?: string | null; remote_key?: string | null } | null;
  if (!rec) throw new Error('备份记录不存在');
  const zipPath = join(dataDir, 'backups', rec.name);
  if (!existsSync(zipPath)) {
    if (!rec.remote_storage_id || !rec.remote_key) throw new Error('本地备份文件已不存在');
    await downloadPackageToFile(getStorageTarget(db, dataDir, rec.remote_storage_id, envKey), rec.remote_key, zipPath);
  }

  const release = await beginMaintenance(db);
  const tmpDir = join(dataDir, 'temp', `restore-${crypto.randomUUID()}`);
  const restoreId = crypto.randomUUID();
  try {
    mkdirSync(tmpDir, { recursive: true });
    const entries = listZipStore(zipPath);
    const seen = new Set<string>();
    for (const e of entries) {
      assertSafeZipEntryName(e.name);
      if (seen.has(e.name)) throw new Error(`备份包含重复条目: ${e.name}`);
      seen.add(e.name);
    }
    const manifestEntry = entries.find((e) => e.name === 'manifest.json');
    const dbEntry = entries.find((e) => e.name === 'distly.db');
    if (!manifestEntry || !dbEntry) throw new Error('备份包缺少 manifest.json 或 distly.db');

    const totalBytes = entries.reduce((s, e) => s + e.size, 0);
    const fsStats = statfsSync(tmpDir);
    if (fsStats.bavail * fsStats.bsize < totalBytes * 2) throw new Error(`临时目录可用空间不足，无法预检全部 ${totalBytes} 字节备份内容`);
    const stageRoot = join(tmpDir, 'stage');
    await extractZipEntriesInWorker(
      zipPath,
      entries.map((entry) => ({ entry, destPath: join(stageRoot, entry.name) })),
      (p) => trackProgress(db, { kind: 'restore', ...p, phase: `verify-${p.phase}` }, restoreId),
    );

    const manifest = JSON.parse(readFileSync(join(stageRoot, 'manifest.json'), 'utf8')) as BackupManifest;
    if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) throw new Error(`不支持的备份格式版本 ${manifest.formatVersion}`);
    const maxMig = (db.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v || 1;
    if (!Number.isInteger(Number(manifest.dbSchemaVersion)) || Number(manifest.dbSchemaVersion) > maxMig) throw new Error(`备份数据库迁移版本 ${manifest.dbSchemaVersion} 高于当前服务支持的 ${maxMig}，拒绝恢复`);

    const currentFp = secretKeyFingerprint(db, envKey);
    if (manifest.secretKeyFingerprint && manifest.secretKeyFingerprint !== currentFp) {
      throw new Error('备份加密密钥指纹与当前实例不一致（缺少原 DISTLY_SECRET_KEY 或密钥不同），已中止恢复且未修改数据');
    }

    const stagedDbPath = join(stageRoot, 'distly.db');
    const localRootByStorage = new Map<string, string>();
    const expectedLocalPairs = new Set<string>();
    const snapDb = new Database(stagedDbPath, { readonly: true });
    try {
      const quick = snapDb.query('PRAGMA quick_check').get() as Record<string, string>;
      if (!Object.values(quick).includes('ok')) throw new Error('备份数据库 quick_check 校验失败');
      const snapMig = (snapDb.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v || 0;
      if (snapMig > maxMig) throw new Error(`备份数据库实际迁移版本 ${snapMig} 不受支持`);
      const tables = new Set((snapDb.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
      for (const t of ['apps', 'versions', 'builds', 'storages', 'kv']) if (!tables.has(t)) throw new Error(`备份数据库缺少表 ${t}`);
      for (const r of snapDb.query('SELECT id, driver, config_json FROM storages').all() as { id: string; driver: string; config_json: string }[]) {
        if (r.driver === 'local') {
          const cfg = decryptStorageConfig(snapDb, r.config_json, envKey);
          localRootByStorage.set(r.id, (cfg.path as string) || join(dataDir, 'packages'));
        }
      }
      for (const b of snapDb.query('SELECT DISTINCT storage_id, storage_key FROM builds').all() as { storage_id: string; storage_key: string }[]) {
        if (localRootByStorage.has(b.storage_id)) expectedLocalPairs.add(JSON.stringify([b.storage_id, b.storage_key]));
      }
    } finally {
      snapDb.close();
    }

    const fileOps: { staged: string; dest: string; expectedSize?: number }[] = [];
    for (const e of entries) {
      if (e.name.startsWith('icons/')) {
        fileOps.push({ staged: join(stageRoot, e.name), dest: join(dataDir, e.name) });
      }
    }
    const isFull = manifest.type === 'full' || rec.type === 'full';
    if (isFull) {
      if (Array.isArray(manifest.files)) {
        const seenPairs = new Set<string>();
        const seenEntries = new Set<string>();
        for (const mf of manifest.files) {
          if (!mf || typeof mf.storageId !== 'string' || typeof mf.storageKey !== 'string' || !mf.storageKey) throw new Error('备份文件清单条目格式非法');
          if (isAbsolute(mf.storageKey) || mf.storageKey.includes('\\') || mf.storageKey.split('/').some((s) => s === '' || s === '.' || s === '..')) {
            throw new Error(`备份清单 storageKey 相对路径非法: ${mf.storageKey}`);
          }
          if (typeof mf.entryName !== 'string' || !mf.entryName.startsWith(STORAGE_PKG_PREFIX)) throw new Error(`备份清单条目路径非法: ${mf.entryName}`);
          if (!Number.isInteger(mf.size) || mf.size < 0) throw new Error(`备份清单文件大小非法: ${mf.entryName}`);
          const pairKey = JSON.stringify([mf.storageId, mf.storageKey]);
          if (seenPairs.has(pairKey) || seenEntries.has(mf.entryName)) throw new Error(`备份清单包含重复条目: ${mf.entryName}`);
          seenPairs.add(pairKey);
          seenEntries.add(mf.entryName);

          const localRoot = localRootByStorage.get(mf.storageId);
          if (!localRoot) throw new Error(`备份清单引用的本地存储不在快照本地存储映射中: ${mf.storageId}`);
          const entry = entries.find((e) => e.name === mf.entryName);
          if (!entry || entry.size !== mf.size) throw new Error(`备份清单引用的包条目缺失或大小不符: ${mf.entryName}`);
          const staged = join(stageRoot, mf.entryName);
          const dest = localPackagePath({ rootDir: localRoot } as StorageTarget, mf.storageKey);
          const rootResolved = resolve(localRoot);
          const destResolved = resolve(dest);
          if (destResolved !== rootResolved && !destResolved.startsWith(rootResolved + sep)) throw new Error(`恢复目标路径越界: ${dest}`);
          fileOps.push({ staged, dest: destResolved, expectedSize: mf.size });
        }
        if (seenPairs.size !== expectedLocalPairs.size || [...expectedLocalPairs].some((k) => !seenPairs.has(k))) {
          throw new Error('备份文件清单与快照本地构建记录不一致（存在缺失或多余条目）');
        }
      } else {
        for (const e of entries) {
          if (e.name.startsWith('packages/')) fileOps.push({ staged: join(stageRoot, e.name), dest: join(dataDir, e.name) });
        }
      }
    }
    for (const op of fileOps) {
      if (!existsSync(op.staged)) throw new Error('预检暂存文件缺失');
      if (op.expectedSize !== undefined && statSync(op.staged).size !== op.expectedSize) throw new Error(`暂存包大小与清单不一致: ${op.staged}`);
      const rel = relative(dataDir, op.dest);
      if (op.expectedSize === undefined && (rel.startsWith('..') || rel.startsWith('/') || isAbsolute(rel))) {
        throw new Error(`恢复目标路径越界: ${op.dest}`);
      }
    }

    const safetySnap = join(dataDir, 'backups', `pre-restore-${Date.now()}.db`);
    db.query(`VACUUM INTO '${safetySnap.replace(/'/g, "''")}'`).run();
    await opts.hooks?.beforeFileApply?.();

    const applied: { dest: string; tmp: string; backup: string; hadOriginal: boolean }[] = [];
    try {
      for (let i = 0; i < fileOps.length; i++) {
        if (opts.hooks?.failWriteIndex === i) throw new Error(`模拟第 ${i} 个文件写入失败`);
        const op = fileOps[i];
        mkdirSync(dirname(op.dest), { recursive: true });
        const tmp = `${op.dest}.restore-${crypto.randomUUID()}.tmp`;
        const backup = `${op.dest}.restore-bak-${crypto.randomUUID()}`;
        const hadOriginal = existsSync(op.dest);
        try {
          copyFileSync(op.staged, tmp);
          if (statSync(tmp).size !== statSync(op.staged).size) throw new Error(`暂存文件复制不完整: ${op.dest}`);
          if (hadOriginal) renameSync(op.dest, backup);
          applied.push({ dest: op.dest, tmp, backup, hadOriginal });
          renameSync(tmp, op.dest);
        } catch (itemErr) {
          try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
          throw itemErr;
        }
      }
    } catch (err) {
      rollbackFiles(applied);
      throw new Error(`恢复文件替换失败，已回滚现有文件: ${(err as Error).message}`);
    }

    try {
      await opts.hooks?.beforeDbCommit?.();
      db.run(`ATTACH DATABASE '${stagedDbPath.replace(/'/g, "''")}' AS bak`);
      try {
        const tables = ['app_tags', 'tags', 'source_members', 'builds', 'versions', 'apps', 'storages', 'sources', 'deleted_builds', 'upload_tokens'];
        const tx = db.transaction(() => {
          if (opts.hooks?.failDbCommit) throw new Error('模拟数据库更新失败');
          for (const t of tables) db.run(`DELETE FROM main.${t}`);
          const parentOrder = ['tags', 'apps', 'storages', 'sources', 'versions', 'builds', 'source_members', 'app_tags', 'deleted_builds', 'upload_tokens'];
          for (const t of parentOrder) db.run(`INSERT INTO main.${t} SELECT * FROM bak.${t}`);
          const bakKv = db.query('SELECT key, value FROM bak.kv').all() as { key: string; value: string }[];
          const currentKv = new Map((db.query('SELECT key, value FROM main.kv').all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
          for (const row of bakKv) {
            if (row.key === 'secret_key' || row.key === 'admin_token_hash' || row.key === 'maintenance_mode') continue;
            currentKv.set(row.key, row.value);
          }
          for (const [k, v] of currentKv.entries()) {
            db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
          }
        });
        tx();
      } finally {
        db.run('DETACH DATABASE bak');
      }
    } catch (err) {
      rollbackFiles(applied);
      throw new Error(`恢复数据库更新失败，已回滚文件与数据库: ${(err as Error).message}`);
    }

    const missing: string[] = [];
    try {
      for (const item of applied) {
        if (item.hadOriginal && existsSync(item.backup)) unlinkSync(item.backup);
      }
      const bRows = db.query('SELECT storage_key, storage_id FROM builds').all() as { storage_key: string; storage_id: string }[];
      for (const b of bRows) {
        try {
          const target = getStorageTarget(db, dataDir, b.storage_id, envKey);
          if (target.driver === 'local' && !existsSync(localPackagePath(target, b.storage_key))) missing.push(b.storage_key);
        } catch {
          missing.push(`storage:${b.storage_id}`);
        }
      }
      logOperation(db, 'backup.restore', { backupId, type: rec.type, missingCount: missing.length });
    } catch (cleanupErr) {
      console.error('恢复已提交，但提交后清理或检查出现异常:', (cleanupErr as Error).message);
    }
    return { ok: true, restoredType: manifest.type, missingFiles: missing, safetyBackup: basename(safetySnap) };
  } finally {
    release();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
