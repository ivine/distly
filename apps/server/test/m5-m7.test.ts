import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createTestEnv, uploadIpa, authHeader, sha256Buf } from './helpers';
import { makeStoredZip, buildAxmlManifest, buildCpioNewc, buildPkg, makeDmgBytes } from './synth';

const ADMIN = 'admin-test-token-123456';

async function uploadRaw(env: { app: any }, filename: string, data: Buffer, token: string = ADMIN, extra: Record<string, string> = {}) {
  const qs = new URLSearchParams({ filename, ...extra });
  const res = await env.app.request(`/api/upload?${qs}`, {
    method: 'POST',
    headers: { ...authHeader(token), 'Content-Type': 'application/octet-stream' },
    body: data,
  });
  return { status: res.status, body: await res.json() };
}

describe('M5 多平台与补全', () => {
  test('M5.T1 APK 解析包名/版本/构建，与 iOS 分开归档且互不覆盖', async () => {
    const env = createTestEnv();
    const manifest = buildAxmlManifest({ package: 'com.cross.app', versionName: '3.1', versionCode: 42 });
    const apk = makeStoredZip({ 'AndroidManifest.xml': manifest, 'classes.dex': Buffer.from('dex-classes-bytes') });
    const r = await uploadRaw(env, 'demo.apk', apk);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('published');
    expect(r.body.app.platform).toBe('android');
    expect(r.body.app.bundleId).toBe('com.cross.app');
    expect(r.body.version).toBe('3.1');
    expect(r.body.buildNumber).toBe('42');

    // 同标识 iOS 包单独归档
    const { makeIpa } = await import('./helpers');
    const ipa = makeIpa({ bundleId: 'com.cross.app', version: '3.1', build: '42', name: 'Cross' });
    const rIos = await uploadIpa(env.app, ipa.path, ADMIN);
    expect(rIos.body.app.platform).toBe('ios');
    expect(rIos.body.app.id).not.toBe(r.body.app.id);
    const allApps = await (await env.app.request('/api/apps')).json();
    expect(allApps.apps.length).toBe(2);

    // AltStore 源仅含 iOS；Distly JSON 两者皆有
    const alt = await (await env.app.request('/source.json')).json();
    expect(alt.apps.length).toBe(1);
    expect(alt.apps[0].bundleIdentifier).toBe('com.cross.app');
    const distly = await (await env.app.request('/distly.json?platform=android')).json();
    expect(distly.apps.length).toBe(1);
    expect(distly.apps[0].platform).toBe('android');

    // 损坏 APK 拒绝
    const badApk = makeStoredZip({ 'classes.dex': Buffer.from('x') }); // 无 Manifest 也无包名
    expect((await uploadRaw(env, 'bad.apk', badApk)).body.code).toBe('corrupted_package');
    ipa.cleanup();
    env.cleanup();
  });

  test('M5.T2/T3 macOS 含 .app ZIP 自动解析、PKG Payload 解析、DMG 结构校验后手动补全归档', async () => {
    const env = createTestEnv();
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.mac.demo</string><key>CFBundleName</key><string>MacDemo</string><key>CFBundleShortVersionString</key><string>1.4</string><key>CFBundleVersion</key><string>88</string></dict></plist>`;
    const macZip = makeStoredZip({ 'MacDemo.app/Contents/Info.plist': Buffer.from(plistXml) }, true);
    const rz = await uploadRaw(env, 'MacDemo.zip', macZip);
    expect(rz.status).toBe(200);
    expect(rz.body.app.platform).toBe('macos');
    expect(rz.body.app.bundleId).toBe('com.mac.demo');
    expect(rz.body.buildNumber).toBe('88');

    const cpio = buildCpioNewc({ './PkgApp.app/Contents/Info.plist': Buffer.from(plistXml.replace('com.mac.demo', 'com.mac.pkg')) });
    const pkg = buildPkg(gzipSync(cpio));
    const rp = await uploadRaw(env, 'test.pkg', pkg);
    expect(rp.status).toBe(200);
    expect(rp.body.app.platform).toBe('macos');
    expect(rp.body.app.bundleId).toBe('com.mac.pkg');

    // 损坏 DMG（无 koly）直接拒绝
    expect((await uploadRaw(env, 'bad.dmg', Buffer.alloc(70000))).status).toBe(400);

    // 结构有效但内容未提取的 DMG → 待补全 → 手填 Bundle ID 与版本发布
    const dmg = makeDmgBytes(64);
    const rd = await uploadRaw(env, 'Installer.dmg', dmg);
    expect(rd.body.status).toBe('needs_completion');
    expect(rd.body.prefill.platform).toBe('macos');
    const done = await env.app.request(`/api/uploads/${rd.body.taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundleId: 'com.mac.dmgmanual', version: '5.0' }),
    });
    expect(done.status).toBe(200);
    const doneBody = await done.json();
    expect(doneBody.status).toBe('published');
    expect(doneBody.app.platform).toBe('macos');
    expect(doneBody.app.name).toContain('Installer');
    env.cleanup();
  });
});

