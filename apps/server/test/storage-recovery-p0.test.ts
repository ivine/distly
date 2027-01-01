import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

describe('存储与恢复审查 P0/P5', () => {
  test('仅保留 1 版且有更新 pending 版本时预览与执行均不误删最新已发布构建', async () => {
    const env = createTestEnv();
    const f1 = makeIpa({ bundleId: 'com.pend.clean', version: '1.0', build: '1', marker: 'pub-1' });
    const r1 = await uploadIpa(env.app, f1.path, ADMIN);
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ autoPublish: false }) });
    const f2 = makeIpa({ bundleId: 'com.pend.clean', version: '9.0', build: '99', marker: 'pending-9' });
    const r2 = await uploadIpa(env.app, f2.path, ADMIN);
    expect(r2.body.status).toBe('pending');

    const preview = await (await env.app.request('/api/cleanup/preview?keepVersions=1&keepBuilds=1', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }) })).json();
    expect(preview.candidates).toHaveLength(0);
    const run = await (await env.app.request('/api/cleanup/run', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }) })).json();
    expect(run.deletedCount).toBe(0);
    expect((await env.app.request(`/download/${r1.body.app.id}/1.0/1`)).status).toBe(200);
    expect(env.db.query('SELECT status FROM builds WHERE id = ?').get(r2.body.build.id)).toEqual({ status: 'pending' });
    f1.cleanup(); f2.cleanup(); env.cleanup();
  });

  test('单项与批量删除在远端删除失败时不静默成功，保留记录与引用保护并可重试', async () => {
    const env = createTestEnv();
    let failDel = true;
    const remote = new Map<string, Buffer>();
    const srv = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (req.method === 'MKCOL') return new Response(null, { status: 201 });
        if (req.method === 'PUT') { remote.set(p, Buffer.from(await req.arrayBuffer())); return new Response('', { status: 200 }); }
        if (req.method === 'DELETE') { if (failDel) return new Response('no', { status: 503 }); remote.delete(p); return new Response(null, { status: 204 }); }
        return new Response('ok');
      },
    });
    await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: 'dav-del', driver: 'webdav', isDefault: true, config: { baseUrl: `http://127.0.0.1:${srv.port}/dav` } }) });
    const f = makeIpa({ bundleId: 'com.retry.del', version: '1.0', build: '1', marker: 'r' });
    const r = await uploadIpa(env.app, f.path, ADMIN);
    const appId = r.body.app.id, buildId = r.body.build.id;

    const single = await env.app.request(`/api/builds/${buildId}`, { method: 'DELETE', headers: authHeader(ADMIN) });
    expect(single.status).toBe(502);
    expect(env.db.query('SELECT id FROM builds WHERE id = ?').get(buildId)).not.toBeNull();
    expect(remote.size).toBe(1);

    const batch1 = await (await env.app.request('/api/apps/batch/delete', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appIds: [appId] }) })).json();
    expect(batch1.results[0].ok).toBe(false);
    expect(env.db.query('SELECT id FROM apps WHERE id = ?').get(appId)).not.toBeNull();

    failDel = false;
    expect((await env.app.request(`/api/builds/${buildId}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
    expect(env.db.query('SELECT id FROM builds WHERE id = ?').get(buildId)).toBeNull();
    expect(remote.size).toBe(0);
    expect(existsSync(join(env.dir, 'packages'))).toBe(true);
    srv.stop(true); f.cleanup(); env.cleanup();
  });
});
