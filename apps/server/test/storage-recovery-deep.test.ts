import { describe, expect, test } from 'bun:test';
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';
import { createLocalBackup, restoreLocalBackup } from '../src/backup';
import { listZipStore, writeZipStore } from '../src/zip-store';
import { setZipWorkerPathForTests } from '../src/zip-jobs';
import { resetMaintenanceOnStartup } from '../src/maintenance';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

async function makeFullBackup(env: ReturnType<typeof createTestEnv>) {
  const r = await env.app.request('/api/backups', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ type: 'full' }) });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; name: string };
}

describe('存储与恢复审查 P0/P1 深度验证', () => {
  test('完整备份按稳定存储 ID 备份所有本地存储的被引用包，兼容相同相对路径并忽略无关文件与兼容旧包', async () => {
    const env = createTestEnv();
    const rootA = mkdtempSync(join(tmpdir(), 'distly-storeA-'));
    const rootB = mkdtempSync(join(tmpdir(), 'distly-storeB-'));
    const addSt = async (name: string, path: string, isDefault: boolean) => {
      const r = await env.app.request('/api/storages', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name, driver: 'local', isDefault, config: { path } }) });
      return ((await r.json()) as { id: string }).id;
    };
    const sidA = await addSt('A', rootA, true);
    const sidB = await addSt('B', rootB, false);
    const f1 = makeIpa({ bundleId: 'com.multi.local', version: '1.0', build: '1', marker: 'one' });
    const f2 = makeIpa({ bundleId: 'com.multi.local', version: '2.0', build: '2', marker: 'two' });
    const u1 = await uploadIpa(env.app, f1.path, ADMIN, { storageId: sidA });
    const u2 = await uploadIpa(env.app, f2.path, ADMIN, { storageId: sidB });
    const bytesA = readFileSync(f1.path);
    const bytesB = readFileSync(f2.path);
    env.db.query('UPDATE builds SET storage_key = ? WHERE id = ?').run('shared/rel.bin', u1.body.build.id);
    env.db.query('UPDATE builds SET storage_key = ? WHERE id = ?').run('shared/rel.bin', u2.body.build.id);
    mkdirSync(join(rootA, 'shared'), { recursive: true });
    mkdirSync(join(rootB, 'shared'), { recursive: true });
    writeFileSync(join(rootA, 'shared/rel.bin'), bytesA);
    writeFileSync(join(rootB, 'shared/rel.bin'), bytesB);
    writeFileSync(join(rootA, 'unrelated-secret.bin'), 'do-not-backup');

    const full = await makeFullBackup(env);
    const names = listZipStore(join(env.dir, 'backups', full.name)).map((e) => e.name);
    expect(names.filter((n) => n.startsWith('storage-packages/'))).toHaveLength(2);
    expect(names.some((n) => n.includes('unrelated'))).toBe(false);

    rmSync(join(rootA, 'shared'), { recursive: true, force: true });
    rmSync(join(rootB, 'shared'), { recursive: true, force: true });
    const restore = await restoreLocalBackup(env.db, env.dir, full.id);
    expect(restore.missingFiles).toEqual([]);
    expect(readFileSync(join(rootA, 'shared/rel.bin'))).toEqual(bytesA);
    expect(readFileSync(join(rootB, 'shared/rel.bin'))).toEqual(bytesB);
    expect(existsSync(join(rootA, 'unrelated-secret.bin'))).toBe(true);

    // 旧格式备份：无 manifest.files，包位于 packages/ 下
    const legacySnap = join(env.dir, 'temp', 'legacy-snap.db');
    env.db.query(`VACUUM INTO '${legacySnap}'`).run();
    const m = { formatVersion: 1, appVersion: '0.1.0', dbSchemaVersion: 2, type: 'full', createdAt: new Date().toISOString(), secretKeyFingerprint: JSON.parse((env.db.query("SELECT manifest_json FROM backup_records WHERE id = ?").get(full.id) as { manifest_json: string }).manifest_json).secretKeyFingerprint, counts: { apps: 1, versions: 2, builds: 2 } };
    const legacyPkg = join(env.dir, 'temp', 'legacy-pkg.ipa');
    writeFileSync(legacyPkg, bytesA);
    writeZipStore(join(env.dir, 'backups', 'legacy.zip'), [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) },
      { name: 'distly.db', filePath: legacySnap },
      { name: 'packages/legacy-only.ipa', filePath: legacyPkg },
    ]);
    env.db.query("INSERT INTO backup_records (id, name, type, size, manifest_json, created_at) VALUES ('legacy-1', 'legacy.zip', 'full', 1, '{}', ?)").run(new Date().toISOString());
    const legacyRes = await restoreLocalBackup(env.db, env.dir, 'legacy-1');
    expect(legacyRes.ok).toBe(true);
    expect(existsSync(join(env.dir, 'packages/legacy-only.ipa'))).toBe(true);

    f1.cleanup(); f2.cleanup();
    rmSync(rootA, { recursive: true, force: true }); rmSync(rootB, { recursive: true, force: true });
    env.cleanup();
  });

  test('损坏、文件写入失败、数据库提交失败与并发中断均不覆盖当前数据且维护可解锁', async () => {
    const env = createTestEnv();
    const f1 = makeIpa({ bundleId: 'com.safe.restore', version: '1.0', build: '1', marker: 'safe1' });
    const r1 = await uploadIpa(env.app, f1.path, ADMIN);
    const iconPath = join(env.dir, 'icons', 'custom-safe.png');
    mkdirSync(join(env.dir, 'icons'), { recursive: true });
    writeFileSync(iconPath, 'icon-in-backup');
    const full = await makeFullBackup(env);
    const f2 = makeIpa({ bundleId: 'com.safe.restore', version: '2.0', build: '2', marker: 'after-backup' });
    await uploadIpa(env.app, f2.path, ADMIN);
    writeFileSync(iconPath, 'icon-current');

    const assertCurrentUntouched = () => {
      expect(env.db.query('SELECT COUNT(*) AS n FROM builds').get()).toEqual({ n: 2 });
      expect(readFileSync(iconPath, 'utf8')).toBe('icon-current');
      expect(env.db.query('SELECT value FROM kv WHERE key = ?').get('maintenance_mode')).toEqual({ value: '0' });
    };

    // 精确定位包数据区篡改 CRC
    const zipPath = join(env.dir, 'backups', full.name);
    const raw = readFileSync(zipPath);
    const origRaw = Buffer.from(raw);
    const pkgEntry = listZipStore(zipPath).find((e) => e.name.startsWith('storage-packages/'))!;
    const lfd = openSync(zipPath, 'r');
    const lh = Buffer.alloc(30);
    readSync(lfd, lh, 0, 30, pkgEntry.localHeaderOffset);
    closeSync(lfd);
    const dataOffset = pkgEntry.localHeaderOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    raw[dataOffset + 10] ^= 0x55;
    writeFileSync(zipPath, raw);
    const badCrc = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(badCrc.status).toBe(400);
    assertCurrentUntouched();
    writeFileSync(zipPath, origRaw);

    // 文件替换中途失败
    await expect(restoreLocalBackup(env.db, env.dir, full.id, undefined, { hooks: { failWriteIndex: 1 } })).rejects.toThrow('已回滚现有文件');
    assertCurrentUntouched();

    // 文件已替换但数据库失败 -> 文件也回滚
    await expect(restoreLocalBackup(env.db, env.dir, full.id, undefined, { hooks: { failDbCommit: true } })).rejects.toThrow('已回滚文件与数据库');
    assertCurrentUntouched();

    // 恢复持锁期间拦截普通写与并发恢复；退出后自动解锁
    let releaseHook!: () => void;
    const gate = new Promise<void>((resolve) => { releaseHook = resolve; });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const restoring = restoreLocalBackup(env.db, env.dir, full.id, undefined, {
      hooks: { beforeFileApply: async () => { enteredResolve(); await gate; } },
    });
    await entered;
    const blockedSettings = await env.app.request('/api/settings', { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ autoIncrement: true }) });
    expect(blockedSettings.status).toBe(503);
    const blockedChunk = await env.app.request('/api/uploads/chunked', { method: 'POST', headers: jsonAuth, body: '{}' });
    expect(blockedChunk.status).toBe(503);
    const concurrent = await env.app.request(`/api/backups/${full.id}/restore`, { method: 'POST', headers: authHeader(ADMIN) });
    expect(concurrent.status).toBe(409);
    expect((await (await env.app.request('/api/health')).json()).ok).toBe(true);
    releaseHook();
    const done = await restoring;
    expect(done.ok).toBe(true);
    expect(env.db.query('SELECT COUNT(*) AS n FROM builds').get()).toEqual({ n: 1 });
    expect(env.db.query('SELECT value FROM kv WHERE key = ?').get('maintenance_mode')).toEqual({ value: '0' });

    env.db.query("UPDATE kv SET value = '1' WHERE key = 'maintenance_mode'").run();
    resetMaintenanceOnStartup(env.db);
    expect(env.db.query('SELECT value FROM kv WHERE key = ?').get('maintenance_mode')).toEqual({ value: '0' });

    f1.cleanup(); f2.cleanup(); env.cleanup();
  });

  test('ZIP64 稀疏大偏移与大文件声明可读取并恢复小条目，Worker 异常明确失败且主线程不阻塞', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'distly-zip64-'));
    const sparse = join(dir, 'sparse64.zip');
    const fd = openSync(sparse, 'w');
    const U32 = 0xffffffff;
    const bigOffset = 4 * 1024 * 1024 * 1024 + 8192;
    const payload = Buffer.from('zip64-large-offset-payload-0123456789');
    const name = 'storage-packages/s/big.bin';
    const nameBuf = Buffer.from(name);
    // CRC32 of payload via writeZipStore 小文件生成器计算
    const smallZip = join(dir, 'small.zip');
    writeZipStore(smallZip, [{ name: 'x', data: payload }]);
    const smallEntry = listZipStore(smallZip)[0];

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt32LE(smallEntry.crc32, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(payload.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    writeSync(fd, lfh, 0, 30, bigOffset);
    writeSync(fd, nameBuf, 0, nameBuf.length, bigOffset + 30);
    writeSync(fd, payload, 0, payload.length, bigOffset + 30 + nameBuf.length);

    const secondOffset = bigOffset + 1024 * 1024;
    const lfh2 = Buffer.alloc(30);
    lfh2.writeUInt32LE(0x04034b50, 0);
    lfh2.writeUInt32LE(0, 14);
    writeSync(fd, lfh2, 0, 30, secondOffset);

    // 中央目录：条目1 本地偏移 > 4GiB（ZIP64 extra）；条目2 大小 > 5GiB（仅列目录验证）
    const cdParts: Buffer[] = [];
    const makeCdir = (size: number, off: number) => {
      const sizeZip = size > U32;
      const offZip = off > U32;
      const payloadExtra: Buffer[] = [];
      if (sizeZip) { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt(size), 0); b.writeBigUInt64LE(BigInt(size), 8); payloadExtra.push(b); }
      if (offZip) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(off), 0); payloadExtra.push(b); }
      const zp = Buffer.concat(payloadExtra);
      const extra = Buffer.alloc(zp.length + (zp.length ? 4 : 0));
      if (zp.length) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(zp.length, 2); zp.copy(extra, 4); }
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(45, 4); ch.writeUInt16LE(45, 6);
      ch.writeUInt32LE(sizeZip ? U32 : (offZip ? smallEntry.crc32 : 0), 16);
      ch.writeUInt32LE(sizeZip ? U32 : size, 20);
      ch.writeUInt32LE(sizeZip ? U32 : size, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt16LE(extra.length, 30);
      ch.writeUInt32LE(offZip ? U32 : off, 42);
      return Buffer.concat([ch, nameBuf, extra]);
    };
    cdParts.push(makeCdir(payload.length, bigOffset), makeCdir(5 * 1024 * 1024 * 1024, secondOffset));
    const cd = Buffer.concat(cdParts);
    const cdOffset = secondOffset + 1024;
    writeSync(fd, cd, 0, cd.length, cdOffset);
    const eocd64Off = cdOffset + cd.length;
    const e64 = Buffer.alloc(56);
    e64.writeUInt32LE(0x06064b50, 0); e64.writeBigUInt64LE(44n, 4);
    e64.writeBigUInt64LE(2n, 24); e64.writeBigUInt64LE(2n, 32);
    e64.writeBigUInt64LE(BigInt(cd.length), 40); e64.writeBigUInt64LE(BigInt(cdOffset), 48);
    writeSync(fd, e64, 0, 56, eocd64Off);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(eocd64Off), 8); loc.writeUInt32LE(1, 16);
    writeSync(fd, loc, 0, 20, eocd64Off + 56);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8); eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(U32, 12); eocd.writeUInt32LE(U32, 16);
    writeSync(fd, eocd, 0, 22, eocd64Off + 76);
    ftruncateSync(fd, eocd64Off + 98);
    closeSync(fd);

    expect(statSync(sparse).size).toBeGreaterThan(4 * 1024 * 1024 * 1024);
    const listed = listZipStore(sparse);
    expect(listed[0].localHeaderOffset).toBe(bigOffset);
    expect(listed[1].size).toBe(5 * 1024 * 1024 * 1024);
    const { extractZipEntry } = await import('../src/zip-store');
    extractZipEntry(sparse, listed[0], join(dir, 'extracted.bin'));
    expect(readFileSync(join(dir, 'extracted.bin'))).toEqual(payload);

    // Worker 启动失败反馈明确
    setZipWorkerPathForTests(join(dir, 'missing-worker.js'));
    await expect(createLocalBackupFromDir(dir)).rejects.toThrow('ZIP Worker 文件不存在');
    setZipWorkerPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('Worker 打包期间主线程定时器持续响应', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'distly-zip-perf-'));
    const big = join(dir, 'big.bin');
    writeFileSync(big, Buffer.alloc(24 * 1024 * 1024, 0x5a));
    const { writeZipStoreInWorker } = await import('../src/zip-jobs');
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 2);
    await writeZipStoreInWorker(join(dir, 'big.zip'), [{ name: 'big.bin', filePath: big }]);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
    rmSync(dir, { recursive: true, force: true });
  });
});

async function createLocalBackupFromDir(dir: string) {
  const env = createTestEnv({ dataDir: join(dir, 'env-data') });
  try {
    return await createLocalBackup(env.db, env.dir, 'full');
  } finally {
    env.cleanup();
  }
}
