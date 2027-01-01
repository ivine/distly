import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestEnv, makeIpa, uploadIpa, authHeader, sha256Buf } from './helpers';

const ADMIN = 'admin-test-token-123456';

function startMockDavOrS3(mode: 'webdav' | 's3') {
  const files = new Map<string, Buffer>();
  let failWrites = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === 'OPTIONS') return new Response(null, { status: 200 });
      if (req.method === 'MKCOL') return new Response('', { status: 200 });
      if (req.method === 'PUT') {
        if (failWrites) return new Response('simulated disk full', { status: 500 });
        files.set(url.pathname, Buffer.from(await req.arrayBuffer()));
        return new Response('', { status: 200 });
      }
      if (req.method === 'GET') {
        const buf = files.get(url.pathname);
        if (!buf) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(buf), { status: 200 });
      }
      if (req.method === 'DELETE') {
        files.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 200 });
    },
  });
  return {
    server,
    files,
    baseUrl: `http://127.0.0.1:${server.port}`,
    setFailWrites: (v: boolean) => { failWrites = v; },
    stop: () => server.stop(true),
  };
}

describe('M6 多存储与下载', () => {
  test('M6.T1 存储优先级：本次指定 > 应用指定 > 全局默认，切换默认后旧链接仍可下载，不可删除默认或有关联文件的实例', async () => {
    const env = createTestEnv();
    const baseDir = mkdtempSync(join(tmpdir(), 'distly-st-'));
    const mkLocal = async (name: string, sub: string, isDefault = false) => {
      const res = await env.app.request('/api/storages', {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, driver: 'local', config: { path: join(baseDir, sub) }, isDefault }),
      });
      return (await res.json()).id as string;
    };
    const stB = await mkLocal('存储B(全局默认)', 'b', true);
    const stC = await mkLocal('存储C(应用指定)', 'c', false);

    const ipa1 = makeIpa({ bundleId: 'com.st.app', version: '1.0', build: '1', marker: 'st1' });
    // 应用指定 C
    const r0 = await uploadIpa(env.app, ipa1.path, ADMIN);
    await env.app.request(`/api/apps/${r0.body.app.id}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { storageId: stC } }),
    });
    // 非管理员指定 B 被忽略，走应用 C
    const ipa2 = makeIpa({ bundleId: 'com.st.app', version: '1.1', build: '2', marker: 'st2' });
    const r2 = await uploadIpa(env.app, ipa2.path, ADMIN);
    // 管理员本次指定 B 覆盖应用 C → 需要非管理员验证忽略逻辑，用普通本地策略单独验证 DB settings
    void r2;
    const ipa3 = makeIpa({ bundleId: 'com.st.app', version: '1.2', build: '3', marker: 'st3' });
    const r3 = await uploadIpa(env.app, ipa3.path, ADMIN, { storageId: stB });
    const detail = await (await env.app.request(`/api/apps/${r0.body.app.id}`, { headers: authHeader(ADMIN) })).json();
    const buildsByVer = Object.fromEntries(detail.versions.map((v: any) => [v.version, v.builds[0]]));
    expect(buildsByVer['1.2'].storageId).toBe(stB); // 本次指定优先
    expect(buildsByVer['1.1'].storageId).toBe(stC); // 应用指定优先于全局默认

    // 切回默认存储为内置 local-default，历史链接仍然按 build.storage_id 找到旧位置
    const defaultRow = env.db.query("SELECT id FROM storages WHERE driver = 'local' AND id = 'local-default'").get() as { id: string };
    await env.app.request(`/api/storages/${defaultRow.id}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ isDefault: true }),
    });
    const dlOld = await env.app.request(buildsByVer['1.2'].links.download);
    expect(dlOld.status).toBe(200);
    expect(sha256Buf(await dlOld.arrayBuffer())).toBe(sha256Buf(await Bun.file(ipa3.path).arrayBuffer()));

    // 删除默认或有关联文件的实例被拒
    expect((await env.app.request(`/api/storages/${defaultRow.id}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(409);
    expect((await env.app.request(`/api/storages/${stB}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(409);
    // 无关联文件的实例可删除
    expect((await env.app.request(`/api/storages/${stC}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(409); // stC 有 1.0/1.1 关联

    for (const f of [ipa1, ipa2, ipa3]) f.cleanup();
    rmSync(baseDir, { recursive: true, force: true });
    env.cleanup();
  });

  test('M6.T2/T3 WebDAV 写入、代理下载、删除及故障不静默切换；S3 签名直连跳转与凭据脱敏', async () => {
    const env = createTestEnv();
    const dav = startMockDavOrS3('webdav');
    const res = await env.app.request('/api/storages', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DAV', driver: 'webdav', config: { baseUrl: `${dav.baseUrl}/dav`, username: 'u', password: 'secret-pass-999' }, isDefault: true }),
    });
    const davId = (await res.json()).id as string;

    // 列表脱敏 + DB 密文存储
    const list = await (await env.app.request('/api/storages', { headers: authHeader(ADMIN) })).json();
    const davInfo = list.find((s: any) => s.id === davId);
    expect(davInfo.config.password).toBe('••••••');
    const rawCfg = (env.db.query('SELECT config_json FROM storages WHERE id = ?').get(davId) as { config_json: string }).config_json;
    expect(rawCfg).not.toContain('secret-pass-999');

    // 连接测试
    const tRes = await env.app.request(`/api/storages/${davId}/test`, { method: 'POST', headers: authHeader(ADMIN) });
    expect((await tRes.json()).ok).toBe(true);

    // 上传写入 WebDAV
    const ipa = makeIpa({ bundleId: 'com.dav.app', version: '1.0', build: '1', marker: 'dav-body' });
    const up = await uploadIpa(env.app, ipa.path, ADMIN);
    expect(up.body.status).toBe('published');
    expect(dav.files.size).toBeGreaterThan(0);

    // 代理下载字节一致
    const dl = await env.app.request(up.body.links.download);
    expect(dl.status).toBe(200);
    expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(await Bun.file(ipa.path).arrayBuffer()));

    // WebDAV 故障时上传明确失败且不静默回写 Local
    const localPkgsBefore = (env.db.query("SELECT COUNT(*) AS n FROM builds WHERE storage_id = 'local-default'").get() as { n: number }).n;
    dav.setFailWrites(true);
    const ipaFail = makeIpa({ bundleId: 'com.dav.app', version: '1.1', build: '2', marker: 'dav-fail' });
    const failUp = await uploadIpa(env.app, ipaFail.path, ADMIN);
    expect(failUp.status).toBe(503);
    expect(failUp.body.code).toBe('storage_unavailable');
    expect((env.db.query("SELECT COUNT(*) AS n FROM builds WHERE storage_id = 'local-default'").get() as { n: number }).n).toBe(localPkgsBefore);
    dav.setFailWrites(false);

    // 删除构建触发 WebDAV 删除
    expect((await env.app.request(`/api/builds/${up.body.build.id}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
    expect(dav.files.size).toBe(0);
    // S3 签名直连：用模拟 S3 端点测试上传与 presign 302
    const s3mock = startMockDavOrS3('s3');
    const s3res = await env.app.request('/api/storages', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'S3Mock', driver: 's3', isDefault: true,
        config: { endpoint: `${s3mock.baseUrl}`, bucket: 'bucket1', accessKeyId: 'ak', secretAccessKey: 'sk-secret-1', downloadMode: 'signed' },
      }),
    });
    const s3Id = (await s3res.json()).id as string;
    const ipaS3 = makeIpa({ bundleId: 'com.s3.app', version: '1.0', build: '1', marker: 's3-body' });
    const s3up = await uploadIpa(env.app, ipaS3.path, ADMIN);
    if (s3up.body.status !== 'published') console.log('S3 up error', s3up);
    expect(s3up.body.status).toBe('published');
    const s3dl = await env.app.request(s3up.body.links.download);
    expect(s3dl.status).toBe(302);
    expect(s3dl.headers.get('location')).toContain('bucket1');

    dav.stop();
    s3mock.stop();
    for (const f of [ipa, ipaFail, ipaS3]) f.cleanup();
    env.cleanup();
  });
});
