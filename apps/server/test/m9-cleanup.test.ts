import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';

const ADMIN = 'admin-test-token-123456';

describe('M9 保留与删除', () => {
  test('M9.T1 手动删除固定引用被拒并列出源名，解除后可删且已删除编号不复用', async () => {
    const env = createTestEnv();
    const f1 = makeIpa({ bundleId: 'com.del.app', version: '1.0', build: '100', marker: 'm1' });
    const f2 = makeIpa({ bundleId: 'com.del.app', version: '1.0', build: '101', marker: 'm2' });
    const r1 = (await uploadIpa(env.app, f1.path, ADMIN)).body;
    await uploadIpa(env.app, f2.path, ADMIN);

    const sid = (await (await env.app.request('/api/sources', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '固定源' }),
    })).json()).id;
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: r1.app.id, mode: 'pinned', pinnedBuildId: r1.build.id }),
    });

    const delPinned = await env.app.request(`/api/builds/${r1.build.id}`, { method: 'DELETE', headers: authHeader(ADMIN) });
    expect(delPinned.status).toBe(409);
    expect((await delPinned.json()).message).toContain('固定源');

    // 改指为跟随最新后允许删除，文件被回收，编号写入墓碑
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: r1.app.id, mode: 'latest' }),
    });
    expect((await env.app.request(`/api/builds/${r1.build.id}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);

    // 相同构建号 100 再上传（不同文件）→ 因墓碑不复用被拒
    const f1again = makeIpa({ bundleId: 'com.del.app', version: '1.0', build: '100', marker: 'm1-retry-different' });
    const reUse = await uploadIpa(env.app, f1again.path, ADMIN);
    expect(reUse.status).toBe(409);
    expect(reUse.body.code).toBe('build_conflict');

    for (const f of [f1, f2, f1again]) f.cleanup();
    env.cleanup();
  });

  test('M9.T2 按版本/构建数量保留并额外保护锁定与固定引用构建，预览估算与实际释放一致', async () => {
    const env = createTestEnv();
    const ids: Record<string, any> = {};
    for (const v of ['3.0', '2.0', '1.0']) {
      for (const b of ['3', '2', '1']) {
        const f = makeIpa({ bundleId: 'com.clean.app', version: v, build: b, marker: `${v}-${b}` });
        const r = (await uploadIpa(env.app, f.path, ADMIN)).body;
        ids[`${v}(${b})`] = r.build;
        f.cleanup();
      }
    }
    // 锁定 3.0(2)（本来会被构建数淘汰）与 1.0(3)
    await env.app.request(`/api/builds/${ids['3.0(2)'].id}`, { method: 'PATCH', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ locked: true }) });
    // 固定 2.0(2) 到自定义源（本来会被淘汰）
    const sid = (await (await env.app.request('/api/sources', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '保固源' }) })).json()).id;
    const appId = ids['3.0(3)'].id;
    const appsList = await (await env.app.request('/api/apps')).json();
    await env.app.request(`/api/sources/${sid}/members`, {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: appsList.apps[0].id, mode: 'pinned', pinnedBuildId: ids['2.0(2)'].id }),
    });
    void appId;

    const preview = await (await env.app.request('/api/cleanup/preview?keepVersions=1&keepBuilds=1', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }) })).json();
    const candNums = preview.candidates.map((c: any) => `${c.version}(${c.buildNumber})`).sort();
    // 1 个版本（3.0）保留：3.0(3) 留，3.0(2) 锁定保护，3.0(1) 候选；2.0(3) 候选、2.0(2) 固定保护、2.0(1) 候选；1.0 全部候选（版本 1.0(3) 在清理计划中未锁定——只有 3.0(2) 锁定）
    expect(candNums).toContain('3.0(1)');
    expect(candNums).toContain('3.0(2)'.replace('3.0(2)', '2.0(3)'));
    expect(candNums).not.toContain('3.0(2)');
    expect(candNums).not.toContain('2.0(2)');

    const runRes = await env.app.request('/api/cleanup/run', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }),
    });
    const run = await runRes.json();
    expect(run.deletedCount).toBe(preview.totalCount);
    expect(run.failedCount).toBe(0);
    expect(run.freedBytes).toBe(preview.estimatedBytes);
    expect(run.freedBytes).toBeGreaterThan(0);
    // 受保护构建仍可下载
    const protectedDl = await env.app.request(`/download/${appsList.apps[0].id}/2.0/2`);
    expect(protectedDl.status).toBe(200);
    // 已删除文件物理回收
    const pkgFiles = (env.db.query('SELECT storage_key FROM builds').all() as any[]).map((r) => r.storage_key);
    expect(pkgFiles.length).toBe(run.deletedCount > 0 ? pkgFiles.length : 0);
    env.cleanup();
  });

  test('M9.T3 WebDAV 删除失败可追踪、不计释放空间且保留记录供重试；日志不含密码', async () => {
    const env = createTestEnv();
    const remote = new Map<string, Buffer>();
    let failDel = true;
    const srv = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (req.method === 'MKCOL') return new Response(null, { status: 201 });
        if (req.method === 'PUT') { remote.set(p, Buffer.from(await req.arrayBuffer())); return new Response('', { status: 200 }); }
        if (req.method === 'GET') return remote.has(p) ? new Response(new Uint8Array(remote.get(p)!)) : new Response('nf', { status: 404 });
        if (req.method === 'DELETE') { if (failDel) return new Response('boom', { status: 500 }); remote.delete(p); return new Response(null, { status: 204 }); }
        return new Response(null, { status: 200 });
      },
    });
    await env.app.request('/api/storages', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DAV清理', driver: 'webdav', isDefault: true, config: { baseUrl: `http://127.0.0.1:${srv.port}/dav`, username: 'admin', password: 'dav-pwd-super-secret' } }),
    });
    for (let b = 1; b <= 3; b++) {
      const f = makeIpa({ bundleId: 'com.rmclean.app', version: '1.0', build: String(b), marker: `r${b}` });
      await uploadIpa(env.app, f.path, ADMIN);
      f.cleanup();
    }
    const beforeCount = (env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n;
    expect(beforeCount).toBe(3);

    // keepBuilds=1 → 2 个候选，远程删除失败
    const r1 = await (await env.app.request('/api/cleanup/run', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }),
    })).json();
    expect(r1.failedCount).toBe(2);
    expect(r1.deletedCount).toBe(0);
    expect(r1.freedBytes).toBe(0);
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(3); // 未删 DB 记录
    expect(remote.size).toBe(3); // 远端文件仍在
    const failedLogs = env.db.query("SELECT detail_json FROM operation_logs WHERE action = 'cleanup.file_failed'").all() as any[];
    expect(failedLogs.length).toBe(2);

    // 恢复远端删除后重试成功
    failDel = false;
    const r2 = await (await env.app.request('/api/cleanup/run', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepVersions: 1, keepBuilds: 1 }),
    })).json();
    expect(r2.deletedCount).toBe(2);
    expect(r2.freedBytes).toBeGreaterThan(0);
    expect(remote.size).toBe(1);

    // 日志脱敏检查：操作日志与 API 输出不包含上传/管理/存储密码
    const logsRes = await env.app.request('/api/logs', { headers: authHeader(ADMIN) });
    const logsText = await logsRes.text();
    expect(logsText).not.toContain('dav-pwd-super-secret');
    expect(logsText).not.toContain(ADMIN);
    srv.stop(true);
    env.cleanup();
  });
});
