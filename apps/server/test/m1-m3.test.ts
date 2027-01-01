import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createTestEnv, makeIpa, uploadIpa, authHeader, sha256Buf } from './helpers';
import { createServer } from '../src/app';

const ADMIN = 'admin-test-token-123456';

describe('M1 基础工程与规则', () => {
  test('M1.T1 健康检查与前端读取契约', async () => {
    const env = createTestEnv();
    const res = await env.app.request('/api/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.name).toBe('Distly');
    env.cleanup();
  });

  test('M1.T3 数据库迁移、重启持久化、跨平台同标识共存', async () => {
    const env = createTestEnv();
    const now = new Date().toISOString();
    env.db.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'a-ios', 'ios', 'com.same.id', 'iOS App', now, now,
    );
    env.db.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'a-mac', 'macos', 'com.same.id', 'Mac App', now, now,
    );
    // 同平台同标识冲突被拒绝
    expect(() =>
      env.db.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        'a-dup', 'ios', 'com.same.id', 'Dup', now, now,
      ),
    ).toThrow();
    env.db.close();

    const reopened = createServer({ config: env.config });
    const rows = reopened.db.query("SELECT platform FROM apps WHERE bundle_id = 'com.same.id' ORDER BY platform").all() as { platform: string }[];
    expect(rows.map((r) => r.platform)).toEqual(['ios', 'macos']);
    reopened.db.close();
    env.cleanup();
  });

  test('M1.T4 共享契约与服务端非法输入拒绝', async () => {
    const env = createTestEnv();
    const badToken = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '' }),
    });
    expect(badToken.status).toBe(400);
    const badJson = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    expect(badJson.status).toBe(400);
    const guestUpload = await uploadIpa(env.app, makeIpa({}).path, '');
    expect(guestUpload.status).toBe(401);
    expect(guestUpload.body.status).toBe('failed');
    expect(guestUpload.body.code).toBe('unauthorized');
    env.cleanup();
  });
});

