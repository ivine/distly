import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Database } from 'bun:sqlite';
import { z, ZodError } from 'zod';
import {
  CompleteUploadSchema,
  CreateSourceSchema,
  CreateUploadTokenSchema,
  LoginSchema,
  UpdateSourceMemberSchema,
  UpdateUploadTokenSchema,
} from '@distly/contracts';
import { parsePackageFile, PackageFormatError } from '@distly/parser';
import { openDb, getAllSettings, getSetting, getKv, updateSettings } from './db';
import type { AppConfig } from './config';
import {
  HttpError,
  assertAppScope,
  assertNewAppAllowed,
  getPrincipal,
  initAdminToken,
  logOperation,
  login,
  logout,
  requireAdmin,
  requireLogin,
  sha256Hex,
  type Principal,
} from './auth';
import { appDetail, appSummary, getLatestSelection, type AppRow, type BuildRow } from './dto';
import { publishPackage, sanitizeFilename, type FaultHooks } from './publish';
import { buildAltStoreJson, buildDistlyJson, resolveSource, type SourceRow } from './source';
import { compareBuildNumbers } from './versioning';
import { saveUploadBody, hashFile } from './upload-body';
import { registerChunkedRoutes, sweepExpiredUploads } from './chunked';
import { getStorageTarget, serveStoredPackage } from './storage';
import { isMaintenance, resetMaintenanceOnStartup, runTrackedWrite } from './maintenance';
import { registerStorageRoutes } from './routes/storages';
import { registerBackupRoutes } from './routes/backups';
import { registerDeletionRoutes } from './routes/deletions';

export interface ServerOptions {
  config: AppConfig;
  db?: Database;
  faults?: FaultHooks;
}

const startedAt = Date.now();

