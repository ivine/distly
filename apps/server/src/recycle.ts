import type { Database } from 'bun:sqlite';
import { HttpError, logOperation } from './auth';
import { getStorageTarget, removePackageAsync } from './storage';

export interface RecycleBuildRow {
  id: string;
  build_number: string;
  storage_id: string;
  storage_key: string;
  file_size: number;
  version_id?: string;
  app_id?: string;
  version?: string;
}

export interface RecycleFailure {
  buildId: string;
  storageId: string;
  storageKey: string;
  error: string;
}

export interface RecycleResult {
  deletedCount: number;
  failedCount: number;
  failures: RecycleFailure[];
  deletedBuildIds: string[];
  parentRetained?: boolean;
}

export function pinnedRefsForBuild(db: Database, buildId: string): { name: string }[] {
  return db
    .query('SELECT s.name FROM source_members m JOIN sources s ON s.id = m.source_id WHERE m.pinned_build_id = ?')
    .all(buildId) as { name: string }[];
}

export function assertBuildsUnpinned(db: Database, buildIds: string[]): void {
  for (const id of buildIds) {
    const refs = pinnedRefsForBuild(db, id);
    if (refs.length) throw new HttpError(409, 'build_pinned', `该构建被软件源固定引用，请先解除或改指: ${refs.map((r) => r.name).join('、')}`);
  }
}

export async function recycleBuildFile(
  db: Database,
  dataDir: string,
  secretKeyEnv: string | undefined,
  build: RecycleBuildRow,
): Promise<{ ok: true } | { ok: false; failure: RecycleFailure }> {
  const fail = (error: string): { ok: false; failure: RecycleFailure } => {
    const failure = { buildId: build.id, storageId: build.storage_id, storageKey: build.storage_key, error };
    logOperation(db, 'storage.delete_failed', { ...failure });
    return { ok: false, failure };
  };

  try {
    const target = getStorageTarget(db, dataDir, build.storage_id, secretKeyEnv);
    const rm = await removePackageAsync(target, build.storage_key);
    if (!rm.ok) return fail(rm.error || '远程删除失败');
  } catch (err) {
    return fail((err as Error).message);
  }

  try {
    const ver = build.app_id && build.version
      ? { app_id: build.app_id, version: build.version }
      : (db.query('SELECT app_id, version FROM versions WHERE id = ?').get(build.version_id || '') as { app_id: string; version: string } | null);
    const tx = db.transaction(() => {
      if (ver) {
        db.query('INSERT OR IGNORE INTO deleted_builds (app_id, version, build_number, deleted_at) VALUES (?, ?, ?, ?)').run(
          ver.app_id, ver.version, build.build_number, new Date().toISOString(),
        );
      }
      db.query('DELETE FROM builds WHERE id = ?').run(build.id);
    });
    tx();
    return { ok: true };
  } catch (err) {
    return fail(`文件已回收但数据库记录删除失败: ${(err as Error).message}`);
  }
}

export async function recycleBuildGroup(
  db: Database,
  dataDir: string,
  secretKeyEnv: string | undefined,
  builds: RecycleBuildRow[],
  opts: { scope: 'build' | 'version' | 'app'; scopeId: string; appId?: string } ,
): Promise<RecycleResult> {
  assertBuildsUnpinned(db, builds.map((b) => b.id));
  const result: RecycleResult = { deletedCount: 0, failedCount: 0, failures: [], deletedBuildIds: [] };
  for (const b of builds) {
    const r = await recycleBuildFile(db, dataDir, secretKeyEnv, b);
    if (r.ok) {
      result.deletedCount++;
      result.deletedBuildIds.push(b.id);
    } else {
      result.failedCount++;
      result.failures.push(r.failure);
    }
  }

  if (result.failedCount > 0) {
    logOperation(db, 'recycle.incomplete', { scope: opts.scope, scopeId: opts.scopeId, failed: result.failedCount, failures: result.failures });
    const msg = `${result.failedCount} 个安装包删除失败，记录已保留可重试: ${result.failures.map((f) => f.error).join('; ')}`;
    throw new HttpError(502, 'storage_unavailable', msg);
  }

  if (opts.scope === 'version') {
    const removed = db.transaction(() => {
      const remaining = db.query('SELECT COUNT(*) AS n FROM builds WHERE version_id = ?').get(opts.scopeId) as { n: number };
      if (remaining.n > 0) return false;
      db.query('DELETE FROM versions WHERE id = ?').run(opts.scopeId);
      return true;
    })();
    if (removed) logOperation(db, 'version.delete', { versionId: opts.scopeId, appId: opts.appId });
    else logOperation(db, 'version.delete_skipped_concurrent_builds', { versionId: opts.scopeId, appId: opts.appId });
    result.parentRetained = !removed;
  } else if (opts.scope === 'app') {
    const removed = db.transaction(() => {
      const remaining = db.query('SELECT COUNT(*) AS n FROM builds b JOIN versions v ON v.id = b.version_id WHERE v.app_id = ?').get(opts.scopeId) as { n: number };
      if (remaining.n > 0) return false;
      db.query('DELETE FROM source_members WHERE app_id = ?').run(opts.scopeId);
      db.query('DELETE FROM apps WHERE id = ?').run(opts.scopeId);
      return true;
    })();
    if (removed) logOperation(db, 'app.delete', { appId: opts.scopeId });
    else logOperation(db, 'app.delete_skipped_concurrent_builds', { appId: opts.scopeId });
    result.parentRetained = !removed;
  } else {
    logOperation(db, 'build.delete', { buildId: opts.scopeId, appId: opts.appId });
  }
  return result;
}