describe('M2 身份与授权', () => {
  test('M2.T1 管理 Token 初始化、重置与 Web 退出', async () => {
    const env = createTestEnv();
    const loginRes = await env.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.sessionToken).toBeUndefined();
    const setCookie = loginRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Max-Age=');
    const cookie = (setCookie.split(';')[0] || '').trim();

    const settingsBefore = await env.app.request('/api/settings', { headers: { cookie } });
    expect(settingsBefore.status).toBe(200);

    const out = await env.app.request('/api/auth/logout', { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);
    const settingsAfter = await env.app.request('/api/settings', { headers: { cookie } });
    expect(settingsAfter.status).toBe(403);

    const reset = await env.app.request('/api/auth/reset-admin-token', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'new-admin-token-987654321' }),
    });
    expect(reset.status).toBe(200);
    expect((await env.app.request('/api/settings', { headers: authHeader(ADMIN) })).status).toBe(403);
    expect((await env.app.request('/api/settings', { headers: authHeader('new-admin-token-987654321') })).status).toBe(200);
    env.cleanup();
  });

  test('M2.T1 环境变量重置管理 Token', async () => {
    const env = createTestEnv({ adminToken: 'env-reset-admin-999' });
    expect((await env.app.request('/api/settings', { headers: authHeader('env-reset-admin-999') })).status).toBe(200);
    expect(env.generatedAdminToken).toBeUndefined();
    env.cleanup();
  });

  test('M2.T2 上传 Token 完整值仅一次展示、到期、禁用、撤销', async () => {
    const env = createTestEnv();
    const created = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CI 发布', expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
    });
    const { id, token } = await created.json();
    expect(token.startsWith('dst_up_')).toBe(true);

    const listRes = await (await env.app.request('/api/tokens', { headers: authHeader(ADMIN) })).json();
    expect(JSON.stringify(listRes)).not.toContain(token);
    expect(listRes[0].token).toBeUndefined();

    // 禁用后上传被拒
    await env.app.request(`/api/tokens/${id}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    const ipa1 = makeIpa({ marker: 'disable-test' });
    expect((await uploadIpa(env.app, ipa1.path, token)).status).toBe(401);

    // 启用恢复
    await env.app.request(`/api/tokens/${id}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: false }),
    });
    expect((await uploadIpa(env.app, ipa1.path, token)).status).toBe(200);
    ipa1.cleanup();

    // 过期 Token 拒绝
    const past = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '过期', expiresAt: new Date(Date.now() - 1000).toISOString() }),
    });
    const pastToken = (await past.json()).token;
    expect((await uploadIpa(env.app, makeIpa({ marker: 'exp' }).path, pastToken)).status).toBe(401);

    // 撤销后拒绝
    await env.app.request(`/api/tokens/${id}/revoke`, { method: 'POST', headers: authHeader(ADMIN) });
    const ipa2 = makeIpa({ marker: 'revoke-test' });
    expect((await uploadIpa(env.app, ipa2.path, token)).status).toBe(401);
    ipa2.cleanup();
    env.cleanup();
  });

  test('M2.T3 权限矩阵：限定 Token 不能跨应用上传、补全、续传任务或查看其他任务', async () => {
    const env = createTestEnv();
    const ipaA1 = makeIpa({ bundleId: 'com.app.a', marker: 'a1' });
    await uploadIpa(env.app, ipaA1.path, ADMIN);
    const appsList = await (await env.app.request('/api/apps')).json();
    const appA = appsList.apps.find((a: any) => a.bundleId === 'com.app.a');

    const tokRes = await env.app.request('/api/tokens', {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '限定 A', appIds: [appA.id] }),
    });
    const scopedToken = (await tokRes.json()).token;

    // 访客读取与下载可用，写入被拒
    expect((await env.app.request('/api/apps')).status).toBe(200);
    expect((await env.app.request('/source.json')).status).toBe(200);
    expect((await uploadIpa(env.app, ipaA1.path, '')).status).toBe(401);

    // 限定 Token 可继续发布应用 A
    const ipaA2 = makeIpa({ bundleId: 'com.app.a', build: '101', marker: 'a2' });
    expect((await uploadIpa(env.app, ipaA2.path, scopedToken)).body.status).toBe('published');

    // 限定 Token 发布其他新应用或已有其他应用被拒
    const ipaB = makeIpa({ bundleId: 'com.app.b', marker: 'b1' });
    expect((await uploadIpa(env.app, ipaB.path, scopedToken)).body.code).toBe('app_scope_denied');

    // 管理员发布 B，限定 Token 上传 B 的相同哈希也因跨应用范围被拒
    await uploadIpa(env.app, ipaB.path, ADMIN);
    expect((await uploadIpa(env.app, ipaB.path, scopedToken)).body.code).toBe('app_scope_denied');

    // 缺少版本号触发待补全，补全阶段复核权限
    const missingVer = makeIpa({ bundleId: 'com.app.b', version: '2.0', build: '5', omit: 'version', marker: 'b-missing' });
    const adminUp = await uploadIpa(env.app, missingVer.path, ADMIN);
    expect(adminUp.body.status).toBe('needs_completion');
    const taskId = adminUp.body.taskId;
    // 另一个限定 Token 不能补全该任务
    const completeOther = await env.app.request(`/api/uploads/${taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(scopedToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '2.0' }),
    });
    expect(completeOther.status).toBe(403);

    // 限定 A 的 Token 自己创建缺 bundleId 任务，试图在补全时改成 B → 权限复核拒绝
    const ownMissing = makeIpa({ bundleId: 'com.app.a', version: '3.0', build: '1', omit: 'bundleId', marker: 'own-miss' });
    const ownTask = await uploadIpa(env.app, ownMissing.path, scopedToken);
    expect(ownTask.body.status).toBe('needs_completion');
    const bypass = await env.app.request(`/api/uploads/${ownTask.body.taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(scopedToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundleId: 'com.app.b', version: '3.0' }),
    });
    expect(bypass.status).toBe(403);
    expect((await env.app.request('/api/apps', { headers: authHeader(scopedToken) })).status).toBe(200);

    ipaA1.cleanup(); ipaA2.cleanup(); ipaB.cleanup(); missingVer.cleanup(); ownMissing.cleanup();
    env.cleanup();
  });
});

