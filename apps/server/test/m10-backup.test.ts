import { describe, expect, test } from 'bun:test';
import { unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';

const ADMIN = 'admin-test-token-123456';

describe('M10 备份恢复与批量管理', () => {
  test('M10.T4/T5 完整备份恢复历史记录与文件、轻量备份报告缺失文件、密钥不一致与损坏备份中止且不改数据', async () => {
    const env = createTestEnv();
    const f1 = makeIpa({ bundleId: 'com.bak.app', version: '1.0', build: '1', marker: 'bak-1' });
    const f2 = makeIpa({ bundleId: 'com.bak.app', version: '1.1', build: '2', marker: 'bak-2' });
    const r1 = (await uploadIpa(env.app, f1.path, ADMIN)).body;
    await uploadIpa(env.app, f2.path, ADMIN);
    const appId = r1.app.id;

    const light = (await (await env.app.request('/api/backups', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'light' }) })).json());
    const full = (await (await env.app.request('/api/backups', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'full' }) })).json());
    expect(light.size).toBeGreaterThan(100);
    expect(full.size).toBeGreaterThan(light.size);
    const dl = await env.app.request(`/api/backups/${full.id}/download`, { headers: authHeader(ADMIN) });
    expect(Buffer.from(await dl.arrayBuffer()).toString('ascii', 0, 2)).toBe('PK');

    // 后续新增 2.0 与修改设置
    const f3 = makeIpa({ bundleId: 'com.bak.app', version: '2.0', build: '9', marker: 'bak-3' });
    await uploadIpa(env.app, f3.path, ADMIN);
    await env.app.request('/api/settings', { method: 'PATCH', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ autoIncrement: true }) });
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(3);

    // 恢复完整备份
    const restoreRes = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(restoreRes.status).toBe(200);
    const restored = await restoreRes.json();
    expect(restored.ok).toBe(true);
    expect(restored.missingFiles).toEqual([]);
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(2);
    expect((await (await env.app.request('/api/settings', { headers: authHeader(ADMIN) })).json()).autoIncrement).toBe(false);
    // 历史下载仍可用
    const dlOld = await env.app.request(r1.links.download);
    expect(dlOld.status).toBe(200);

    // 密钥不一致中止且数据不变
    const origSecret = (env.db.query("SELECT value FROM kv WHERE key = 'secret_key'").get() as { value: string }).value;
    env.db.query("UPDATE kv SET value = ? WHERE key = 'secret_key'").run('0'.repeat(64));
    const badKeyRes = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(badKeyRes.status).toBe(400);
    expect((await badKeyRes.json()).message).toContain('密钥');
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(2);
    env.db.query("UPDATE kv SET value = ? WHERE key = 'secret_key'").run(origSecret);

    // 轻量备份恢复：删掉备份对应的本地物理包后，恢复报告缺失项
    const b1Key = (env.db.query('SELECT storage_key FROM builds WHERE id = ?').get(r1.build.id) as { storage_key: string }).storage_key;
    const b1Path = join(env.dir, 'packages', b1Key);
    expect((env.db.query('SELECT storage_key FROM builds').all() as any[]).length).toBe(2);
    // 先删除该包文件，恢复轻量备份（不含包体）→ 文件仍缺失，记录被报告
    unlinkSync(b1Path);
    const lightRes = await (await env.app.request(`/api/backups/${light.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) })).json();
    expect(lightRes.missingFiles.some((m: string) => m.endsWith('.ipa'))).toBe(true);

    // 损坏备份包 CRC 校验拒绝
    const fullZipPath = join(env.dir, 'backups', full.name);
    const raw = readFileSync(fullZipPath);
    // 篡改中间数据区字节（保留头尾结构以触发 CRC 或内容错误）
    raw[Math.floor(raw.length / 2)] ^= 0xff;
    writeFileSync(fullZipPath, raw);
    const beforeBuilds = (env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n;
    const badRes = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(badRes.status).toBe(400);
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(beforeBuilds);

    for (const f of [f1, f2, f3]) f.cleanup();
    env.cleanup();
  });

  test('M11 批量软件源与批量清理设置只影响选中应用并逐项报告', async () => {
    const env = createTestEnv();
    const fa = makeIpa({ bundleId: 'com.batch.a', version: '1.0', build: '1', marker: 'ba' });
    const fb = makeIpa({ bundleId: 'com.batch.b', version: '1.0', build: '1', marker: 'bb' });
    await uploadIpa(env.app, fa.path, ADMIN);
    await uploadIpa(env.app, fb.path, ADMIN);
    const apps = (await (await env.app.request('/api/apps')).json()).apps as any[];
    const a = apps.find((x) => x.bundleId === 'com.batch.a');
    const b = apps.find((x) => x.bundleId === 'com.batch.b');

    const sid = (await (await env.app.request('/api/sources', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '批量源' }) })).json()).id;
    const rSrc = await (await env.app.request('/api/apps/batch/sources', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ appIds: [a.id], sourceId: sid }),
    })).json();
    expect(rSrc.results[0].ok).toBe(true);
    expect((env.db.query('SELECT COUNT(*) AS n FROM source_members').get() as { n: number }).n).toBe(1);

    await env.app.request('/api/apps/batch/cleanup-settings', {
      method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ appIds: [a.id], cleanupEnabled: true, keepVersions: 3 }),
    });
    const settingsA = JSON.parse((env.db.query('SELECT settings_json FROM apps WHERE id = ?').get(a.id) as any).settings_json);
    const settingsB = JSON.parse((env.db.query('SELECT settings_json FROM apps WHERE id = ?').get(b.id) as any).settings_json);
    expect(settingsA.keepVersions).toBe(3);
    expect(settingsB.keepVersions).toBeUndefined();

    fa.cleanup(); fb.cleanup();
    env.cleanup();
  });
});
