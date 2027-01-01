import type { Database } from 'bun:sqlite';
import { getSetting } from './db';
import { logOperation } from './auth';
import { compareBuildNumbers, compareVersions } from './versioning';
import { getStorageTarget } from './storage';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { recycleBuildFile } from './recycle';

export interface CleanupCandidate {
  buildId: string;
  appId: string;
  version: string;
  buildNumber: string;
  fileSize: number;
  storageId: string;
  storageKey: string;
  reason: string;
}

export interface CleanupPlan {
  candidates: CleanupCandidate[];
  protectedCount: number;
  totalCount: number;
  estimatedBytes: number;
}

function newestPublishedBuildId(db: Database, appId: string): string | null {
  const rows = db.query("SELECT b.id, v.version, b.build_number, b.created_at FROM builds b JOIN versions v ON v.id = b.version_id WHERE v.app_id = ? AND b.status = 'published'").all(appId) as { id: string; version: string; build_number: string; created_at: string }[];
  rows.sort((a, b) => compareVersions(b.version, a.version) || compareBuildNumbers(b.build_number, a.build_number) || b.created_at.localeCompare(a.created_at));
  return rows[0]?.id ?? null;
}

export function computeCleanupPlan(
  db: Database,
  opts: { keepVersions?: number; keepBuilds?: number; appId?: string; onlyEnabled?: boolean } = {},
): CleanupPlan {
  const globalEnabled = Boolean(getSetting(db, 'cleanupEnabled'));
  const defaultKV = Number(getSetting(db, 'cleanupKeepVersions') ?? 10);
  const defaultKB = Number(getSetting(db, 'cleanupKeepBuilds') ?? 5);

  const apps = db.query('SELECT id, settings_json FROM apps').all() as { id: string; settings_json: string }[];
  const candidates: CleanupCandidate[] = [];
  let protectedCount = 0;

  const pinnedSet = new Set(
    (db.query('SELECT pinned_build_id FROM source_members WHERE pinned_build_id IS NOT NULL').all() as { pinned_build_id: string }[]).map((r) => r.pinned_build_id),
  );

  for (const app of apps) {
    if (opts.appId && app.id !== opts.appId) continue;
    const st = JSON.parse(app.settings_json || '{}') as { cleanupEnabled?: boolean; keepVersions?: number; keepBuilds?: number; cleanupKeepVersions?: number; cleanupKeepBuilds?: number };
    const appEnabled = st.cleanupEnabled !== undefined ? Boolean(st.cleanupEnabled) : globalEnabled;
    if (opts.onlyEnabled && !appEnabled) continue;

    const keepV = Math.max(1, Number(opts.keepVersions ?? st.keepVersions ?? st.cleanupKeepVersions ?? defaultKV));
    const keepB = Math.max(1, Number(opts.keepBuilds ?? st.keepBuilds ?? st.cleanupKeepBuilds ?? defaultKB));

    const vRows = (db.query("SELECT DISTINCT v.id, v.version FROM versions v JOIN builds b ON b.version_id = v.id WHERE v.app_id = ? AND b.status = 'published'").all(app.id) as { id: string; version: string }[])
      .sort((a, b) => compareVersions(b.version, a.version));

    const newestPublishedId = newestPublishedBuildId(db, app.id);
    vRows.forEach((v, vIdx) => {
      const builds = (db.query("SELECT id, build_number, file_size, storage_id, storage_key, locked, created_at FROM builds WHERE version_id = ? AND status = 'published'").all(v.id) as any[])
        .sort((a, b) => compareBuildNumbers(b.build_number, a.build_number) || String(b.created_at).localeCompare(String(a.created_at)));
      builds.forEach((b, bIdx) => {
        const isProtected = Boolean(b.locked) || pinnedSet.has(b.id) || b.id === newestPublishedId;
        if (isProtected) {
          protectedCount++;
          return;
        }
        const versionDropped = vIdx >= keepV;
        const buildDropped = !versionDropped && bIdx >= keepB;
        if (versionDropped || buildDropped) {
          candidates.push({
            buildId: b.id,
            appId: app.id,
            version: v.version,
            buildNumber: b.build_number,
            fileSize: b.file_size,
            storageId: b.storage_id,
            storageKey: b.storage_key,
            reason: versionDropped ? '超出保留版本数量' : '超出单版本保留构建数量',
          });
        }
      });
    });
  }

  const estimatedBytes = candidates.reduce((sum, c) => sum + c.fileSize, 0);
  return { candidates, protectedCount, totalCount: candidates.length, estimatedBytes };
}

export async function executeCleanupPlan(
  db: Database,
  dataDir: string,
  secretKeyEnv: string | undefined,
  plan: CleanupPlan,
): Promise<{ deletedCount: number; failedCount: number; freedBytes: number; failures: { buildId: string; error: string }[] }> {
  let deletedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;
  const failures: { buildId: string; error: string }[] = [];
  for (const c of plan.candidates) {
    // 复核当前仍受保护（防止预览与执行之间新增固定引用或锁定）
    const cur = db.query('SELECT locked, status FROM builds WHERE id = ?').get(c.buildId) as { locked: number; status: string } | null;
    if (!cur || cur.status !== 'published') continue;
    const stillPinned = db.query('SELECT 1 FROM source_members WHERE pinned_build_id = ?').get(c.buildId);
    if (cur.locked || stillPinned || newestPublishedBuildId(db, c.appId) === c.buildId) continue;

    try {
      const target = getStorageTarget(db, dataDir, c.storageId, secretKeyEnv);
      let fileExisted = true;
      if (target.driver === 'local') {
        const fp = join(target.rootDir, c.storageKey);
        fileExisted = existsSync(fp);
      }
      const rec = await recycleBuildFile(db, dataDir, secretKeyEnv, {
        id: c.buildId, build_number: c.buildNumber, storage_id: c.storageId, storage_key: c.storageKey, file_size: c.fileSize, version_id: '', app_id: c.appId, version: c.version,
      });
      if (!rec.ok) {
        failedCount++;
        failures.push({ buildId: c.buildId, error: rec.failure.error });
        logOperation(db, 'cleanup.file_failed', { buildId: c.buildId, storageId: c.storageId, error: rec.failure.error, freedBytes: 0 });
        continue;
      }
      deletedCount++;
      if (fileExisted) freedBytes += c.fileSize;
    } catch (err) {
      failedCount++;
      failures.push({ buildId: c.buildId, error: (err as Error).message });
      logOperation(db, 'cleanup.file_failed', { buildId: c.buildId, error: (err as Error).message, freedBytes: 0 });
    }
  }

  logOperation(db, 'cleanup.run', {
    planned: plan.totalCount,
    deletedCount,
    failedCount,
    freedBytes,
    protectedSkipped: plan.protectedCount,
  });
  return { deletedCount, failedCount, freedBytes, failures };
}
