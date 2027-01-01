import { z } from 'zod';
import { HttpError, logOperation, requireAdmin } from '../auth';
import { recycleBuildGroup, type RecycleBuildRow } from '../recycle';
import type { AppRow } from '../dto';
import type { RouteContext } from './context';

const PARENT_RETAINED_MESSAGE = '原构建已删除，但删除期间有新增构建，因此已保留父记录；请刷新核对，请勿自动重试';

export function registerDeletionRoutes({ app, db, config, principalOf }: RouteContext) {
  app.delete('/api/builds/:buildId', async (c) => {
    requireAdmin(principalOf(c));
    const build = db.query('SELECT * FROM builds WHERE id = ?').get(c.req.param('buildId')) as RecycleBuildRow | null;
    if (!build) throw new HttpError(404, 'invalid_input', '构建不存在');
    await recycleBuildGroup(db, config.dataDir, config.secretKeyEnv, [build], { scope: 'build', scopeId: build.id });
    return c.json({ ok: true });
  });

  app.delete('/api/versions/:versionId', async (c) => {
    requireAdmin(principalOf(c));
    const v = db.query('SELECT * FROM versions WHERE id = ?').get(c.req.param('versionId')) as { id: string; app_id: string } | null;
    if (!v) throw new HttpError(404, 'invalid_input', '版本不存在');
    const builds = db.query('SELECT * FROM builds WHERE version_id = ?').all(v.id) as RecycleBuildRow[];
    const result = await recycleBuildGroup(db, config.dataDir, config.secretKeyEnv, builds, { scope: 'version', scopeId: v.id, appId: v.app_id });
    if (result.parentRetained) throw new HttpError(409, 'parent_retained', PARENT_RETAINED_MESSAGE);
    return c.json({ ok: true });
  });

  app.delete('/api/apps/:id', async (c) => {
    requireAdmin(principalOf(c));
    const id = c.req.param('id');
    const appRow = db.query('SELECT * FROM apps WHERE id = ?').get(id) as AppRow | null;
    if (!appRow) throw new HttpError(404, 'invalid_input', '应用不存在');
    const builds = db.query('SELECT b.* FROM builds b JOIN versions v ON v.id = b.version_id WHERE v.app_id = ?').all(id) as RecycleBuildRow[];
    const result = await recycleBuildGroup(db, config.dataDir, config.secretKeyEnv, builds, { scope: 'app', scopeId: id });
    if (result.parentRetained) throw new HttpError(409, 'parent_retained', PARENT_RETAINED_MESSAGE);
    return c.json({ ok: true });
  });

  app.post('/api/apps/batch/delete', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({ appIds: z.array(z.string()).min(1) }).parse(await c.req.json());
    const results: { appId: string; ok: boolean; error?: string }[] = [];
    for (const appId of body.appIds) {
      try {
        const row = db.query('SELECT id FROM apps WHERE id = ?').get(appId);
        if (!row) throw new Error('应用不存在');
        const builds = db.query('SELECT b.* FROM builds b JOIN versions v ON v.id = b.version_id WHERE v.app_id = ?').all(appId) as RecycleBuildRow[];
        const result = await recycleBuildGroup(db, config.dataDir, config.secretKeyEnv, builds, { scope: 'app', scopeId: appId });
        if (result.parentRetained) results.push({ appId, ok: false, error: PARENT_RETAINED_MESSAGE });
        else results.push({ appId, ok: true });
      } catch (err) {
        results.push({ appId, ok: false, error: (err as Error).message });
      }
    }
    logOperation(db, 'batch.delete', { count: body.appIds.length, failed: results.filter((r) => !r.ok).length });
    return c.json({ results });
  });
}