describe('M7.T1 分片、断点恢复与权限', () => {
  test('分片断点续传、只补缺片、幂等完成、取消、过期回收及跨 Token 续传拒绝', async () => {
    const env = createTestEnv();
    const { makeIpa } = await import('./helpers');
    const ipa = makeIpa({ bundleId: 'com.chunk.app', version: '1.0', build: '7', marker: 'chunk-content' });
    const uploadSource = makeBigTestIpa(180 * 1024);

    const createRes = await env.app.request('/api/uploads/chunked', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'chunked.ipa', totalSize: uploadSource.length, chunkSize: 65536 }),
    });
    expect(createRes.status).toBe(201);
    const { taskId } = await createRes.json();

    const totalParts = Math.ceil(uploadSource.length / 65536);
    // 只传第 0 片和第 2 片（模拟断网）
    const putPart = (i: number, tok = ADMIN) =>
      env.app.request(`/api/uploads/chunked/${taskId}/parts/${i}`, {
        method: 'PUT',
        headers: { ...authHeader(tok), 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(uploadSource.subarray(i * 65536, Math.min(uploadSource.length, (i + 1) * 65536))),
      });
    expect((await putPart(0)).status).toBe(200);
    if (totalParts > 2) expect((await putPart(2)).status).toBe(200);

    // 查询缺片
    const prog = await (await env.app.request(`/api/uploads/chunked/${taskId}`, { headers: authHeader(ADMIN) })).json();
    expect(prog.missing.length).toBe(totalParts - (totalParts > 2 ? 2 : 1));

    // 未完成时 finish 返回 409 incomplete 且不发布
    const earlyFinish = await env.app.request(`/api/uploads/chunked/${taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(earlyFinish.status).toBe(409);
    expect(earlyFinish.status === 409 && (await env.app.request('/api/apps')).status === 200).toBe(true);
    expect((await (await env.app.request('/api/apps')).json()).apps.length).toBe(0);

    // 限定 Token 不能续传/查询该任务（M2.T3 续传越权）
    const tokRow = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '其他 Token' }),
    });
    const otherToken = (await tokRow.json()).token;
    expect((await putPart(0, otherToken)).status).toBe(403);
    expect((await env.app.request(`/api/uploads/chunked/${taskId}`, { headers: authHeader(otherToken) })).status).toBe(403);

    // 补齐剩余缺片
    for (const m of prog.missing) await putPart(m);
    const fin1 = await env.app.request(`/api/uploads/chunked/${taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ changelog: '分片发布' }),
    });
    expect(fin1.status).toBe(200);
    const finBody1 = await fin1.json();
    expect(finBody1.status).toBe('published');
    // 再次完成：幂等返回同一构建，不重复发布
    const fin2 = await (await env.app.request(`/api/uploads/chunked/${taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: '{}',
    })).json();
    expect(fin2.build.id).toBe(finBody1.build.id);
    expect((await (await env.app.request('/api/apps')).json()).apps.length).toBe(1);
    const dl = await env.app.request(finBody1.links.download);
    expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(new Uint8Array(uploadSource).buffer));

    // 取消任务清理文件
    const c2 = await (await env.app.request('/api/uploads/chunked', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'cancel.ipa', totalSize: 65536 }),
    })).json();
    await env.app.request(`/api/uploads/chunked/${c2.taskId}/parts/0`, { method: 'PUT', headers: authHeader(ADMIN), body: Buffer.alloc(65536) });
    expect(existsSync(join(env.dir, 'uploads', `chunk-${c2.taskId}`))).toBe(true);
    await env.app.request(`/api/uploads/chunked/${c2.taskId}`, { method: 'DELETE', headers: authHeader(ADMIN) });
    expect(existsSync(join(env.dir, 'uploads', `chunk-${c2.taskId}`))).toBe(false);

    // 过期回收
    const c3 = await (await env.app.request('/api/uploads/chunked', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'expire.ipa', totalSize: 65536 }),
    })).json();
    env.db.query('UPDATE chunk_sessions SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), c3.taskId);
    const expiredGet = await env.app.request(`/api/uploads/chunked/${c3.taskId}`, { headers: authHeader(ADMIN) });
    expect(expiredGet.status).toBe(410);

    ipa.cleanup();
    env.cleanup();
  });
});

function makeBigTestIpa(padding: number): Buffer {
  const plistXml = `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.chunk.big</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>12</string></dict></plist>`;
  return makeStoredZip({
    'Payload/BigChunk.app/Info.plist': Buffer.from(plistXml),
    'Payload/BigChunk.app/pad.bin': Buffer.alloc(padding, 1),
  }, false);
}
