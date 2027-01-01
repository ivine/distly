import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';
import { createLocalBackup, restoreLocalBackup } from '../src/backup';
import { extractZipEntry, listZipStore, writeZipStore } from '../src/zip-store';
import { isMaintenance } from '../src/maintenance';
import { runScheduledTasks, createScheduleState } from '../src/scheduler';
import { recycleBuildGroup } from '../src/recycle';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

async function rewriteManifest(zipPath: string, mutate: (m: Record<string, unknown>) => void, extraEntry?: { name: string; data: Buffer }) {
  const work = mkdtempSync(join(tmpdir(), 'distly-tamper-'));
  try {
    const entries = listZipStore(zipPath);
    for (const e of entries) {
      extractZipEntry(zipPath, e, join(work, e.name));
    }
    const mf = JSON.parse(readFileSync(join(work, 'manifest.json'), 'utf8'));
    mutate(mf);
    writeFileSync(join(work, 'manifest.json'), JSON.stringify(mf));
    const specs = listZipStore(zipPath).map((e) => ({ name: e.name, filePath: join(work, e.name) }));
    if (extraEntry) {
      const p = join(work, extraEntry.name);
      mkdirSync(join(work, 'extra'), { recursive: true });
      writeFileSync(p, extraEntry.data);
      specs.push({ name: extraEntry.name, filePath: p });
    }
    writeZipStore(zipPath, specs);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

describe('存储恢复复审回归', () => {
  test('完整备份缺少本地文件时明确失败，不写 backup_records 也不遗留 zip', async () => {
    const env = createTestEnv();
    const f = makeIpa({ bundleId: 'com.miss.src', version: '1.0', build: '1' });
    const up = await uploadIpa(env.app, f.path, ADMIN);
    const b = env.db.query('SELECT storage_key FROM builds WHERE id = ?').get(up.body.build.id) as { storage_key: string };
    const targetRoot = join(env.dir, 'packages');
    rmSync(join(targetRoot, b.storage_key), { force: true });

    await expect(createLocalBackup(env.db, env.dir, 'full')).rejects.toThrow('本地安装包文件缺失');
    expect((env.db.query('SELECT COUNT(*) AS n FROM backup_records').get() as { n: number }).n).toBe(0);
    expect(readdirSync(join(env.dir, 'backups')).filter((n) => n.endsWith('.zip'))).toHaveLength(0);
    f.cleanup();
    env.cleanup();
  });

  test('恢复以快照本地存储映射为准（当前库已删除存储），并拒绝清单缺失/多余/大小或路径非法', async () => {
    const env = createTestEnv();
    const rootA = mkdtempSync(join(tmpdir(), 'distly-snaproot-'));
    const add = await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: 'snap-local', driver: 'local', isDefault: true, config: { path: rootA } }) });
    const sid = ((await add.json()) as { id: string }).id;
    const f = makeIpa({ bundleId: 'com.snap.map', version: '1.0', build: '1' });
    const up = await uploadIpa(env.app, f.path, ADMIN, { storageId: sid });
    const key = (env.db.query('SELECT storage_key FROM builds WHERE id = ?').get(up.body.build.id) as { storage_key: string }).storage_key;

    const created = await createLocalBackup(env.db, env.dir, 'full');
    const zipPath = join(env.dir, 'backups', created.name);
    const origZip = readFileSync(zipPath);

    // 当前库删除该存储记录，恢复仍按快照 rootA 落盘
    env.db.query('DELETE FROM storages WHERE id = ?').run(sid);
    rmSync(join(rootA, key), { force: true });
    const res = await restoreLocalBackup(env.db, env.dir, created.id);
    expect(res.ok).toBe(true);
    expect(res.missingFiles).toEqual([]);
    expect(existsSync(join(rootA, key))).toBe(true);

    const assertRejected = async (label: string, mutate: (m: Record<string, unknown>) => void, extra?: { name: string; data: Buffer }) => {
      writeFileSync(zipPath, origZip);
      await rewriteManifest(zipPath, mutate, extra);
      const before = env.db.query('SELECT COUNT(*) AS n FROM builds').get();
      await expect(restoreLocalBackup(env.db, env.dir, created.id), label).rejects.toThrow();
      expect(isMaintenance(env.db), `${label} 维护锁释放`).toBe(false);
      expect(env.db.query('SELECT COUNT(*) AS n FROM builds').get(), label).toEqual(before);
    };

    await assertRejected('多余清单项', (m) => {
      (m.files as unknown[]).push({ ...(m.files as Record<string, unknown>[])[0], storageKey: 'extra.pkg', entryName: 'storage-packages/extra.pkg' });
    }, { name: 'storage-packages/extra.pkg', data: Buffer.from('x') });

    await assertRejected('缺失清单项', (m) => { (m as { files: unknown[] }).files = []; });

    await assertRejected('大小不符', (m) => {
      (m.files as { size: number }[])[0].size += 1;
    });

    await assertRejected('相对路径越界', (m) => {
      (m.files as { storageKey: string }[])[0].storageKey = '../escape.ipa';
    });

    writeFileSync(zipPath, origZip);
    f.cleanup();
    rmSync(rootA, { recursive: true, force: true });
    env.cleanup();
  });

  test('beginMaintenance setKv 失败、tmp 目录创建失败、替换前 tmp 拷贝失败与 beforeDbCommit 抛错均释放维护锁与临时文件', async () => {
    const env = createTestEnv();
    const f = makeIpa({ bundleId: 'com.lock.clean', version: '1.0', build: '1' });
    await uploadIpa(env.app, f.path, ADMIN);
    const iconDir = join(env.dir, 'icons');
    mkdirSync(iconDir, { recursive: true });
    const iconPath = join(iconDir, 'k.png');
    writeFileSync(iconPath, 'icon-before');
    const full = await createLocalBackup(env.db, env.dir, 'full');
    writeFileSync(iconPath, 'icon-current');

    const assertCleanLock = () => {
      expect(isMaintenance(env.db)).toBe(false);
      expect(env.db.query("SELECT value FROM kv WHERE key = 'maintenance_mode'").get()).toEqual({ value: '0' });
      const leftovers: string[] = [];
      const walk = (d: string) => {
        if (!existsSync(d)) return;
        for (const name of readdirSync(d)) {
          const p = join(d, name);
          if (name.includes('.restore-')) leftovers.push(p);
          if (statSync(p).isDirectory()) walk(p);
        }
      };
      walk(env.dir);
      expect(leftovers).toEqual([]);
      expect(readdirSync(join(env.dir, 'temp')).filter((n) => n.startsWith('restore-'))).toEqual([]);
    };

    // 1) beginMaintenance 内 setKv 失败
    env.db.run("CREATE TRIGGER block_maint BEFORE INSERT ON kv WHEN NEW.key = 'maintenance_mode' AND NEW.value = '1' BEGIN SELECT RAISE(ABORT, 'kv blocked'); END");
    await expect(restoreLocalBackup(env.db, env.dir, full.id)).rejects.toThrow();
    env.db.run('DROP TRIGGER block_maint');
    assertCleanLock();

    // 2) beginMaintenance 后 mkdirSync 失败：把 dataDir/temp 变成普通文件
    rmSync(join(env.dir, 'temp'), { recursive: true, force: true });
    writeFileSync(join(env.dir, 'temp'), 'not-a-dir');
    await expect(restoreLocalBackup(env.db, env.dir, full.id)).rejects.toThrow();
    rmSync(join(env.dir, 'temp'), { force: true });
    mkdirSync(join(env.dir, 'temp'), { recursive: true });
    assertCleanLock();

    // 3) 替换前 tmp 拷贝失败（beforeFileApply 中删除暂存包）
    await expect(restoreLocalBackup(env.db, env.dir, full.id, undefined, {
      hooks: {
        beforeFileApply: () => {
          const rdir = readdirSync(join(env.dir, 'temp')).find((n) => n.startsWith('restore-'))!;
          const pkgRoot = join(env.dir, 'temp', rdir, 'stage', 'storage-packages');
          const rmFiles = (d: string) => {
            for (const n of readdirSync(d)) {
              const p = join(d, n);
              if (statSync(p).isDirectory()) rmFiles(p);
              else rmSync(p);
            }
          };
          rmFiles(pkgRoot);
        },
      },
    })).rejects.toThrow('已回滚现有文件');
    assertCleanLock();
    expect(readFileSync(iconPath, 'utf8')).toBe('icon-current');

    // 4) beforeDbCommit 抛错回滚文件并释放维护锁
    await expect(restoreLocalBackup(env.db, env.dir, full.id, undefined, {
      hooks: { beforeDbCommit: () => { throw new Error('boom-before-commit'); } },
    })).rejects.toThrow('已回滚文件与数据库');
    assertCleanLock();
    expect(readFileSync(iconPath, 'utf8')).toBe('icon-current');
    expect(env.db.query('SELECT COUNT(*) AS n FROM builds').get()).toEqual({ n: 1 });

    f.cleanup();
    env.cleanup();
  });

  test('延迟清理任务通过 runTrackedWrite 与恢复互斥；恢复持锁时定时任务跳过', async () => {
    const env = createTestEnv();
    let inFlightDeletes = 0;
    const remote = new Map<string, Buffer>();
    const srv = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (req.method === 'MKCOL') return new Response(null, { status: 201 });
        if (req.method === 'PUT') { remote.set(p, Buffer.from(await req.arrayBuffer())); return new Response('', { status: 200 }); }
        if (req.method === 'DELETE') {
          inFlightDeletes++;
          await new Promise((r) => setTimeout(r, 120));
          remote.delete(p);
          inFlightDeletes--;
          return new Response(null, { status: 204 });
        }
        return new Response('ok');
      },
    });
    await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: 'dav-sched', driver: 'webdav', isDefault: true, config: { baseUrl: `http://127.0.0.1:${srv.port}/dav` } }) });
    const f1 = makeIpa({ bundleId: 'com.sched.race', version: '1.0', build: '1', marker: 'm1' });
    const f2 = makeIpa({ bundleId: 'com.sched.race', version: '2.0', build: '2', marker: 'm2' });
    await uploadIpa(env.app, f1.path, ADMIN);
    await uploadIpa(env.app, f2.path, ADMIN);
    await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ cleanupEnabled: true }) });
    env.db.query(`UPDATE apps SET settings_json = '{"cleanupEnabled":true,"keepVersions":1,"keepBuilds":1}'`).run();

    const full = await createLocalBackup(env.db, env.dir, 'light');
    const schedDone = runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 28, 3, 0, 0), state: createScheduleState() });
    let cleanupCompletedBeforeRestoreApply = false;
    const rest = await restoreLocalBackup(env.db, env.dir, full.id, undefined, {
      hooks: {
        beforeFileApply: () => {
          cleanupCompletedBeforeRestoreApply = inFlightDeletes === 0 && (env.db.query('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n === 1;
        },
      },
    });
    const schedRes = await schedDone;
    expect(schedRes.cleanupRan).toBe(true);
    expect(cleanupCompletedBeforeRestoreApply).toBe(true);
    expect(rest.ok).toBe(true);

    // 恢复持锁期间定时任务跳过且不进入清理
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    const restoring = restoreLocalBackup(env.db, env.dir, full.id, undefined, { hooks: { beforeFileApply: async () => { entered(); await gate; } } });
    await enteredP;
    const skipped = await runScheduledTasks(env.db, env.dir, { now: new Date(2026, 11, 29, 3, 0, 0), state: createScheduleState() });
    expect(skipped.skippedMaintenance).toBe(true);
    expect(skipped.cleanupRan).toBe(false);
    releaseGate();
    expect((await restoring).ok).toBe(true);

    srv.stop(true); f1.cleanup(); f2.cleanup(); env.cleanup();
  });

  test('recycleBuildGroup 异步删文件期间新增构建时保留父记录与新构建且不提前删关联源', async () => {
    const env = createTestEnv();
    let concurrentBuildId = '';
    let inserted = false;
    let remoteDeletes = 0;
    const srv = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (req.method === 'MKCOL') return new Response(null, { status: 201 });
        if (req.method === 'PUT') return new Response('', { status: 200 });
        if (req.method === 'DELETE') {
          remoteDeletes++;
          if (!inserted) {
            inserted = true;
            concurrentBuildId = crypto.randomUUID();
            const orig = dbOrig();
            dbInsertClone(concurrentBuildId, orig.id, '99');
            await new Promise((r) => setTimeout(r, 50));
          }
          return new Response(null, { status: 204 });
        }
        return new Response('ok');
      },
    });
    const dbOrig = () => env.db.query('SELECT id, version_id FROM builds ORDER BY created_at ASC LIMIT 1').get() as { id: string };
    const dbInsertClone = (id: string, fromId: string, bn: string) => {
      env.db.query(`INSERT INTO builds (id, version_id, build_number, sha256, file_size, original_filename, storage_id, storage_key, status, source, created_at)
        SELECT ?, version_id, ?, ?, file_size, original_filename, storage_id, storage_key, status, 'web', ? FROM builds WHERE id = ?`).run(
        id, bn, `sha-${id}`, new Date().toISOString(), fromId,
      );
    };
    const r = await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: 'dav-rc', driver: 'webdav', isDefault: true, config: { baseUrl: `http://127.0.0.1:${srv.port}/dav` } }) });
    expect(r.status).toBe(201);
    const f = makeIpa({ bundleId: 'com.rc.concurrent', version: '1.0', build: '1' });
    const up = await uploadIpa(env.app, f.path, ADMIN);
    const appId = up.body.app.id;
    const verId = (env.db.query('SELECT version_id FROM builds WHERE id = ?').get(up.body.build.id) as { version_id: string }).version_id;
    env.db.query('INSERT INTO sources (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run('src-1', 's', 's', new Date().toISOString());
    env.db.query('INSERT INTO source_members (source_id, app_id) VALUES (?, ?)').run('src-1', appId);

    const builds = env.db.query('SELECT * FROM builds').all();
    const res = await recycleBuildGroup(env.db, env.dir, undefined, builds as never, { scope: 'app', scopeId: appId });
    expect(res.deletedCount).toBe(1);
    expect(res.parentRetained).toBe(true);
    expect(env.db.query('SELECT id FROM apps WHERE id = ?').get(appId)).not.toBeNull();
    expect(env.db.query('SELECT id FROM builds WHERE id = ?').get(concurrentBuildId)).not.toBeNull();
    expect(env.db.query('SELECT source_id FROM source_members WHERE app_id = ?').get(appId)).toEqual({ source_id: 'src-1' });
    expect(remoteDeletes).toBe(1);

    srv.stop(true); f.cleanup(); env.cleanup();
  });

  test('删除路由在父记录因并发新增构建被保留时不误报成功', async () => {
    for (const mode of ['version', 'app', 'batch'] as const) {
      const env = createTestEnv();
      let inserted = false;
      let concurrentBuildId = '';
      const srv = Bun.serve({
        port: 0,
        fetch: async (req) => {
          if (req.method === 'MKCOL') return new Response(null, { status: 201 });
          if (req.method === 'PUT') return new Response('', { status: 200 });
          if (req.method === 'DELETE') {
            if (!inserted) {
              inserted = true;
              concurrentBuildId = crypto.randomUUID();
              const orig = env.db.query('SELECT id, version_id FROM builds ORDER BY created_at ASC LIMIT 1').get() as { id: string; version_id: string };
              env.db.query(`INSERT INTO builds (id, version_id, build_number, sha256, file_size, original_filename, storage_id, storage_key, status, source, created_at)
                SELECT ?, version_id, '99', ?, file_size, original_filename, storage_id, storage_key, status, 'web', ? FROM builds WHERE id = ?`).run(
                concurrentBuildId, `sha-${concurrentBuildId}`, new Date().toISOString(), orig.id,
              );
              await new Promise((r) => setTimeout(r, 50));
            }
            return new Response(null, { status: 204 });
          }
          return new Response('ok');
        },
      });
      const r = await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: `dav-${mode}`, driver: 'webdav', isDefault: true, config: { baseUrl: `http://127.0.0.1:${srv.port}/dav` } }) });
      expect(r.status).toBe(201);
      const f = makeIpa({ bundleId: `com.rc.${mode}`, version: '1.0', build: '1' });
      const up = await uploadIpa(env.app, f.path, ADMIN);
      const appId = up.body.app.id;
      const verId = (env.db.query('SELECT version_id FROM builds WHERE id = ?').get(up.body.build.id) as { version_id: string }).version_id;

      if (mode === 'batch') {
        const res = await env.app.request('/api/apps/batch/delete', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appIds: [appId] }) });
        expect(res.status).toBe(200);
        const body = await res.json() as { results: { appId: string; ok: boolean; error?: string }[] };
        expect(body.results).toHaveLength(1);
        expect(body.results[0].ok).toBe(false);
        expect(body.results[0].error).toContain('原构建已删除');
        expect(body.results[0].error).toContain('新增构建');
        expect(body.results[0].error).toContain('保留父记录');
      } else {
        const url = mode === 'version' ? `/api/versions/${verId}` : `/api/apps/${appId}`;
        const res = await env.app.request(url, { method: 'DELETE', headers: jsonAuth });
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; message: string };
        expect(body.code).toBe('parent_retained');
        expect(body.message).toContain('原构建已删除');
        expect(body.message).toContain('新增构建');
        expect(body.message).toContain('保留父记录');
      }

      expect(env.db.query('SELECT id FROM apps WHERE id = ?').get(appId)).not.toBeNull();
      expect(env.db.query('SELECT id FROM builds WHERE id = ?').get(concurrentBuildId)).not.toBeNull();
      srv.stop(true); f.cleanup(); env.cleanup();
    }
  });
});
