import { z } from 'zod';
import { HttpError, logOperation, requireAdmin } from '../auth';
import { decryptStorageConfig, encryptStorageConfig, getStorageTarget, testStorageConnection } from '../storage';
import { SECRET_FIELDS } from '../crypto-box';
import type { RouteContext } from './context';

export function registerStorageRoutes({ app, db, config, principalOf }: RouteContext) {
  app.get('/api/storages', (c) => {
    requireAdmin(principalOf(c));
    const rows = db.query('SELECT id, name, driver, config_json, is_default, created_at FROM storages ORDER BY is_default DESC, created_at ASC').all() as any[];
    return c.json(rows.map((r) => {
      const cfg = decryptStorageConfig(db, r.config_json, config.secretKeyEnv);
      const masked: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cfg)) masked[k] = SECRET_FIELDS.includes(k) && typeof v === 'string' && v ? '••••••' : v;
      const usage = db.query('SELECT COALESCE(SUM(file_size), 0) AS used, COUNT(*) AS count FROM builds WHERE storage_id = ?').get(r.id) as { used: number; count: number };
      return { id: r.id, name: r.name, driver: r.driver, config: masked, isDefault: Boolean(r.is_default), usedBytes: usage.used, fileCount: usage.count, createdAt: r.created_at };
    }));
  });

  app.post('/api/storages', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({
      name: z.string().min(1),
      driver: z.enum(['local', 's3', 'webdav']),
      config: z.record(z.unknown()).default({}),
      isDefault: z.boolean().optional().default(false),
    }).parse(await c.req.json());
    const id = crypto.randomUUID();
    const tx = db.transaction(() => {
      if (body.isDefault) db.query('UPDATE storages SET is_default = 0').run();
      db.query('INSERT INTO storages (id, name, driver, config_json, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        id, body.name, body.driver, encryptStorageConfig(db, body.config, config.secretKeyEnv), body.isDefault ? 1 : 0, new Date().toISOString(),
      );
    });
    tx();
    logOperation(db, 'storage.create', { id, name: body.name, driver: body.driver });
    return c.json({ id }, 201);
  });

  app.patch('/api/storages/:id', async (c) => {
    requireAdmin(principalOf(c));
    const row = db.query('SELECT * FROM storages WHERE id = ?').get(c.req.param('id')) as any;
    if (!row) throw new HttpError(404, 'invalid_input', '存储实例不存在');
    const body = z.object({
      name: z.string().min(1).optional(),
      config: z.record(z.unknown()).optional(),
      isDefault: z.boolean().optional(),
    }).parse(await c.req.json());
    const oldCfg = decryptStorageConfig(db, row.config_json, config.secretKeyEnv);
    const mergedCfg = { ...oldCfg };
    if (body.config) {
      for (const [k, v] of Object.entries(body.config)) {
        if (v === '••••••' || v === undefined) continue;
        mergedCfg[k] = v;
      }
    }
    const tx = db.transaction(() => {
      if (body.isDefault) db.query('UPDATE storages SET is_default = 0').run();
      db.query('UPDATE storages SET name = ?, config_json = ?, is_default = ? WHERE id = ?').run(
        body.name ?? row.name,
        encryptStorageConfig(db, mergedCfg, config.secretKeyEnv),
        body.isDefault !== undefined ? (body.isDefault ? 1 : 0) : row.is_default,
        row.id,
      );
    });
    tx();
    logOperation(db, 'storage.update', { id: row.id });
    return c.json({ ok: true });
  });

  app.post('/api/storages/:id/test', async (c) => {
    requireAdmin(principalOf(c));
    const target = getStorageTarget(db, config.dataDir, c.req.param('id'), config.secretKeyEnv);
    return c.json(await testStorageConnection(target));
  });

  app.delete('/api/storages/:id', (c) => {
    requireAdmin(principalOf(c));
    const id = c.req.param('id');
    const row = db.query('SELECT is_default FROM storages WHERE id = ?').get(id) as { is_default: number } | null;
    if (!row) throw new HttpError(404, 'invalid_input', '存储实例不存在');
    if (row.is_default) throw new HttpError(409, 'invalid_input', '默认存储实例不可删除，请先切换默认位置');
    const refs = (db.query('SELECT COUNT(*) AS n FROM builds WHERE storage_id = ?').get(id) as { n: number }).n;
    if (refs > 0) throw new HttpError(409, 'invalid_input', `仍有 ${refs} 个构建文件关联在该存储实例上，禁止删除`);
    db.query('DELETE FROM storages WHERE id = ?').run(id);
    logOperation(db, 'storage.delete', { id });
    return c.json({ ok: true });
  });
}
