import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError, logOperation, requireAdmin } from '../auth';
import { computeCleanupPlan, executeCleanupPlan } from '../cleanup';
import { createConfiguredBackup, getBackupProgress, restoreLocalBackup } from '../backup';
import type { RouteContext } from './context';

export function registerBackupRoutes({ app, db, config, principalOf }: RouteContext) {
  app.post('/api/cleanup/preview', async (c) => {
    requireAdmin(principalOf(c));
    const body = c.req.method === 'POST' ? await c.req.json().catch(() => ({})) : {};
    const plan = computeCleanupPlan(db, { keepVersions: body.keepVersions, keepBuilds: body.keepBuilds, appId: body.appId, onlyEnabled: Boolean(body.onlyEnabled) });
    return c.json(plan);
  });
  app.get('/api/cleanup/preview', (c) => {
    requireAdmin(principalOf(c));
    const q = c.req.query();
    const plan = computeCleanupPlan(db, {
      keepVersions: q.keepVersions ? Number(q.keepVersions) : undefined,
      keepBuilds: q.keepBuilds ? Number(q.keepBuilds) : undefined,
      appId: q.appId || undefined,
      onlyEnabled: q.onlyEnabled === 'true',
    });
    return c.json(plan);
  });
  app.post('/api/cleanup/run', async (c) => {
    requireAdmin(principalOf(c));
    const body = await c.req.json().catch(() => ({}));
    const plan = computeCleanupPlan(db, { keepVersions: body.keepVersions, keepBuilds: body.keepBuilds, appId: body.appId, onlyEnabled: Boolean(body.onlyEnabled) });
    const result = await executeCleanupPlan(db, config.dataDir, config.secretKeyEnv, plan);
    return c.json({ ...result, estimatedBytesBefore: plan.estimatedBytes, protectedCount: plan.protectedCount });
  });

  app.get('/api/backups', (c) => {
    requireAdmin(principalOf(c));
    const rows = db.query('SELECT id, name, type, size, manifest_json, created_at, remote_storage_id, remote_key, origin FROM backup_records ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return c.json(rows.map((r) => ({ ...r, remoteStorageId: r.remote_storage_id, hasRemote: Boolean(r.remote_key), origin: r.origin || 'manual' })));
  });

  app.post('/api/backups', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({ type: z.enum(['light', 'full']), remoteStorageId: z.string().optional() }).parse(await c.req.json());
    try {
      const rec = await createConfiguredBackup(db, config.dataDir, body.type, { envKey: config.secretKeyEnv, remoteStorageId: body.remoteStorageId });
      return c.json(rec, 201);
    } catch (err) {
      throw new HttpError(500, 'storage_unavailable', `备份失败: ${(err as Error).message}`);
    }
  });

  app.get('/api/backups/progress', (c) => {
    requireAdmin(principalOf(c));
    return c.json(getBackupProgress(db));
  });

  app.get('/api/backups/:id/download', (c) => {
    requireAdmin(principalOf(c));
    const rec = db.query('SELECT name FROM backup_records WHERE id = ?').get(c.req.param('id')) as { name: string } | null;
    if (!rec) throw new HttpError(404, 'invalid_input', '备份不存在');
    const fp = join(config.dataDir, 'backups', rec.name);
    if (!existsSync(fp)) throw new HttpError(404, 'invalid_input', '备份文件不存在');
    return new Response(Bun.file(fp), { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${rec.name}"` } });
  });

  app.post('/api/backups/:id/restore', async (c) => {
    requireAdmin(principalOf(c));
    try {
      const result = await restoreLocalBackup(db, config.dataDir, c.req.param('id'), config.secretKeyEnv);
      return c.json(result);
    } catch (err) {
      logOperation(db, 'backup.restore_failed', { error: (err as Error).message });
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'invalid_input', (err as Error).message);
    }
  });
}