function defaultSvg(label: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="26" fill="#3b82f6"/><text x="64" y="76" text-anchor="middle" font-size="40" fill="white" font-family="sans-serif">${label}</text></svg>`;
}

export function createServer(options: ServerOptions) {
  const { config } = options;
  const db = options.db || openDb(config.dataDir);
  resetMaintenanceOnStartup(db);
  const init = initAdminToken(db, config);
  const app = new Hono();

  // 服务入口为支持大安装包放宽了 Bun 全局请求体上限，非整包上传接口单独限制请求体（覆盖最大 64 MiB 分片）
  const nonUploadBodyLimit = bodyLimit({
    maxSize: 72 * 1024 * 1024,
    onError: (c) => c.json({ status: 'failed', code: 'file_too_large', message: '请求体超过该接口允许的大小限制' }, 413),
  });
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && c.req.path === '/api/upload') return next();
    return nonUploadBodyLimit(c, next);
  });
  app.use('*', async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    if (method === 'POST' && /^\/api\/backups\/[^/]+\/restore$/.test(c.req.path)) return next();
    if (isMaintenance(db)) return c.json({ status: 'failed', code: 'maintenance', message: '系统维护中，请稍后重试' }, 503);
    return runTrackedWrite(db, () => next());
  });

  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      return c.json({ status: 'failed', code: 'invalid_input', message: '请求 JSON 格式错误' }, 400);
    }
    if (err instanceof ZodError) {
      return c.json({ status: 'failed', code: 'invalid_input', message: '请求参数校验失败', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400);
    }
    if (err instanceof HttpError) {
      return c.json({ status: 'failed', code: err.code, message: err.message, error: err.message }, err.status as never);
    }
    console.error('未处理错误:', err);
    return c.json({ status: 'failed', code: 'invalid_input', message: err.message || '服务器内部错误', error: err.message }, 500);
  });

  const principalOf = (c: { req: { header: (n: string) => string | undefined } }): Principal =>
    getPrincipal(db, c.req.header('authorization'), c.req.header('cookie'));

  const baseUrlOf = (c: { req: { url: string; header: (n: string) => string | undefined } }): string => {
    const settings = getAllSettings(db);
    if (config.baseUrl) return config.baseUrl;
    if (settings.baseUrl) return String(settings.baseUrl).replace(/\/$/, '');
    return new URL(c.req.url).origin;
  };

  app.get('/api/health', (c) =>
    c.json({ ok: true, name: String(getAllSettings(db).siteName || 'Distly'), version: '0.1.0', uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000) }),
  );

  app.post('/api/auth/login', async (c) => {
    const body = LoginSchema.parse(await c.req.json());
    const res = login(db, body.token);
    const maxAgeAttr = body.remember ? `; Max-Age=${res.maxAge}` : '';
    c.header('Set-Cookie', `distly_session=${encodeURIComponent(res.sessionToken)}; Path=/; HttpOnly; SameSite=Lax${maxAgeAttr}`);
    return c.json({ ok: true, role: res.principal.type });
  });

  app.post('/api/auth/logout', (c) => {
    logout(db, c.req.header('authorization'), c.req.header('cookie'));
    c.header('Set-Cookie', 'distly_session=; Path=/; HttpOnly; Max-Age=0');
    return c.json({ ok: true });
  });

  app.get('/api/auth/me', (c) => {
    const p = principalOf(c);
    return c.json({ role: p.type, tokenName: p.type === 'uploader' ? p.tokenName : undefined, appIds: p.type === 'uploader' ? p.appIds : undefined });
  });

  app.post('/api/auth/reset-admin-token', async (c) => {
    const p = principalOf(c);
    requireAdmin(p);
    const body = z.object({ token: z.string().min(16) }).parse(await c.req.json());
    db.query("INSERT INTO kv (key, value) VALUES ('admin_token_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(sha256Hex(body.token));
    db.run('DELETE FROM sessions');
    logOperation(db, 'token.reset_admin', {});
    return c.json({ ok: true });
  });

  // 上传 Token 管理（仅管理员）
  app.get('/api/tokens', (c) => {
    requireAdmin(principalOf(c));
    const rows = db.query('SELECT id, name, note, token_prefix, app_ids_json, disabled, revoked_at, expires_at, last_used_at, created_at FROM upload_tokens ORDER BY created_at DESC').all();
    return c.json((rows as Record<string, unknown>[]).map((r) => ({
      id: r.id,
      name: r.name,
      note: r.note,
      prefix: r.token_prefix,
      appIds: r.app_ids_json ? JSON.parse(String(r.app_ids_json)) : null,
      disabled: Boolean(r.disabled),
      revoked: Boolean(r.revoked_at),
      expiresAt: r.expires_at,
      lastUsedAt: r.last_used_at,
      createdAt: r.created_at,
    })));
  });

  app.post('/api/tokens', async (c) => {
    requireAdmin(principalOf(c));
    const body = CreateUploadTokenSchema.parse(await c.req.json());
    const fullToken = `dst_up_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.query(
      'INSERT INTO upload_tokens (id, name, note, token_hash, token_prefix, app_ids_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, body.name, body.note, sha256Hex(fullToken), fullToken.slice(0, 16), body.appIds ? JSON.stringify(body.appIds) : null, body.expiresAt || null, now);
    logOperation(db, 'token.create', { tokenId: id, name: body.name });
    return c.json({ id, name: body.name, token: fullToken }, 201);
  });

  app.patch('/api/tokens/:id', async (c) => {
    requireAdmin(principalOf(c));
    const id = c.req.param('id');
    const exists = db.query('SELECT id FROM upload_tokens WHERE id = ?').get(id);
    if (!exists) throw new HttpError(404, 'invalid_input', 'Token 不存在');
    const body = UpdateUploadTokenSchema.parse(await c.req.json());
    const cur = db.query('SELECT * FROM upload_tokens WHERE id = ?').get(id) as Record<string, unknown>;
    db.query('UPDATE upload_tokens SET name = ?, note = ?, app_ids_json = ?, expires_at = ?, disabled = ? WHERE id = ?').run(
      body.name ?? String(cur.name),
      String(body.note ?? cur.note),
      body.appIds !== undefined ? (body.appIds ? JSON.stringify(body.appIds) : null) : cur.app_ids_json ? String(cur.app_ids_json) : null,
      body.expiresAt !== undefined ? body.expiresAt : cur.expires_at ? String(cur.expires_at) : null,
      body.disabled !== undefined ? (body.disabled ? 1 : 0) : Number(cur.disabled),
      id,
    );
    logOperation(db, 'token.update', { tokenId: id });
    return c.json({ ok: true });
  });

  app.post('/api/tokens/:id/revoke', (c) => {
    requireAdmin(principalOf(c));
    db.query('UPDATE upload_tokens SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), c.req.param('id'));
    logOperation(db, 'token.revoke', { tokenId: c.req.param('id') });
    return c.json({ ok: true });
  });

  // 上传与补全
  app.post('/api/upload', async (c) => {
    if (getKv(db, 'maintenance_mode') === '1') return c.json({ status: 'failed', code: 'storage_unavailable', message: '系统维护中，请稍后重试' }, 503);
    const p = principalOf(c);
    requireLogin(p);
    const maxSize = Number(getSetting(db, 'maxFileSize') || 10 * 1024 * 1024 * 1024);
    const queryName = c.req.query('filename');
    const tmpPath = join(config.dataDir, 'temp', `${crypto.randomUUID()}.pkg`);
    try {
      const received = await saveUploadBody(c.req.raw, tmpPath, maxSize, queryName || 'package.ipa');
      const originalFilename = sanitizeFilename(queryName || received.originalFilename);
      const rssBefore = process.memoryUsage().rss;
      let parsed;
      try {
        parsed = parsePackageFile(tmpPath, originalFilename);
      } catch (err) {
        if (err instanceof PackageFormatError) throw new HttpError(400, 'corrupted_package', err.message);
        throw err;
      }
      const rssDeltaMb = Number(((process.memoryUsage().rss - rssBefore) / 1024 / 1024).toFixed(2));
      const queryFields: Record<string, string> = {};
      for (const [k, v] of new URL(c.req.url).searchParams.entries()) queryFields[k] = v;
      const fields = { ...queryFields, ...received.fields };
      const result = await publishPackage(
        db,
        config.dataDir,
        {
          tmpPath,
          originalFilename,
          fileSize: received.fileSize,
          sha256: received.sha256,
          parsed,
          fields: {
            platform: fields.platform as never,
            bundleId: fields.bundleId || undefined,
            name: fields.name || undefined,
            version: fields.version || undefined,
            buildNumber: fields.buildNumber || undefined,
            changelog: fields.changelog || undefined,
            storageId: fields.storageId || undefined,
            autoIncrement: fields.autoIncrement !== undefined ? fields.autoIncrement === 'true' : undefined,
            ...(p.type === 'admin' ? {} : { autoIncrement: undefined }),
          },
          principal: p,
          source: c.req.header('x-distly-client') === 'ci' ? 'ci' : 'web',
        },
        options.faults,
      );
      logOperation(db, 'upload.parse_metrics', { fileSize: received.fileSize, rssDeltaMb, status: result.status });
      return c.json(result, 200);
    } catch (err) {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
      if (err instanceof HttpError) {
        logOperation(db, 'upload.failed', { code: err.code, message: err.message });
        return c.json({ status: 'failed', code: err.code, message: err.message }, err.status as never);
      }
      throw err;
    }
  });

  app.get('/api/upload-config', (c) => {
    const s = getAllSettings(db);
    return c.json({
      concurrency: Math.min(10, Math.max(1, Number(s.concurrency || 3))),
      chunkSize: Number(s.chunkSize || 10 * 1024 * 1024),
      resumeEnabled: s.resumeEnabled !== false,
      maxFileSize: Number(s.maxFileSize || 10 * 1024 * 1024 * 1024),
      theme: String(s.theme || 'system'),
    });
  });

  app.get('/api/uploads/pending', (c) => {
    const p = principalOf(c);
    requireLogin(p);
    const now = new Date().toISOString();
    const rows =
      p.type === 'admin'
        ? (db.query('SELECT * FROM upload_tasks ORDER BY created_at DESC').all() as Record<string, unknown>[])
        : (db.query('SELECT * FROM upload_tasks WHERE token_id = ? ORDER BY created_at DESC').all(p.type === 'uploader' ? p.tokenId : '') as Record<string, unknown>[]);
    return c.json(
      rows
        .filter((r) => String(r.expires_at) > now)
        .map((r) => ({
          id: r.id,
          filename: r.original_filename,
          status: r.status,
          missingFields: JSON.parse(String(r.missing_fields_json)),
          prefill: JSON.parse(String(r.prefill_json)),
          expiresAt: r.expires_at,
        })),
    );
  });

  app.post('/api/uploads/:taskId/complete', async (c) => {
    const p = principalOf(c);
    requireLogin(p);
    const taskId = c.req.param('taskId');
    const task = db.query('SELECT * FROM upload_tasks WHERE id = ?').get(taskId) as Record<string, unknown> | null;
    if (!task || String(task.status) !== 'needs_completion') throw new HttpError(404, 'invalid_input', '补全任务不存在或已处理');
    if (new Date(String(task.expires_at)).getTime() <= Date.now()) {
      throw new HttpError(410, 'invalid_input', '补全任务已过期');
    }
    if (p.type === 'uploader' && task.token_id !== p.tokenId) {
      throw new HttpError(403, 'app_scope_denied', '不能补全其他 Token 创建的上传任务');
    }
    const body = CompleteUploadSchema.parse(await c.req.json());
    const tmpPath = String(task.temp_path);
    if (!existsSync(tmpPath)) throw new HttpError(410, 'invalid_input', '临时文件已不存在');
    let parsed;
    try {
      parsed = parsePackageFile(tmpPath, String(task.original_filename));
    } catch (err) {
      throw new HttpError(400, 'corrupted_package', '安装包损坏，手动补全不能绕过损坏检查');
    }
    const prefill = JSON.parse(String(task.prefill_json || '{}')) as Record<string, string>;
    const platform = body.platform || parsed.platform || (prefill.platform as never);
    const bundleId = (body.bundleId || parsed.bundleId || '').trim();
    const version = (body.version || parsed.version || '').trim();
    if (!bundleId || !version) throw new HttpError(400, 'invalid_input', '补全后仍缺少 bundleId 或 version');

    const targetApp = db.query('SELECT id FROM apps WHERE platform = ? AND bundle_id = ?').get(platform, bundleId) as { id: string } | null;
    if (targetApp) assertAppScope(p, targetApp.id);
    else assertNewAppAllowed(p);

    const { sha256, size } = await hashFile(tmpPath);
    const result = await publishPackage(
      db,
      config.dataDir,
      {
        tmpPath,
        originalFilename: String(task.original_filename),
        fileSize: size,
        sha256,
        parsed,
        fields: {
          platform,
          bundleId,
          name: body.name || (prefill.name as string),
          version,
          buildNumber: body.buildNumber ?? parsed.buildNumber,
          changelog: body.changelog ?? String(task.changelog || ''),
        },
        principal: p,
        source: 'web',
      },
      options.faults,
    );
    if (result.status === 'published' || result.status === 'duplicate') {
      db.query('DELETE FROM upload_tasks WHERE id = ?').run(taskId);
    }
    return c.json(result);
  });

  app.delete('/api/uploads/:taskId', (c) => {
    const p = principalOf(c);
    requireLogin(p);
    const task = db.query('SELECT * FROM upload_tasks WHERE id = ?').get(c.req.param('taskId')) as { token_id: string | null; temp_path: string } | null;
    if (!task) throw new HttpError(404, 'invalid_input', '任务不存在');
    if (p.type === 'uploader' && task.token_id !== p.tokenId) throw new HttpError(403, 'app_scope_denied', '无权取消该任务');
    db.query('DELETE FROM upload_tasks WHERE id = ?').run(c.req.param('taskId'));
    if (existsSync(task.temp_path)) unlinkSync(task.temp_path);
    return c.json({ ok: true });
  });

  registerChunkedRoutes(app, db, config.dataDir, options.faults);
  sweepExpiredUploads(db, config.dataDir);

  // 应用查询与管理
  app.get('/api/apps', (c) => {
    const p = principalOf(c);
    const rows = db.query('SELECT * FROM apps ORDER BY is_pinned DESC, updated_at DESC').all() as AppRow[];
    const q = (c.req.query('q') || '').toLowerCase();
    const platform = c.req.query('platform');
    const sort = c.req.query('sort') || 'updated';
    let list = rows.map((r) => appSummary(db, r));
    if (q) list = list.filter((a) => a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q));
    if (platform && ['ios', 'android', 'macos'].includes(platform)) list = list.filter((a) => a.platform === platform);
    if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    else if (sort === 'added') list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    else if (sort === 'size') {
      const sizeOf = (id: string) => {
        const sel = getLatestSelection(db, id);
        return sel?.build.file_size || 0;
      };
      list.sort((a, b) => sizeOf(b.id) - sizeOf(a.id));
    }
    list.sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || 0);
    return c.json({ apps: list, role: p.type });
  });

  app.get('/api/apps/:id', (c) => {
    const row = db.query('SELECT * FROM apps WHERE id = ?').get(c.req.param('id')) as AppRow | null;
    if (!row) throw new HttpError(404, 'invalid_input', '应用不存在');
    return c.json(appDetail(db, row, principalOf(c).type === 'admin'));
  });

  app.patch('/api/apps/:id', async (c) => {
    requireAdmin(principalOf(c));
    const id = c.req.param('id');
    const row = db.query('SELECT * FROM apps WHERE id = ?').get(id) as AppRow | null;
    if (!row) throw new HttpError(404, 'invalid_input', '应用不存在');
    const body = z
      .object({
        customName: z.string().nullable().optional(),
        description: z.string().optional(),
        homepage: z.string().nullable().optional(),
        sourceUrl: z.string().nullable().optional(),
        isPinned: z.boolean().optional(),
        includeInGlobalSource: z.boolean().optional(),
        settings: z.record(z.unknown()).optional(),
      })
      .parse(await c.req.json());
    const mergedSettings = body.settings
      ? Object.fromEntries(
          Object.entries({ ...JSON.parse(row.settings_json || '{}'), ...body.settings }).filter(([, v]) => v !== undefined && v !== null && v !== ''),
        )
      : JSON.parse(row.settings_json || '{}');
    db.query(
      `UPDATE apps SET custom_name = ?, description = ?, homepage = ?, source_url = ?, is_pinned = ?, include_in_global_source = ?, settings_json = ? WHERE id = ?`,
    ).run(
      body.customName !== undefined ? body.customName : row.custom_name,
      body.description ?? row.description,
      body.homepage !== undefined ? body.homepage : row.homepage,
      body.sourceUrl !== undefined ? body.sourceUrl : row.source_url,
      body.isPinned !== undefined ? (body.isPinned ? 1 : 0) : row.is_pinned,
      body.includeInGlobalSource !== undefined ? (body.includeInGlobalSource ? 1 : 0) : row.include_in_global_source,
      JSON.stringify(mergedSettings),
      id,
    );
    if (body.includeInGlobalSource === false) {
      const globalSrc = db.query('SELECT id FROM sources WHERE is_global = 1').get() as { id: string } | null;
      if (globalSrc) db.query('DELETE FROM source_members WHERE source_id = ? AND app_id = ?').run(globalSrc.id, id);
    }
    logOperation(db, 'app.update', { appId: id });
    const fresh = db.query('SELECT * FROM apps WHERE id = ?').get(id) as AppRow;
    return c.json(appDetail(db, fresh, true));
  });

  app.post('/api/apps/:id/icon', async (c) => {
    requireAdmin(principalOf(c));
    const id = c.req.param('id');
    const row = db.query('SELECT id FROM apps WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'invalid_input', '应用不存在');
    const fd = await c.req.formData();
    const file = fd.get('icon');
    if (!(file instanceof File)) throw new HttpError(400, 'invalid_input', '缺少 icon 文件');
    const filename = `${id}-custom-${Date.now()}.png`;
    writeFileSync(join(config.dataDir, 'icons', filename), Buffer.from(await file.arrayBuffer()));
    db.query('UPDATE apps SET custom_icon_path = ? WHERE id = ?').run(filename, id);
    logOperation(db, 'app.icon_update', { appId: id });
    return c.json({ ok: true, iconUrl: `/icons/${filename}` });
  });

  registerDeletionRoutes({ app, db, config, principalOf });

  // 下载：latest / 指定版本 / 指定构建
  const serveBuild = async (b: BuildRow) => {
    try {
      const target = getStorageTarget(db, config.dataDir, b.storage_id, config.secretKeyEnv);
      const res = await serveStoredPackage(target, b.storage_key, b.original_filename);
      res.headers.set('X-SHA256', b.sha256);
      return res;
    } catch (err) {
      throw new HttpError(503, 'storage_unavailable', (err as Error).message);
    }
  };

  const lookupApp = (idOrParam: string) => {
    const row = db.query('SELECT * FROM apps WHERE id = ?').get(idOrParam) as AppRow | null;
    if (!row) throw new HttpError(404, 'invalid_input', '应用不存在');
    return row;
  };

  app.get('/download/:id/latest', async (c) => {
    const a = lookupApp(c.req.param('id'));
    const sel = getLatestSelection(db, a.id);
    if (!sel) throw new HttpError(404, 'invalid_input', '应用暂无可下载构建');
    return serveBuild(sel.build);
  });

  app.get('/download/:id/:version', async (c) => {
    const a = lookupApp(c.req.param('id'));
    const version = c.req.param('version');
    const vRow = db.query('SELECT id FROM versions WHERE app_id = ? AND version = ?').get(a.id, version) as { id: string } | null;
    if (!vRow) throw new HttpError(404, 'invalid_input', '指定版本不存在');
    const builds = (db.query("SELECT * FROM builds WHERE version_id = ? AND status = 'published'").all(vRow.id) as BuildRow[]).sort(
      (x, y) => compareBuildNumbers(y.build_number, x.build_number),
    );
    if (!builds.length) throw new HttpError(404, 'invalid_input', '指定版本暂无可下载构建');
    return serveBuild(builds[0]);
  });

  app.get('/download/:id/:version/:build', async (c) => {
    const a = lookupApp(c.req.param('id'));
    const b = db
      .query(
        `SELECT b.* FROM builds b JOIN versions v ON v.id = b.version_id WHERE v.app_id = ? AND v.version = ? AND b.build_number = ? AND b.status = 'published'`,
      )
      .get(a.id, c.req.param('version'), c.req.param('build')) as BuildRow | null;
    if (!b) throw new HttpError(404, 'invalid_input', '指定构建不存在');
    return serveBuild(b);
  });

  app.get('/icons/default-:platform.svg', (c) => {
    const p = c.req.param('platform');
    c.header('Content-Type', 'image/svg+xml');
    return c.body(defaultSvg(p === 'ios' ? 'iOS' : p === 'android' ? 'APK' : 'Mac'));
  });

  app.get('/icons/:file', (c) => {
    const name = c.req.param('file').replace(/[^a-zA-Z0-9._-]/g, '');
    const fp = join(config.dataDir, 'icons', name);
    if (!existsSync(fp)) throw new HttpError(404, 'invalid_input', '图标不存在');
    const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream';
    return new Response(Bun.file(fp), { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' } });
  });

  // 软件源
  app.get('/api/sources', (c) => {
    const rows = db.query('SELECT * FROM sources ORDER BY is_global DESC, created_at ASC').all() as Record<string, unknown>[];
    return c.json(
      rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        iconUrl: r.icon_url,
        description: r.description,
        enabled: Boolean(r.enabled),
        isGlobal: Boolean(r.is_global),
        urls: {
          altstore: `/sources/${r.slug}.json`,
          distly: `/sources/${r.slug}/distly.json`,
        },
      })),
    );
  });

  const memberSelectColumns = 'm.app_id, m.mode, m.pinned_build_id, m.sort_order, a.name, a.custom_name, a.bundle_id, a.platform';
  const listMembers = (s: SourceRow) => {
    const rawMembers = (s.is_global
      ? db
          .query(
            `SELECT a.id AS app_id, COALESCE(m.mode, 'latest') AS mode, m.pinned_build_id, COALESCE(m.sort_order, 0) AS sort_order, a.name, a.custom_name, a.bundle_id, a.platform
             FROM apps a LEFT JOIN source_members m ON m.app_id = a.id AND m.source_id = ?
             WHERE a.include_in_global_source = 1
             ORDER BY COALESCE(m.sort_order, 2147483647) ASC, a.updated_at DESC, a.id ASC`,
          )
          .all(s.id)
      : db
          .query(`SELECT ${memberSelectColumns} FROM source_members m JOIN apps a ON a.id = m.app_id WHERE m.source_id = ? ORDER BY m.sort_order ASC, m.app_id ASC`)
          .all(s.id)) as Record<string, unknown>[];
    return rawMembers.map((m) => {
      let selVersion: string | null = null;
      let selBuild: string | null = null;
      if (m.mode === 'pinned' && m.pinned_build_id) {
        const row = db.query('SELECT v.version, b.build_number FROM builds b JOIN versions v ON v.id = b.version_id WHERE b.id = ?').get(String(m.pinned_build_id)) as { version: string; build_number: string } | null;
        if (row) { selVersion = row.version; selBuild = row.build_number; }
      } else {
        const sel = getLatestSelection(db, String(m.app_id));
        if (sel) { selVersion = sel.version; selBuild = sel.build.build_number; }
      }
      return { ...m, selected_version: selVersion, selected_build: selBuild };
    });
  };

  const assertValidMemberBuild = (appId: string, mode: 'latest' | 'pinned', pinnedBuildId?: string | null) => {
    const appRow = db.query('SELECT id FROM apps WHERE id = ?').get(appId);
    if (!appRow) throw new HttpError(400, 'invalid_input', `应用不存在: ${appId}`);
    if (mode === 'pinned') {
      if (!pinnedBuildId) throw new HttpError(400, 'invalid_input', '固定模式必须指定 pinnedBuildId');
      const pb = db.query('SELECT v.app_id FROM builds b JOIN versions v ON v.id = b.version_id WHERE b.id = ?').get(pinnedBuildId) as { app_id: string } | null;
      if (!pb || pb.app_id !== appId) throw new HttpError(400, 'invalid_input', '固定构建不属于对应应用');
    }
  };

  app.get('/api/sources/:id', (c) => {
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    return c.json({
      id: s.id,
      slug: s.slug,
      name: s.name,
      iconUrl: s.icon_url,
      description: s.description,
      enabled: Boolean(s.enabled),
      isGlobal: Boolean(s.is_global),
      urls: { altstore: `/sources/${s.slug}.json`, distly: `/sources/${s.slug}/distly.json` },
      members: listMembers(s),
    });
  });

  app.post('/api/sources', async (c) => {
    requireAdmin(principalOf(c));
    const body = CreateSourceSchema.parse(await c.req.json());
    const slug = body.slug || body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `s-${Date.now().toString(36)}`;
    const id = crypto.randomUUID();
    try {
      db.query('INSERT INTO sources (id, slug, name, icon_url, description, enabled, is_global, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?)').run(
        id,
        slug,
        body.name,
        body.iconUrl || null,
        body.description,
        new Date().toISOString(),
      );
    } catch {
      throw new HttpError(409, 'invalid_input', '软件源标识已存在');
    }
    logOperation(db, 'source.create', { id, slug });
    return c.json({ id, slug }, 201);
  });

  app.patch('/api/sources/:id', async (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    const body = z
      .object({
        name: z.string().trim().min(1).optional(),
        enabled: z.boolean().optional(),
        description: z.string().optional(),
        iconUrl: z.string().nullable().optional(),
      })
      .parse(await c.req.json());
    const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : s.enabled;
    db.query('UPDATE sources SET name = ?, enabled = ?, description = ?, icon_url = ? WHERE id = ?').run(
      body.name ?? s.name,
      enabled,
      body.description ?? s.description,
      body.iconUrl !== undefined ? body.iconUrl : s.icon_url,
      s.id,
    );
    logOperation(db, 'source.update', { id: s.id, slug: s.slug, name: body.name ?? s.name, enabled: Boolean(enabled) });
    return c.json({ ok: true, id: s.id, enabled: Boolean(enabled) });
  });

  app.delete('/api/sources/:id', (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    if (s.is_global) throw new HttpError(400, 'invalid_input', '全局软件源不可删除');
    db.query('DELETE FROM sources WHERE id = ?').run(s.id);
    logOperation(db, 'source.delete', { id: s.id });
    return c.json({ ok: true });
  });

  app.put('/api/sources/:id/members', async (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    const items = z.array(UpdateSourceMemberSchema).parse(await c.req.json());
    const tx = db.transaction(() => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const m = items[i];
        if (seen.has(m.appId)) throw new HttpError(400, 'invalid_input', `应用重复: ${m.appId}`);
        seen.add(m.appId);
        assertValidMemberBuild(m.appId, m.mode, m.pinnedBuildId);
      }
      if (s.is_global) {
        const included = db.query('SELECT id FROM apps WHERE include_in_global_source = 1').all() as { id: string }[];
        for (const row of included) {
          if (!seen.has(row.id)) db.query('UPDATE apps SET include_in_global_source = 0 WHERE id = ?').run(row.id);
        }
        for (const id of seen) db.query('UPDATE apps SET include_in_global_source = 1 WHERE id = ?').run(id);
      }
      db.query('DELETE FROM source_members WHERE source_id = ?').run(s.id);
      for (let i = 0; i < items.length; i++) {
        const m = items[i];
        db.query(
          `INSERT INTO source_members (source_id, app_id, sort_order, mode, pinned_build_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(source_id, app_id) DO UPDATE SET sort_order = excluded.sort_order, mode = excluded.mode, pinned_build_id = excluded.pinned_build_id`,
        ).run(s.id, m.appId, m.sortOrder ?? i, m.mode, (m.mode === 'pinned' ? m.pinnedBuildId : null) ?? null);
      }
    });
    tx();
    logOperation(db, 'source.members_save', { sourceId: s.id, count: items.length });
    return c.json({ ok: true });
  });

  app.delete('/api/sources/:id/members/:appId', (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    const appId = c.req.param('appId');
    const tx = db.transaction(() => {
      if (s.is_global) db.query('UPDATE apps SET include_in_global_source = 0 WHERE id = ?').run(appId);
      db.query('DELETE FROM source_members WHERE source_id = ? AND app_id = ?').run(s.id, appId);
    });
    tx();
    logOperation(db, 'source.member_remove', { sourceId: s.id, appId });
    return c.json({ ok: true });
  });

  app.post('/api/sources/:id/members', async (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    const m = UpdateSourceMemberSchema.parse(await c.req.json());
    assertValidMemberBuild(m.appId, m.mode, m.pinnedBuildId);
    const nextOrder = (db.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM source_members WHERE source_id = ?').get(s.id) as { n: number }).n;
    const tx = db.transaction(() => {
      if (s.is_global) db.query('UPDATE apps SET include_in_global_source = 1 WHERE id = ?').run(m.appId);
      db.query(
        `INSERT INTO source_members (source_id, app_id, sort_order, mode, pinned_build_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id, app_id) DO UPDATE SET mode = excluded.mode, pinned_build_id = excluded.pinned_build_id`,
      ).run(s.id, m.appId, m.sortOrder ?? nextOrder, m.mode, (m.mode === 'pinned' ? m.pinnedBuildId : null) ?? null);
    });
    tx();
    logOperation(db, 'source.member_add', { sourceId: s.id, appId: m.appId, mode: m.mode });
    return c.json({ ok: true });
  });

  app.patch('/api/sources/:id/members/:appId', async (c) => {
    requireAdmin(principalOf(c));
    const s = resolveSource(db, c.req.param('id'));
    if (!s) throw new HttpError(404, 'invalid_input', '软件源不存在');
    const appId = c.req.param('appId');
    const body = z
      .object({
        mode: z.enum(['latest', 'pinned']).optional(),
        pinnedBuildId: z.string().min(1).nullable().optional(),
        sortOrder: z.number().int().optional(),
      })
      .parse(await c.req.json());
    const existing = db
      .query('SELECT mode, pinned_build_id, sort_order FROM source_members WHERE source_id = ? AND app_id = ?')
      .get(s.id, appId) as { mode: 'latest' | 'pinned'; pinned_build_id: string | null; sort_order: number } | null;
    if (s.is_global) {
      const inc = db.query('SELECT include_in_global_source FROM apps WHERE id = ?').get(appId) as { include_in_global_source: number } | null;
      if (!inc || !inc.include_in_global_source) throw new HttpError(404, 'invalid_input', '该应用不在全局软件源内');
    } else if (!existing) {
      throw new HttpError(404, 'invalid_input', '该应用不在此软件源内');
    }
    const mode = body.mode ?? existing?.mode ?? 'latest';
    const pinnedBuildId = mode === 'pinned' ? (body.pinnedBuildId !== undefined ? body.pinnedBuildId : existing?.pinned_build_id) : null;
    assertValidMemberBuild(appId, mode, pinnedBuildId);
    db.query(
      `INSERT INTO source_members (source_id, app_id, sort_order, mode, pinned_build_id) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id, app_id) DO UPDATE SET mode = excluded.mode, pinned_build_id = excluded.pinned_build_id, sort_order = excluded.sort_order`,
    ).run(s.id, appId, body.sortOrder ?? existing?.sort_order ?? 0, mode, pinnedBuildId ?? null);
    logOperation(db, 'source.member_update', { sourceId: s.id, appId, mode });
    return c.json({ ok: true });
  });

  const sourceNotAvailable = (s: SourceRow | null) => {
    const message = s ? `软件源「${s.name}」已停用` : '软件源不存在';
    return { body: { error: message, message }, status: 404 as const };
  };

  app.get('/source.json', (c) => {
    const s = resolveSource(db, 'global');
    c.header('Cache-Control', 'no-cache');
    if (!s || !s.enabled) {
      const e = sourceNotAvailable(s);
      return c.json(e.body, e.status);
    }
    return c.json(buildAltStoreJson(db, s, baseUrlOf(c)));
  });

  app.get('/sources/:file{[^/]+\\.json}', (c) => {
    const rawParam = c.req.param('file') || '';
    const key = rawParam.endsWith('.json') ? rawParam.slice(0, -5) : rawParam;
    const s = resolveSource(db, key);
    c.header('Cache-Control', 'no-cache');
    if (!s || !s.enabled) {
      const e = sourceNotAvailable(s);
      return c.json(e.body, e.status);
    }
    return c.json(buildAltStoreJson(db, s, baseUrlOf(c)));
  });

  app.get('/distly.json', (c) => {
    const s = resolveSource(db, 'global');
    c.header('Cache-Control', 'no-cache');
    if (!s || !s.enabled) {
      const e = sourceNotAvailable(s);
      return c.json(e.body, e.status);
    }
    return c.json(buildDistlyJson(db, s, baseUrlOf(c), c.req.query('platform') || null));
  });

  app.get('/sources/:id/distly.json', (c) => {
    const s = resolveSource(db, c.req.param('id'));
    c.header('Cache-Control', 'no-cache');
    if (!s || !s.enabled) {
      const e = sourceNotAvailable(s);
      return c.json(e.body, e.status);
    }
    return c.json(buildDistlyJson(db, s, baseUrlOf(c), c.req.query('platform') || null));
  });

  registerStorageRoutes({ app, db, config, principalOf });
  registerBackupRoutes({ app, db, config, principalOf });

  app.post('/api/builds/:buildId/publish', (c) => {
    requireAdmin(principalOf(c));
    const b = db.query('SELECT id, status FROM builds WHERE id = ?').get(c.req.param('buildId')) as { id: string; status: string } | null;
    if (!b) throw new HttpError(404, 'invalid_input', '构建不存在');
    db.query("UPDATE builds SET status = 'published' WHERE id = ?").run(b.id);
    logOperation(db, 'build.publish', { buildId: b.id, previousStatus: b.status });
    return c.json({ ok: true });
  });

  app.patch('/api/builds/:buildId', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({ locked: z.boolean() }).parse(await c.req.json());
    db.query('UPDATE builds SET locked = ? WHERE id = ?').run(body.locked ? 1 : 0, c.req.param('buildId'));
    return c.json({ ok: true });
  });

  app.get('/api/about', (c) => {
    const count = (table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const used = (db.query('SELECT COALESCE(SUM(file_size), 0) AS n FROM builds WHERE status = ?').get('published') as { n: number }).n;
    return c.json({
      version: '0.1.0',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      apps: count('apps'),
      versions: count('versions'),
      builds: count('builds'),
      publishedBuilds: (db.query("SELECT COUNT(*) AS n FROM builds WHERE status = 'published'").get() as { n: number }).n,
      storageBytes: used,
      runtime: `Bun ${Bun.version} (${process.platform}/${process.arch})`,
      repository: 'https://github.com/distly/distly',
      notes: '首版 1.0.0：多平台解析、分片断点续传、多存储、AltStore/Distly 双协议软件源、保留清理与备份恢复。',
    });
  });

  // M11 批量管理（次优先级）
  app.post('/api/apps/batch/sources', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({ appIds: z.array(z.string()).min(1), sourceId: z.string(), mode: z.enum(['latest', 'pinned']).default('latest') }).parse(await c.req.json());
    const src = resolveSource(db, body.sourceId);
    if (!src) throw new HttpError(404, 'invalid_input', '软件源不存在');
    if (src.is_global) throw new HttpError(400, 'invalid_input', '全局源通过应用收录开关管理');
    const results: { appId: string; ok: boolean; error?: string }[] = [];
    for (const appId of body.appIds) {
      try {
        const a = db.query('SELECT id FROM apps WHERE id = ?').get(appId);
        if (!a) throw new Error('应用不存在');
        if (body.mode === 'pinned') throw new Error('批量加入固定源请先在详情页指定构建');
        db.query('INSERT INTO source_members (source_id, app_id, sort_order, mode) VALUES (?, ?, 0, ?) ON CONFLICT(source_id, app_id) DO UPDATE SET mode = excluded.mode').run(src.id, appId, body.mode);
        results.push({ appId, ok: true });
      } catch (err) {
        results.push({ appId, ok: false, error: (err as Error).message });
      }
    }
    return c.json({ results });
  });

  app.post('/api/apps/batch/cleanup-settings', async (c) => {
    requireAdmin(principalOf(c));
    const body = z.object({
      appIds: z.array(z.string()).min(1),
      cleanupEnabled: z.boolean().optional(),
      keepVersions: z.number().int().min(1).optional(),
      keepBuilds: z.number().int().min(1).optional(),
    }).parse(await c.req.json());
    const results: { appId: string; ok: boolean; error?: string }[] = [];
    for (const appId of body.appIds) {
      const row = db.query('SELECT settings_json FROM apps WHERE id = ?').get(appId) as { settings_json: string } | null;
      if (!row) { results.push({ appId, ok: false, error: '应用不存在' }); continue; }
      const merged = { ...JSON.parse(row.settings_json || '{}'), ...body };
      delete (merged as any).appIds;
      db.query('UPDATE apps SET settings_json = ? WHERE id = ?').run(JSON.stringify(merged), appId);
      results.push({ appId, ok: true });
    }
    logOperation(db, 'batch.cleanup_settings', { count: body.appIds.length });
    return c.json({ results });
  });

  // 设置与操作日志（仅管理员）
  app.get('/api/settings', (c) => {
    requireAdmin(principalOf(c));
    return c.json(getAllSettings(db));
  });

  app.patch('/api/settings', async (c) => {
    requireAdmin(principalOf(c));
    const patch = z.record(z.unknown()).parse(await c.req.json());
    const updated = updateSettings(db, patch);
    logOperation(db, 'settings.update', { keys: Object.keys(patch) });
    return c.json(updated);
  });

  app.get('/api/logs', (c) => {
    requireAdmin(principalOf(c));
    return c.json(db.query('SELECT * FROM operation_logs ORDER BY created_at DESC LIMIT 500').all());
  });

  app.delete('/api/logs', (c) => {
    requireAdmin(principalOf(c));
    db.run('DELETE FROM operation_logs');
    return c.json({ ok: true });
  });

  // 生产模式下托管前端静态资源与 SPA 回退
  if (config.webDistDir && existsSync(config.webDistDir)) {
    app.get('/*', (c) => {
      const urlPath = new URL(c.req.url).pathname;
      if (urlPath === '/api' || urlPath.startsWith('/api/')) {
        return c.json({ status: 'failed', code: 'not_found', message: '接口不存在' }, 404);
      }
      const candidate = join(config.webDistDir!, urlPath.replace(/^\/+/, ''));
      if (urlPath !== '/' && existsSync(candidate) && !candidate.includes('..')) {
        return new Response(Bun.file(candidate));
      }
      const indexPath = join(config.webDistDir!, 'index.html');
      if (existsSync(indexPath)) return new Response(readFileSync(indexPath), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      return c.json({ message: '前端尚未构建' }, 404);
    });
  }

  return { app, db, generatedAdminToken: init.generatedToken };
}
