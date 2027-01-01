import { describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { createTestEnv, makeIpa, uploadIpa, authHeader, sha256Buf } from './helpers';
import { createConfiguredBackup } from '../src/backup';
import { createScheduleState, runScheduledTasks, startScheduler } from '../src/scheduler';
import { openDb } from '../src/db';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

function startDavMock() {
  const files = new Map<string, Buffer>();
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (req.method === 'MKCOL' || req.method === 'OPTIONS') return new Response(null, { status: 201 });
      if (req.method === 'PUT') {
        files.set(p, Buffer.from(await req.arrayBuffer()));
        return new Response(null, { status: 201 });
      }
      if (req.method === 'GET') {
        const f = files.get(p);
        return f ? new Response(new Uint8Array(f)) : new Response('not found', { status: 404 });
      }
      if (req.method === 'DELETE') {
        files.delete(p);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 200 });
    },
  });
  return { files, baseUrl: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe('M10.T4 定时备份调度与保留策略', () => {
  test('按设定时间触发、同分钟幂等、错误时间/关闭不触发，自动备份按保留份数裁剪且不动手动备份', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.sched.app', version: '1.0', build: '1', marker: 's1' });
    await uploadIpa(env.app, ipa.path, ADMIN);
    await env.app.request('/api/settings', {
      method: 'PATCH', headers: jsonAuth,
      body: JSON.stringify({ backupEnabled: true, backupTime: '02:00', backupKeep: 3, backupType: 'light' }),
    });
    const manual = await createConfiguredBackup(env.db, env.dir, 'full', { origin: 'manual' });
    const state = createScheduleState();

    const r1 = await runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 28, 2, 0, 15), state });
    expect(r1.backupCreated).toBeTruthy();
    const sameMin = await runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 28, 2, 0, 50), state });
    expect(sameMin.backupCreated).toBeNull();

    // 跨 6 天每天 02:00 触发（第 2~7 天，其中第 4 天 12:00 非备份时间不触发）
    const autoZips: string[] = [];
    for (let day = 29; day <= 34; day++) {
      if (day === 32) {
        const wrong = await runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 28 + (day - 28), 12, 0, 0), state });
        expect(wrong.backupCreated).toBeNull();
      }
      const r = await runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 28 + (day - 28), 2, 0, 10), state });
      expect(r.backupCreated).toBeTruthy();
    }
    const autoRows = env.db.query("SELECT name FROM backup_records WHERE origin = 'auto' ORDER BY created_at DESC, rowid DESC").all() as { name: string }[];
    expect(autoRows.length).toBe(3);
    for (const r of autoRows) {
      expect(existsSync(join(env.dir, 'backups', r.name))).toBe(true);
    }
    const allAutoNames = (env.db.query("SELECT name FROM backup_records WHERE origin = 'auto'").all() as { name: string }[]).map((r) => r.name);
    expect(allAutoNames.length).toBe(3);
    expect(existsSync(join(env.dir, 'backups', manual.name))).toBe(true);
    const manualRow = env.db.query("SELECT COUNT(*) AS n FROM backup_records WHERE origin = 'manual'").get() as { n: number };
    expect(manualRow.n).toBe(1);
    expect(autoZips.length).toBe(0);

    // 关闭自动备份后不触发；keep=0 时允许清空自动备份
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ backupEnabled: false }) });
    const off = await runScheduledTasks(env.db, env.dir, { now: new Date(2027, 0, 10, 2, 0, 0), state });
    expect(off.backupCreated).toBeNull();
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ backupEnabled: true, backupKeep: 0 }) });
    await runScheduledTasks(env.db, env.dir, { now: new Date(2027, 0, 11, 2, 0, 0), state });
    expect((env.db.query("SELECT COUNT(*) AS n FROM backup_records WHERE origin = 'auto'").get() as { n: number }).n).toBe(0);
    expect((env.db.query("SELECT COUNT(*) AS n FROM backup_records WHERE origin = 'manual'").get() as { n: number }).n).toBe(1);

    ipa.cleanup();
    env.cleanup();
  });

  test('真实 setInterval 定时器在短周期下自动触发且同一分钟不重复生成', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.timer.app', version: '1.0', build: '1', marker: 't1' });
    await uploadIpa(env.app, ipa.path, ADMIN);
    await env.app.request('/api/settings', {
      method: 'PATCH', headers: jsonAuth,
      body: JSON.stringify({ backupEnabled: true, backupTime: '02:00', backupKeep: 5, backupType: 'light' }),
    });
    const handle = startScheduler(env.db, env.dir, {
      intervalMs: 25,
      nowFn: () => new Date(2026, 11, 28, 2, 0, 5),
    });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const n = (env.db.query("SELECT COUNT(*) AS n FROM backup_records WHERE origin = 'auto'").get() as { n: number }).n;
      if (n >= 1) break;
      await Bun.sleep(20);
    }
    expect(handle.state.lastBackupKey).toBe('2026-12-28 02:00');
    await Bun.sleep(120);
    handle.stop();
    expect((env.db.query("SELECT COUNT(*) AS n FROM backup_records WHERE origin = 'auto'").get() as { n: number }).n).toBe(1);
    ipa.cleanup();
    env.cleanup();
  });
});

