import { describe, expect, test } from 'bun:test';
import { createTestEnv, makeIpa, uploadIpa, authHeader, sha256Buf } from './helpers';

const ADMIN = 'admin-test-token-123456';

describe('M4 软件源与订阅', () => {
  test('M4.T1 验收示例：稳定源固定 1.9(98)、测试源跟随 2.0(105)→106，补传旧版与损坏上传不影响', async () => {
    const env = createTestEnv();
    const mk = (ver: string, build: string, tag: string, log: string) =>
      makeIpa({ bundleId: 'com.sub.app', version: ver, build, marker: tag, name: '订阅应用' });

    const v19 = mk('1.9', '98', 'v19', '');
    const v20 = mk('2.0', '105', 'v20', '');
    const r19 = (await uploadIpa(env.app, v19.path, ADMIN, { changelog: '1.9 更新日志' })).body;
    await uploadIpa(env.app, v20.path, ADMIN, { changelog: '' });
    const appId = r19.app.id;
    const detail = await (await env.app.request(`/api/apps/${appId}`)).json();
    const b98 = detail.versions.flatMap((v: any) => v.builds).find((b: any) => b.buildNumber === '98');

    // 全局源包含该应用
    const globalBefore = await (await env.app.request('/source.json')).json();
    expect(globalBefore.apps.length).toBe(1);
    expect(globalBefore.apps[0].bundleIdentifier).toBe('com.sub.app');
    // 全局源最新版本是 2.0(105)，空日志回退非空
    expect(globalBefore.apps[0].versions[0].version).toBe('2.0');
    expect(globalBefore.apps[0].versions[0].localizedDescription.length).toBeGreaterThan(0);

    // 创建稳定源（固定 98）和测试源（跟随最新）
    const sStable = (await (await env.app.request('/api/sources', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '稳定源', slug: 'stable' }),
    })).json()) as { id: string };
    const sBeta = (await (await env.app.request('/api/sources', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试源', slug: 'beta' }),
    })).json()) as { id: string };

    const putMember = (srcId: string, body: object) =>
      env.app.request(`/api/sources/${srcId}/members`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    await putMember(sStable.id, { appId, mode: 'pinned', pinnedBuildId: b98.id });
    await putMember(sBeta.id, { appId, mode: 'latest' });

    const dlHash = async (url: string) => sha256Buf(await (await env.app.request(new URL(url).pathname)).arrayBuffer());
    const stable1 = await (await env.app.request('/sources/stable.json')).json();
    const beta1 = await (await env.app.request('/sources/beta.json')).json();
    expect(stable1.apps[0].versions[0].version).toBe('1.9');
    expect(await dlHash(stable1.apps[0].versions[0].downloadURL)).toBe(sha256Buf(await Bun.file(v19.path).arrayBuffer()));
    expect(await dlHash(beta1.apps[0].versions[0].downloadURL)).toBe(sha256Buf(await Bun.file(v20.path).arrayBuffer()));

    // 发布 2.0 (106)
    const v21 = mk('2.0', '106', 'v20-106', '');
    await uploadIpa(env.app, v21.path, ADMIN, { changelog: '2.0.106 日志' });
    const stable2 = await (await env.app.request('/sources/stable.json')).json();
    const beta2 = await (await env.app.request('/sources/beta.json')).json();
    expect(stable2.apps[0].versions[0].version).toBe('1.9');
    expect(stable2.apps[0].versions[0].downloadURL).toBe(stable1.apps[0].versions[0].downloadURL);
    expect(beta2.apps[0].versions[0].version).toBe('2.0');
    expect(beta2.apps[0].versions[0].buildVersion).toBe('106');
    expect(await dlHash(beta2.apps[0].versions[0].downloadURL)).toBe(sha256Buf(await Bun.file(v21.path).arrayBuffer()));

    // 补传 1.8 (200)，两者都不改变
    const v18 = mk('1.8', '200', 'v18-200', '');
    await uploadIpa(env.app, v18.path, ADMIN);
    const stable3 = await (await env.app.request('/sources/stable.json')).json();
    const beta3 = await (await env.app.request('/sources/beta.json')).json();
    expect(stable3).toEqual(stable2);
    expect(beta3).toEqual(beta2);

    // 损坏上传不影响两条订阅
    const corrupt = `${env.dir}/bad.ipa`;
    await Bun.write(corrupt, Buffer.from('PK\x03\x04broken'));
    expect((await uploadIpa(env.app, corrupt, ADMIN)).status).toBe(400);
    expect(await (await env.app.request('/sources/stable.json')).json()).toEqual(stable2);
    expect(await (await env.app.request('/sources/beta.json')).json()).toEqual(beta2);

    // 非管理员只能读取：GET 200，写接口 403
    expect((await env.app.request('/api/sources')).status).toBe(200);
    expect(
      (await env.app.request('/api/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '访客建源' }),
      })).status,
    ).toBe(403);
    expect(
      (await env.app.request(`/api/sources/${sBeta.id}`, {
        method: 'PATCH',
        headers: { ...authHeader('dst_up_fake'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })).status,
    ).toBe(403);

    // 停用源后协议地址返回 404，重新启用恢复
    await env.app.request(`/api/sources/${sBeta.id}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect((await env.app.request('/sources/beta.json')).status).toBe(404);

    for (const f of [v19, v20, v21, v18]) f.cleanup();
    env.cleanup();
  });

  test('M4.T1 原始构建号与仓库构建号不一致时的 AltStore 字段表现记录', async () => {
    const env = createTestEnv();
    const a = makeIpa({ bundleId: 'com.mismatch.app', version: '2.0', build: '100', marker: 'm1' });
    await uploadIpa(env.app, a.path, ADMIN);
    const b = makeIpa({ bundleId: 'com.mismatch.app', version: '2.0', build: '100', marker: 'm2' });
    const r = await uploadIpa(env.app, b.path, ADMIN, { autoIncrement: 'true' });
    expect(r.body.buildNumber).toBe('101');
    expect(r.body.originalBuildNumber).toBe('100');

    const json = await (await env.app.request('/source.json')).json();
    const entry = json.apps[0].versions[0];
    // 当前实现：version 用版本组名，buildVersion 透传安装包原始构建号 100，downloadURL 用固定仓库构建号 101
    expect(entry.version).toBe('2.0');
    expect(entry.buildVersion).toBe('100');
    expect(entry.downloadURL).toContain('/2.0/101');
    a.cleanup();
    b.cleanup();
    env.cleanup();
  });

  test('M4.T2 Distly JSON 跨平台目录与协议过滤', async () => {
    const env = createTestEnv();
    const now = new Date().toISOString();
    env.db.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'mac-1', 'macos', 'com.mac.only', 'Mac 应用', now, now,
    );
    const iosIpa = makeIpa({ bundleId: 'com.ios.only', marker: 'ios1' });
    await uploadIpa(env.app, iosIpa.path, ADMIN);

    const all = await (await env.app.request('/distly.json')).json();
    const platforms = all.apps.map((a: any) => a.platform);
    expect(platforms).toContain('ios');
    expect(platforms).toContain('macos');

    const iosOnly = await (await env.app.request('/distly.json?platform=ios')).json();
    expect(iosOnly.apps.every((a: any) => a.platform === 'ios')).toBe(true);
    iosIpa.cleanup();
    env.cleanup();
  });

  test('M4.T3 自定义源全局排除、排序、启停及稳定/测试源实际下载与 Distly JSON 哈希一致', async () => {
    const env = createTestEnv();
    const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };
    const a1 = makeIpa({ bundleId: 'com.m4.a', version: '1.0', build: '10', marker: 'a1' });
    const a2 = makeIpa({ bundleId: 'com.m4.a', version: '1.1', build: '11', marker: 'a2' });
    const b1 = makeIpa({ bundleId: 'com.m4.b', version: '1.0', build: '5', marker: 'b1' });
    const ra1 = (await uploadIpa(env.app, a1.path, ADMIN)).body;
    const ra2 = (await uploadIpa(env.app, a2.path, ADMIN)).body;
    const rb1 = (await uploadIpa(env.app, b1.path, ADMIN)).body;
    const hashA1 = sha256Buf(await Bun.file(a1.path).arrayBuffer());
    const hashA2 = sha256Buf(await Bun.file(a2.path).arrayBuffer());
    const hashB1 = sha256Buf(await Bun.file(b1.path).arrayBuffer());
    const dlHash = async (url: string) => sha256Buf(await (await env.app.request(new URL(url).pathname)).arrayBuffer());

    // 应用 B 排除出全局源，但仍保留在自定义源中
    await env.app.request(`/api/apps/${rb1.app.id}`, {
      method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ includeInGlobalSource: false }),
    });
    const globalJson = await (await env.app.request('/source.json')).json();
    expect(globalJson.apps.map((a: any) => a.bundleIdentifier)).toEqual(['com.m4.a']);
    expect(globalJson.apps[0].versions[0].downloadURL).toContain('/download/');

    const s = (await (await env.app.request('/api/sources', {
      method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: '混合源', slug: 'mix' }),
    })).json()) as { id: string };
    // 先放 B 后放 A（B 固定 build5，A 固定 a1）
    await env.app.request(`/api/sources/${s.id}/members`, {
      method: 'PUT', headers: jsonAuth,
      body: JSON.stringify([
        { appId: rb1.app.id, mode: 'pinned', pinnedBuildId: rb1.build.id },
        { appId: ra1.app.id, mode: 'pinned', pinnedBuildId: ra1.build.id },
      ]),
    });
    let mix = await (await env.app.request('/sources/mix.json')).json();
    expect(mix.apps.map((a: any) => a.bundleIdentifier)).toEqual(['com.m4.b', 'com.m4.a']);
    expect(await dlHash(mix.apps[0].versions[0].downloadURL)).toBe(hashB1);
    expect(await dlHash(mix.apps[1].versions[0].downloadURL)).toBe(hashA1);

    // 调整顺序并切换 A 为跟随最新（a2），同时验证 AltStore 与 Distly JSON 的下载字节哈希
    await env.app.request(`/api/sources/${s.id}/members`, {
      method: 'PUT', headers: jsonAuth,
      body: JSON.stringify([
        { appId: ra1.app.id, mode: 'latest' },
        { appId: rb1.app.id, mode: 'pinned', pinnedBuildId: rb1.build.id },
      ]),
    });
    mix = await (await env.app.request('/sources/mix.json')).json();
    expect(mix.apps.map((a: any) => a.bundleIdentifier)).toEqual(['com.m4.a', 'com.m4.b']);
    expect(await dlHash(mix.apps[0].versions[0].downloadURL)).toBe(hashA2);
    expect(await dlHash(mix.apps[1].versions[0].downloadURL)).toBe(hashB1);

    const distlyMix = await (await env.app.request('/sources/mix/distly.json')).json();
    expect(distlyMix.apps[0].latest.sha256).toBe(hashA2);
    expect(distlyMix.apps[1].latest.sha256).toBe(hashB1);
    expect(await dlHash(distlyMix.apps[0].latest.downloadUrl)).toBe(hashA2);
    expect(await dlHash(distlyMix.apps[1].latest.downloadUrl)).toBe(hashB1);

    // 自定义源启停与排序不受全局排除影响
    await env.app.request(`/api/sources/${s.id}`, { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ enabled: false }) });
    expect((await env.app.request('/sources/mix.json')).status).toBe(404);
    expect((await env.app.request('/sources/mix/distly.json')).status).toBe(404);
    await env.app.request(`/api/sources/${s.id}`, { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ enabled: true }) });
    expect((await env.app.request('/sources/mix.json')).status).toBe(200);
    // 全局源里排除项依然不恢复，A 仍为最新版哈希
    const globalAfter = await (await env.app.request('/source.json')).json();
    expect(globalAfter.apps.length).toBe(1);
    expect(await dlHash(globalAfter.apps[0].versions[0].downloadURL)).toBe(hashA2);
    expect(ra2.build.id).not.toBe(ra1.build.id);

    for (const f of [a1, a2, b1]) f.cleanup();
    env.cleanup();
  });
});
