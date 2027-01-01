import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync, mkdtempSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createTestEnv, makeIpa, uploadIpa, authHeader, sha256Buf } from './helpers';
import { createConfiguredBackup } from '../src/backup';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

function startMockStore() {
  const files = new Map<string, Buffer>();
  let failPut = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === 'OPTIONS') return new Response(null, { status: 200 });
      if (req.method === 'MKCOL') return new Response(null, { status: 201 });
      if (req.method === 'PUT') {
        if (failPut) return new Response('full', { status: 500 });
        files.set(url.pathname, Buffer.from(await req.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      if (req.method === 'GET') {
        const f = files.get(url.pathname);
        return f ? new Response(new Uint8Array(f), { status: 200 }) : new Response('nf', { status: 404 });
      }
      if (req.method === 'DELETE') {
        files.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 200 });
    },
  });
  return {
    files,
    baseUrl: `http://127.0.0.1:${server.port}`,
    setFailPut: (v: boolean) => { failPut = v; },
    stop: () => server.stop(true),
  };
}

describe('本轮补齐后端流程', () => {
  test('软件源订阅路由不误吞前端 /sources/:slug 详情页路径', async () => {
    const env = createTestEnv();
    const alt = await env.app.request('/sources/global.json');
    expect(alt.status).toBe(200);
    expect(String(alt.headers.get('content-type'))).toContain('application/json');
    const pagePath = await env.app.request('/sources/global');
    expect(pagePath.status).not.toBe(200);
    const distly = await env.app.request('/sources/global/distly.json');
    expect(distly.status).toBe(200);
    env.cleanup();
  });

  test('记住登录 Cookie 属性与不向客户端返回会话 Token', async () => {
    const env = createTestEnv();
    const r1 = await env.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN, remember: false }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('set-cookie')).toContain('HttpOnly');
    expect(r1.headers.get('set-cookie')).not.toContain('Max-Age=');
    const cookie = (r1.headers.get('set-cookie') || '').split(';')[0];
    const me = await env.app.request('/api/auth/me', { headers: { cookie } });
    expect((await me.json()).role).toBe('admin');
    env.cleanup();
  });

  test('关闭自动发布后构建进入 pending，管理员手动发布后访客可下载且进入源', async () => {
    const env = createTestEnv();
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ autoPublish: false }) });
    const ipa = makeIpa({ bundleId: 'com.manual.app', version: '2.0', build: '10', marker: 'manual-1' });
    const up = await uploadIpa(env.app, ipa.path, ADMIN, { changelog: '审核日志' });
    expect(up.status).toBe(200);
    expect(up.body.status).toBe('pending');
    const appId = up.body.app.id;
    expect(up.body.build.id).toBeTruthy();
    expect((await env.app.request(`/download/${appId}/latest`)).status).toBe(404);
    const guestDetail = await (await env.app.request(`/api/apps/${appId}`)).json();
    expect(guestDetail.versions.length).toBe(0);
    const adminDetail = await (await env.app.request(`/api/apps/${appId}`, { headers: authHeader(ADMIN) })).json();
    expect(adminDetail.versions[0].builds[0].status).toBe('pending');
    expect((await env.app.request(`/api/builds/${up.body.build.id}/publish`, { method: 'POST', headers: authHeader(ADMIN) })).status).toBe(200);
    const dl = await env.app.request(`/download/${appId}/latest`);
    expect(dl.status).toBe(200);
    expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(await Bun.file(ipa.path).arrayBuffer()));
    const source = await (await env.app.request('/source.json')).json();
    expect(source.apps.length).toBe(1);
    ipa.cleanup();
    env.cleanup();
  });

  test('软件源整表替换与拖拽排序顺序、批量删除逐项失败报告', async () => {
    const env = createTestEnv();
    const mkApp = async (bundle: string, marker: string) => {
      const ipa = makeIpa({ bundleId: bundle, version: '1.0', build: '1', marker });
      const r = await uploadIpa(env.app, ipa.path, ADMIN);
      ipa.cleanup();
      return r.body.app.id as string;
    };
    const a1 = await mkApp('com.tag.one', 't1');
    const a2 = await mkApp('com.tag.two', 't2');

    const sRes = await env.app.request('/api/sources', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: '排序源', slug: 'order-src' }) });
    const sid = (await sRes.json()).id as string;
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'PUT', headers: jsonAuth,
      body: JSON.stringify([{ appId: a1, mode: 'latest' }, { appId: a2, mode: 'latest' }]),
    });
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'PUT', headers: jsonAuth,
      body: JSON.stringify([{ appId: a2, mode: 'latest', sortOrder: 0 }, { appId: a1, mode: 'latest', sortOrder: 1 }]),
    });
    const sd = await (await env.app.request(`/api/sources/${sid}`)).json();
    expect(sd.members.map((m: any) => m.app_id)).toEqual([a2, a1]);
    // 整表替换移除未包含成员
    await env.app.request(`/api/sources/${sid}/members`, { method: 'PUT', headers: jsonAuth, body: JSON.stringify([{ appId: a2, mode: 'latest' }]) });
    const sd2 = await (await env.app.request(`/api/sources/${sid}`)).json();
    expect(sd2.members.length).toBe(1);

    // 固定 a1 后批量删除 a1 失败、a2 成功
    const ad = await (await env.app.request(`/api/apps/${a1}`)).json();
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'POST', headers: jsonAuth,
      body: JSON.stringify({ appId: a1, mode: 'pinned', pinnedBuildId: ad.versions[0].builds[0].id }),
    });
    const bd = await env.app.request('/api/apps/batch/delete', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appIds: [a1, a2] }) });
    const results = (await bd.json()).results;
    expect(results.find((r: any) => r.appId === a1).ok).toBe(false);
    expect(results.find((r: any) => r.appId === a2).ok).toBe(true);
    env.cleanup();
  });

  test('S3 代理下载字节一致、写入失败不静默切换、远程 WebDAV 备份/保留清理与本地缺失后远程恢复', async () => {
    const env = createTestEnv();
    const mock = startMockStore();
    const s3res = await env.app.request('/api/storages', {
      method: 'POST', headers: jsonAuth,
      body: JSON.stringify({
        name: 'S3Proxy', driver: 's3', isDefault: true,
        config: { endpoint: mock.baseUrl, bucket: 'bkt', accessKeyId: 'ak', secretAccessKey: 'sk', downloadMode: 'proxy' },
      }),
    });
    const s3Id = (await s3res.json()).id as string;
    const ipa = makeIpa({ bundleId: 'com.s3proxy', version: '1.0', build: '1', marker: 's3-proxy-data' });
    const up = await uploadIpa(env.app, ipa.path, ADMIN, { storageId: s3Id });
    expect(up.body.status).toBe('published');
    const dl = await env.app.request(up.body.links.download);
    expect(dl.status).toBe(200);
    expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(await Bun.file(ipa.path).arrayBuffer()));

    mock.setFailPut(true);
    const failIpa = makeIpa({ bundleId: 'com.s3proxy', version: '1.1', build: '2', marker: 's3-fail' });
    const failed = await uploadIpa(env.app, failIpa.path, ADMIN, { storageId: s3Id });
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('storage_unavailable');
    mock.setFailPut(false);

    // WebDAV 远程备份目标
    const davRes = await env.app.request('/api/storages', {
      method: 'POST', headers: jsonAuth,
      body: JSON.stringify({ name: 'BackupDAV', driver: 'webdav', config: { baseUrl: `${mock.baseUrl}/dav` } }),
    });
    const davId = (await davRes.json()).id as string;
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ backupStorageId: davId, backupKeep: 2 }) });
    const b1 = await createConfiguredBackup(env.db, env.dir, 'light', { origin: 'auto' });
    await createConfiguredBackup(env.db, env.dir, 'light', { origin: 'auto' });
    const b3 = await createConfiguredBackup(env.db, env.dir, 'light', { origin: 'auto' });
    // 触发同毫秒之外确保顺序
    expect(mock.files.size).toBeGreaterThanOrEqual(2);
    expect(b1.id).not.toBe(b3.id);
    const recs = await (await env.app.request('/api/backups', { headers: authHeader(ADMIN) })).json();
    const autoRecs = recs.filter((r: any) => r.origin === 'auto');
    expect(autoRecs.length).toBe(2);
    expect(autoRecs[0].hasRemote).toBe(true);

    // 删除最新一条本地 zip 文件，从 WebDAV 拉回恢复
    const localZip = join(env.dir, 'backups', autoRecs[0].name);
    unlinkSync(localZip);
    const rest = await env.app.request(`/api/backups/${autoRecs[0].id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(rest.status).toBe(200);
    expect(existsSync(localZip)).toBe(true);

    mock.stop();
    ipa.cleanup();
    failIpa.cleanup();
    env.cleanup();
  });

  test('DMG 在 macOS 通过 hdiutil 只读挂载自动提取 .app Info.plist（其他平台跳过）', async () => {
    if (process.platform !== 'darwin') return;
    const tmp = mkdtempSync(join(tmpdir(), 'distly-real-dmg-'));
    try {
      const srcDir = join(tmp, 'src');
      mkdirSync(join(srcDir, 'RealApp.app', 'Contents'), { recursive: true });
      writeFileSync(
        join(srcDir, 'RealApp.app', 'Contents', 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.real.dmg</string><key>CFBundleName</key><string>RealDmgApp</string><key>CFBundleShortVersionString</key><string>3.2</string><key>CFBundleVersion</key><string>77</string></dict></plist>`,
      );
      const dmgPath = join(tmp, 'RealApp.dmg');
      const created = spawnSync('hdiutil', ['create', '-size', '4m', '-fs', 'HFS+', '-volname', 'RealVol', '-srcfolder', srcDir, dmgPath]);
      if (created.status !== 0) throw new Error(`hdiutil create 失败: ${created.stderr.toString()}`);
      const { parsePackageFile } = await import('@distly/parser');
      const info = parsePackageFile(dmgPath, 'RealApp.dmg');
      expect(info.bundleId).toBe('com.real.dmg');
      expect(info.version).toBe('3.2');
      expect(info.buildNumber).toBe('77');
      expect(info.name).toBe('RealDmgApp');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