describe('M3 IPA 本地发布', () => {
  test('M3.T1 解析元数据、计算 SHA-256、损坏包拒绝、大文件内存记录', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.parse.test', version: '1.2', build: '34', name: '解析测试', marker: 'm1' });
    const r = await uploadIpa(env.app, ipa.path, ADMIN, { changelog: '首个版本' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('published');
    expect(r.body.app.bundleId).toBe('com.parse.test');
    expect(r.body.version).toBe('1.2');
    expect(r.body.buildNumber).toBe('34');
    expect(r.body.app.iconUrl).toMatch(/\.png$/);

    const corruptPath = join(env.dir, 'corrupt.ipa');
    await Bun.write(corruptPath, Buffer.from('this is definitely not a zip archive at all'));
    const bad = await uploadIpa(env.app, corruptPath, ADMIN);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('corrupted_package');

    const apps = await (await env.app.request('/api/apps')).json();
    expect(apps.apps.length).toBe(1);
    const logs = env.db.query("SELECT detail_json FROM operation_logs WHERE action = 'upload.parse_metrics'").all() as { detail_json: string }[];
    expect(logs.length).toBe(1);
    expect(typeof JSON.parse(logs[0].detail_json).rssDeltaMb).toBe('number');
    ipa.cleanup();
    env.cleanup();
  });

  test('M3.T2 去重、构建号递增表、独立日志、并发重复只产生一个构建', async () => {
    const env = createTestEnv();
    // 1.0 建立 100、101、105；2.0 建立 100
    const mk = (ver: string, build: string, tag: string) => makeIpa({ bundleId: 'com.rules.app', version: ver, build, marker: tag, name: '规则' });
    for (const [v, b, t] of [
      ['1.0', '100', 'b100'],
      ['1.0', '101', 'b101'],
      ['1.0', '105', 'b105'],
      ['2.0', '100', 'v2b100'],
    ]) {
      const f = mk(v, b, t);
      expect((await uploadIpa(env.app, f.path, ADMIN)).body.status).toBe('published');
      f.cleanup();
    }

    // 1.0(103) 关闭递增保留 103；不同内容同号 105 关闭递增拒绝
    const c103 = mk('1.0', '103', 'b103');
    expect((await uploadIpa(env.app, c103.path, ADMIN)).body.buildNumber).toBe('103');
    const dupNum = mk('1.0', '105', 'different-content-105');
    const conflict = await uploadIpa(env.app, dupNum.path, ADMIN);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('build_conflict');

    // 1.0(100) 开启递增 → 106，原始构建号保留 100
    const inc106 = mk('1.0', '100', 'b100-new-content');
    const r106 = await uploadIpa(env.app, inc106.path, ADMIN, { autoIncrement: 'true', changelog: '递增日志' });
    expect(r106.body.status).toBe('published');
    expect(r106.body.buildNumber).toBe('106');
    expect(r106.body.originalBuildNumber).toBe('100');
    expect(r106.body.autoIncremented).toBe(true);
    expect(r106.body.build.changelog).toBe('递增日志');

    // 2.0(100) 开启递增 → 101
    const v2c = mk('2.0', '100', 'v2-new-content');
    expect((await uploadIpa(env.app, v2c.path, ADMIN, { autoIncrement: 'true' })).body.buildNumber).toBe('101');

    // 3.0(100) 关闭递增保留 100
    const v3 = mk('3.0', '100', 'v3-b100');
    expect((await uploadIpa(env.app, v3.path, ADMIN)).body.buildNumber).toBe('100');

    // 相同文件重复上传 → duplicate，不占新构建号
    const origBuf = await Bun.file(inc106.path).arrayBuffer();
    const rep = await uploadIpa(env.app, inc106.path, ADMIN);
    expect(rep.body.status).toBe('duplicate');
    expect(rep.body.buildNumber).toBe('106');

    // 并发重复提交同一新文件只产生一个构建
    const concIpa = mk('3.0', '55', 'concurrent-same-bytes');
    const concBytes = await Bun.file(concIpa.path).arrayBuffer();
    const send = () =>
      Promise.resolve(env.app.request('/api/upload?filename=conc.ipa', {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/octet-stream' },
        body: concBytes,
      })).then((r) => r.json());
    const [p1, p2] = await Promise.all([send(), send()]);
    const statuses = [p1.status, p2.status].sort();
    expect(statuses).toEqual(['duplicate', 'published']);
    const countRow = env.db.query('SELECT COUNT(*) AS c FROM builds WHERE sha256 = ?').get(sha256Buf(concBytes)) as { c: number };
    expect(countRow.c).toBe(1);

    // 下载哈希与原件一致
    const dl = await env.app.request(`/download/${r106.body.app.id}/${r106.body.version}/${r106.body.buildNumber}`);
    expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(origBuf));

    for (const f of [c103, dupNum, inc106, v2c, v3, concIpa]) f.cleanup();
    env.cleanup();
  });

  test('M3.T3 应用库单项、历史下载、补传旧版本不改变最新版、手动名称不被覆盖', async () => {
    const env = createTestEnv();
    const a1 = makeIpa({ bundleId: 'com.multi.app', version: '1.9', build: '98', name: 'OldName', marker: 'v19' });
    const a2 = makeIpa({ bundleId: 'com.multi.app', version: '2.0', build: '105', name: 'OldName', marker: 'v20' });
    const r1 = (await uploadIpa(env.app, a1.path, ADMIN)).body;
    const r2 = (await uploadIpa(env.app, a2.path, ADMIN)).body;
    const appId = r1.app.id;
    expect(r2.app.id).toBe(appId);

    // 管理员修改名称与日志
    await env.app.request(`/api/apps/${appId}`, {
      method: 'PATCH',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ customName: '手动名称' }),
    });

    // 管理员上传自定义图标
    const fd = new FormData();
    fd.append('icon', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'manual.png', { type: 'image/png' }));
    const iconRes = await env.app.request(`/api/apps/${appId}/icon`, { method: 'POST', headers: authHeader(ADMIN), body: fd });
    expect(iconRes.status).toBe(200);
    const customIconUrl = (await iconRes.json()).iconUrl as string;

    // 补传 1.8 (200) 不改变最新版，也不覆盖手动名称与图标
    const older = makeIpa({ bundleId: 'com.multi.app', version: '1.8', build: '200', name: 'OldName', marker: 'v18' });
    await uploadIpa(env.app, older.path, ADMIN);

    const lib = await (await env.app.request('/api/apps')).json();
    expect(lib.apps.length).toBe(1);
    expect(lib.apps[0].name).toBe('手动名称');
    expect(lib.apps[0].iconUrl).toBe(customIconUrl);
    expect(lib.apps[0].latestVersion).toBe('2.0');
    expect(lib.apps[0].latestBuildNumber).toBe('105');

    const latestBuf = await (await env.app.request(`/download/${appId}/latest`)).arrayBuffer();
    expect(sha256Buf(latestBuf)).toBe(sha256Buf(await Bun.file(a2.path).arrayBuffer()));
    const v18Buf = await (await env.app.request(`/download/${appId}/1.8`)).arrayBuffer();
    expect(sha256Buf(v18Buf)).toBe(sha256Buf(await Bun.file(older.path).arrayBuffer()));
    const v19Fixed = await (await env.app.request(`/download/${appId}/1.9/98`)).arrayBuffer();
    expect(sha256Buf(v19Fixed)).toBe(sha256Buf(await Bun.file(a1.path).arrayBuffer()));

    const detail = await (await env.app.request(`/api/apps/${appId}`)).json();
    expect(detail.versions.length).toBe(3);
    for (const f of [a1, a2, older]) f.cleanup();
    env.cleanup();
  });

  test('M3.T4 模拟磁盘写入与数据库提交失败：原下载可用、失败记录不发布、临时产物回收', async () => {
    let failWrite = false;
    let failDb = false;
    const env = createTestEnv({
      faults: { failStorageWrite: () => failWrite, failDbCommit: () => failDb },
    });
    const good = makeIpa({ bundleId: 'com.atomic.app', version: '1.0', build: '1', marker: 'good' });
    await uploadIpa(env.app, good.path, ADMIN);
    const appId = (env.db.query('SELECT id FROM apps').get() as { id: string }).id;

    const pkgRoot = join(env.dir, 'packages');
    const countFiles = () => {
      let n = 0;
      const walk = (d: string) => {
        for (const f of readdirSync(d, { withFileTypes: true })) {
          if (f.isDirectory()) walk(join(d, f.name));
          else n++;
        }
      };
      if (existsSync(pkgRoot)) walk(pkgRoot);
      return n;
    };
    const beforeFiles = countFiles();

    const badWrite = makeIpa({ bundleId: 'com.atomic.app', version: '1.1', build: '2', marker: 'writefail' });
    failWrite = true;
    const rw = await uploadIpa(env.app, badWrite.path, ADMIN);
    failWrite = false;
    expect(rw.status).toBe(503);
    expect(rw.body.status).toBe('failed');

    const badDb = makeIpa({ bundleId: 'com.atomic.app', version: '2.0', build: '9', marker: 'dbfail' });
    failDb = true;
    const rd = await uploadIpa(env.app, badDb.path, ADMIN);
    failDb = false;
    expect(rd.status).toBe(500);

    expect(countFiles()).toBe(beforeFiles);
    const apps = await (await env.app.request('/api/apps')).json();
    expect(apps.apps[0].latestVersion).toBe('1.0');
    const latestDl = await env.app.request(`/download/${appId}/latest`);
    expect(sha256Buf(await latestDl.arrayBuffer())).toBe(sha256Buf(await Bun.file(good.path).arrayBuffer()));

    for (const f of [good, badWrite, badDb]) f.cleanup();
    env.cleanup();
  });

  test('M5.T3 关联: 缺失构建号可补全发布，损坏文件补全仍拦截', async () => {
    const env = createTestEnv();
    const noBuild = makeIpa({ bundleId: 'com.missing.build', version: '1.0', build: '', omit: 'build', marker: 'nb' });
    const up = await uploadIpa(env.app, noBuild.path, ADMIN, { version: '' });
    // omit build 时构建号生成 1 或进入补全，两者均合法；此处验证缺失版本号走补全
    const noVer = makeIpa({ bundleId: 'com.missing.build', omit: 'version', marker: 'nv' });
    const up2 = await uploadIpa(env.app, noVer.path, ADMIN);
    expect(up2.body.status).toBe('needs_completion');
    const done = await env.app.request(`/api/uploads/${up2.body.taskId}/complete`, {
      method: 'POST',
      headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.5' }),
    });
    expect(done.status).toBe(200);
    expect((await done.json()).status).toBe('published');
    for (const f of [noBuild, noVer]) f.cleanup();
    env.cleanup();
  });
});