describe('M10.T5 维护模式恢复、缺失远程文件与迁移失败停机', () => {
  test('维护模式拦截上传、恢复成功/失败后解除维护，恢复后历史下载与订阅地址可用且哈希正确', async () => {
    const env = createTestEnv();
    const f1 = makeIpa({ bundleId: 'com.maint.app', version: '1.0', build: '10', marker: 'm1' });
    const f2 = makeIpa({ bundleId: 'com.maint.app', version: '1.1', build: '20', marker: 'm2' });
    const f3 = makeIpa({ bundleId: 'com.maint.app', version: '2.0', build: '30', marker: 'm3' });
    const r1 = (await uploadIpa(env.app, f1.path, ADMIN)).body;
    await uploadIpa(env.app, f2.path, ADMIN);
    const full = (await (await env.app.request('/api/backups', {
      method: 'POST', headers: jsonAuth, body: JSON.stringify({ type: 'full' }),
    })).json()) as { id: string };
    const sourceBefore = await (await env.app.request('/source.json')).json();

    // 备份后上传 2.0，维护标志置位期间上传返回 503
    await uploadIpa(env.app, f3.path, ADMIN);
    env.db.query("INSERT INTO kv (key, value) VALUES ('maintenance_mode', '1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
    const duringMaint = await uploadIpa(env.app, f1.path, ADMIN);
    expect(duringMaint.status).toBe(503);
    expect(duringMaint.body.message).toContain('维护');

    // 用错误密钥触发恢复失败：finally 必须将维护标志复位为 '0'
    const origSecret = (env.db.query("SELECT value FROM kv WHERE key = 'secret_key'").get() as { value: string }).value;
    env.db.query("UPDATE kv SET value = '0' WHERE key = 'secret_key'").run();
    const failRes = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(failRes.status).toBe(400);
    expect(env.db.query("SELECT value FROM kv WHERE key = 'maintenance_mode'").get()).toEqual({ value: '0' });
    env.db.query("UPDATE kv SET value = ? WHERE key = 'secret_key'").run(origSecret);

    // 正常恢复：维护标志解除，DB 回到 2 个构建，历史固定地址、latest 与订阅均指向恢复后的构建
    const okRes = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(okRes.status).toBe(200);
    expect(env.db.query("SELECT value FROM kv WHERE key = 'maintenance_mode'").get()).toEqual({ value: '0' });
    expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(2);

    const fixedDl = await env.app.request(`/download/${r1.app.id}/1.0/10`);
    expect(fixedDl.status).toBe(200);
    expect(sha256Buf(await fixedDl.arrayBuffer())).toBe(sha256Buf(await Bun.file(f1.path).arrayBuffer()));
    const latestDl = await env.app.request(`/download/${r1.app.id}/latest`);
    expect(sha256Buf(await latestDl.arrayBuffer())).toBe(sha256Buf(await Bun.file(f2.path).arrayBuffer()));
    const srcAfter = await (await env.app.request('/source.json')).json();
    expect(srcAfter).toEqual(sourceBefore);
    expect(srcAfter.apps[0].versions[0].version).toBe('1.1');

    // 维护解除后新上传恢复可用
    const afterUp = await uploadIpa(env.app, f3.path, ADMIN);
    expect(afterUp.status).toBe(200);

    for (const f of [f1, f2, f3]) f.cleanup();
    env.cleanup();
  });

  test('本地与远程备份文件均缺失时恢复明确失败、不改数据且不留维护锁', async () => {
    const env = createTestEnv();
    const dav = startDavMock();
    try {
      const ipa = makeIpa({ bundleId: 'com.miss.app', version: '1.0', build: '1', marker: 'miss1' });
      await uploadIpa(env.app, ipa.path, ADMIN);
      const davRes = await env.app.request('/api/storages', {
        method: 'POST', headers: jsonAuth,
        body: JSON.stringify({ name: 'RemoteBak', driver: 'webdav', config: { baseUrl: `${dav.baseUrl}/dav` } }),
      });
      const davId = (await davRes.json()).id as string;
      const rec = await createConfiguredBackup(env.db, env.dir, 'full', { remoteStorageId: davId });
      const localZip = join(env.dir, 'backups', rec.name);
      expect(existsSync(localZip)).toBe(true);
      expect(dav.files.size).toBe(1);

      // 模拟远端文件丢失 + 本地 zip 丢失
      dav.files.clear();
      unlinkSync(localZip);
      const before = (env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n;
      const res = await env.app.request(`/api/backups/${rec.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
      expect(res.status).toBe(400);
      expect((await res.json()).message).toContain('404');
      expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(before);
      expect(env.db.query("SELECT value FROM kv WHERE key = 'maintenance_mode'").get() ?? { value: '0' }).not.toEqual({ value: '1' });
      expect(existsSync(localZip)).toBe(false);

      // 纯本地备份本地 zip 被删也明确报错
      const localRec = await createConfiguredBackup(env.db, env.dir, 'light');
      unlinkSync(join(env.dir, 'backups', localRec.name));
      const res2 = await env.app.request(`/api/backups/${localRec.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
      expect(res2.status).toBe(400);
      expect((await res2.json()).message).toContain('本地备份文件已不存在');
      expect((env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n).toBe(before);

      ipa.cleanup();
    } finally {
      dav.stop();
    }
    env.cleanup();
  });

  test('迁移版本记录与表结构不一致导致迁移失败：openDb 回滚且生产入口子进程非零退出停机', async () => {
    const brokenDir = mkdtempSync(join(tmpdir(), 'distly-mig-fail-'));
    try {
      const seed = openDb(brokenDir);
      seed.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        'keep-app', 'ios', 'com.keep', '保留数据', new Date().toISOString(), new Date().toISOString(),
      );
      seed.close();
      // 人为制造版本 4 未登记但列已存在的漂移状态，触发 ALTER TABLE 重复列失败
      const raw = new Database(join(brokenDir, 'distly.db'));
      raw.query('DELETE FROM schema_migrations WHERE version = 4').run();
      raw.close();

      expect(() => openDb(brokenDir)).toThrow();
      const check = new Database(join(brokenDir, 'distly.db'), { readonly: true });
      expect((check.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(3);
      expect((check.query("SELECT name FROM apps WHERE id = 'keep-app'").get() as { name: string }).name).toBe('保留数据');
      check.close();

      const entry = join(import.meta.dir, '../src/index.ts');
      const proc = Bun.spawn([process.execPath, entry], {
        env: { ...process.env, DISTLY_DATA_DIR: brokenDir, DISTLY_PORT: '43981', DISTLY_ADMIN_TOKEN: ADMIN },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const code = await Promise.race([
        proc.exited,
        Bun.sleep(15_000).then(() => -999),
      ]);
      if (code === -999) proc.kill();
      expect(code).not.toBe(0);
      expect(code).not.toBe(-999);
      const stderr = await new Response(proc.stderr).text();
      expect(stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(brokenDir, { recursive: true, force: true });
    }
  });
});
