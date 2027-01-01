import { copyFileSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { decryptSecret, encryptSecret, SECRET_FIELDS } from './crypto-box';

export class StorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export interface StorageTarget {
  id: string;
  name?: string;
  driver: string;
  rootDir: string;
  config: Record<string, unknown>;
  isDefault?: boolean;
}

export function sanitizeKeyPath(key: string): string {
  return key.split('/').map((s) => s.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')).filter(Boolean).join('/');
}

export function encryptStorageConfig(db: Database, cfg: Record<string, unknown>, envKey?: string): string {
  const copy = { ...cfg };
  for (const f of SECRET_FIELDS) {
    const v = copy[f];
    if (typeof v === 'string' && v && !v.startsWith('enc:')) copy[f] = encryptSecret(db, v, envKey);
  }
  return JSON.stringify(copy);
}

export function decryptStorageConfig(db: Database, configJson: string, envKey?: string): Record<string, unknown> {
  const parsed = JSON.parse(configJson || '{}') as Record<string, unknown>;
  for (const f of SECRET_FIELDS) {
    const v = parsed[f];
    if (typeof v === 'string' && v.startsWith('enc:')) parsed[f] = decryptSecret(db, v, envKey);
  }
  return parsed;
}

function rowToTarget(db: Database, row: { id: string; name?: string; driver: string; config_json: string; is_default?: number }, dataDir: string, envKey?: string): StorageTarget {
  const cfg = decryptStorageConfig(db, row.config_json, envKey);
  return {
    id: row.id,
    name: row.name,
    driver: row.driver,
    rootDir: (cfg.path as string) || join(dataDir, 'packages'),
    config: cfg,
    isDefault: Boolean(row.is_default),
  };
}

export function getStorageTarget(db: Database, dataDir: string, storageId: string, envKey?: string): StorageTarget {
  const row = db.query('SELECT id, name, driver, config_json, is_default FROM storages WHERE id = ?').get(storageId) as
    | { id: string; name: string; driver: string; config_json: string; is_default: number }
    | null;
  if (!row) throw new StorageUnavailableError(`存储实例 ${storageId} 不存在`);
  return rowToTarget(db, row, dataDir, envKey);
}

export function resolveUploadStorage(
  db: Database,
  dataDir: string,
  appSettingsJson: string,
  requestedStorageId: string | undefined,
  isAdmin: boolean,
  envKey?: string,
): StorageTarget {
  const appSettings = JSON.parse(appSettingsJson || '{}') as { storageId?: string };
  type StRow = { id: string; name: string; driver: string; config_json: string; is_default: number } | null;
  let row: StRow = null;
  const pickId = (isAdmin && requestedStorageId) || appSettings.storageId;
  if (pickId) {
    row = db.query('SELECT id, name, driver, config_json, is_default FROM storages WHERE id = ?').get(pickId) as StRow;
  } else {
    row = db.query('SELECT id, name, driver, config_json, is_default FROM storages WHERE is_default = 1').get() as StRow;
  }
  if (!row) throw new StorageUnavailableError('未配置默认存储实例');
  return rowToTarget(db, row, dataDir, envKey);
}

export function localPackagePath(target: StorageTarget, storageKey: string): string {
  return join(target.rootDir, sanitizeKeyPath(storageKey));
}

export function writePackageToStorage(target: StorageTarget, storageKey: string, tmpPath: string): string {
  const dest = localPackagePath(target, storageKey);
  try {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(tmpPath, dest);
    if (statSync(dest).size !== statSync(tmpPath).size) throw new Error('写入后文件大小不一致');
    return dest;
  } catch (err) {
    if (existsSync(dest)) {
      try {
        unlinkSync(dest);
      } catch {}
    }
    throw new StorageUnavailableError(`安装包写入存储失败: ${(err as Error).message}`);
  }
}

function s3Client(target: StorageTarget) {
  const cfg = target.config as Record<string, string>;
  return new Bun.S3Client({
    accessKeyId: cfg.accessKeyId || cfg.accessKey || '',
    secretAccessKey: cfg.secretAccessKey || '',
    bucket: cfg.bucket || 'distly',
    endpoint: cfg.endpoint || undefined,
    region: cfg.region || 'us-east-1',
    virtualHostedStyleBucket: cfg.virtualHostedStyle === 'true',
  } as never);
}

function webdavAuth(target: StorageTarget): Record<string, string> {
  const cfg = target.config as Record<string, string>;
  const headers: Record<string, string> = {};
  if (cfg.username) headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64')}`;
  return headers;
}

function webdavUrl(target: StorageTarget, key: string): string {
  const base = String(target.config.baseUrl || '').replace(/\/$/, '');
  return `${base}/${sanitizeKeyPath(key).split('/').map(encodeURIComponent).join('/')}`;
}

export async function writePackageAsync(target: StorageTarget, storageKey: string, tmpPath: string): Promise<void> {
  if (target.driver === 'local') {
    writePackageToStorage(target, storageKey, tmpPath);
    return;
  }
  try {
    if (target.driver === 'webdav') {
      const url = webdavUrl(target, storageKey);
      const put = () => fetch(url, { method: 'PUT', headers: webdavAuth(target), body: Bun.file(tmpPath) });
      let res = await put();
      if (res.status === 409 || res.status === 404) {
        const base = String(target.config.baseUrl || '').replace(/\/$/, '');
        const parts = sanitizeKeyPath(storageKey).split('/').slice(0, -1);
        let cur = base;
        for (const p of parts) {
          cur += '/' + encodeURIComponent(p);
          await fetch(cur, { method: 'MKCOL', headers: webdavAuth(target) }).catch(() => {});
        }
        res = await put();
      }
      if (!res.ok) throw new Error(`WebDAV PUT 返回 ${res.status}`);
      return;
    }
    if (target.driver === 's3') {
      await s3Client(target).write(sanitizeKeyPath(storageKey), Bun.file(tmpPath));
      return;
    }
  } catch (err) {
    throw new StorageUnavailableError(`${target.driver} 写入失败（未切换其他存储）: ${(err as Error).message}`);
  }
  throw new StorageUnavailableError(`未知存储驱动 ${target.driver}`);
}

export async function removePackageAsync(target: StorageTarget, storageKey: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (target.driver === 'local') {
      const p = localPackagePath(target, storageKey);
      if (existsSync(p)) unlinkSync(p);
      return { ok: true };
    }
    if (target.driver === 'webdav') {
      const res = await fetch(webdavUrl(target, storageKey), { method: 'DELETE', headers: webdavAuth(target) });
      if (res.ok || res.status === 404) return { ok: true };
      return { ok: false, error: `WebDAV DELETE 返回 ${res.status}` };
    }
    if (target.driver === 's3') {
      await s3Client(target).file(sanitizeKeyPath(storageKey)).delete();
      return { ok: true };
    }
    return { ok: false, error: `未知驱动 ${target.driver}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function serveStoredPackage(target: StorageTarget, storageKey: string, filename: string, downloadMode?: string): Promise<Response> {
  const disposition = `attachment; filename="package"; filename*=UTF-8''${encodeURIComponent(filename)}`;
  if (target.driver === 'local') {
    const p = localPackagePath(target, storageKey);
    if (!existsSync(p)) throw new StorageUnavailableError('安装包文件当前不可访问');
    const file = Bun.file(p);
    return new Response(file, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.size),
        'Content-Disposition': disposition,
      },
    });
  }
  try {
    if (target.driver === 'webdav') {
      const res = await fetch(webdavUrl(target, storageKey), { headers: webdavAuth(target) });
      if (!res.ok || !res.body) throw new Error(`WebDAV GET 返回 ${res.status}`);
      return new Response(res.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(res.headers.get('content-length') ? { 'Content-Length': res.headers.get('content-length')! } : {}),
          'Content-Disposition': disposition,
        },
      });
    }
    if (target.driver === 's3') {
      const file = s3Client(target).file(sanitizeKeyPath(storageKey));
      if (downloadMode === 'signed' || target.config.downloadMode === 'signed') {
        const url = file.presign({ expiresIn: 3600, method: 'GET' });
        return new Response(null, { status: 302, headers: { Location: url } });
      }
      return new Response(file.stream(), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': disposition } });
    }
  } catch (err) {
    throw new StorageUnavailableError(`从 ${target.driver} 读取安装包失败: ${(err as Error).message}`);
  }
  throw new StorageUnavailableError(`不支持的下载驱动 ${target.driver}`);
}

export async function downloadPackageToFile(target: StorageTarget, storageKey: string, destPath: string): Promise<void> {
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    if (target.driver === 'local') {
      copyFileSync(localPackagePath(target, storageKey), destPath);
      return;
    }
    if (target.driver === 'webdav') {
      const res = await fetch(webdavUrl(target, storageKey), { headers: webdavAuth(target) });
      if (!res.ok) throw new Error(`WebDAV GET 返回 ${res.status}`);
      writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
      return;
    }
    if (target.driver === 's3') {
      const res = await fetch(s3Client(target).file(sanitizeKeyPath(storageKey)).presign({ expiresIn: 3600, method: 'GET' }));
      if (!res.ok) throw new Error(`S3 GET 返回 ${res.status}`);
      writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
      return;
    }
    throw new Error(`不支持的存储驱动 ${target.driver}`);
  } catch (err) {
    throw new StorageUnavailableError(`从 ${target.driver} 拉取文件失败: ${(err as Error).message}`);
  }
}

export async function testStorageConnection(target: StorageTarget): Promise<{ ok: boolean; message: string }> {
  try {
    if (target.driver === 'local') {
      mkdirSync(target.rootDir, { recursive: true });
      const probe = join(target.rootDir, `.probe-${Date.now()}`);
      await Bun.write(probe, 'ok');
      unlinkSync(probe);
      return { ok: true, message: '本地目录可读写' };
    }
    if (target.driver === 'webdav') {
      const res = await fetch(String(target.config.baseUrl || ''), { method: 'OPTIONS', headers: webdavAuth(target) });
      return { ok: res.ok || res.status === 200, message: `WebDAV OPTIONS 返回 ${res.status}` };
    }
    if (target.driver === 's3') {
      const probeKey = `.distly-probe-${Date.now()}`;
      const c = s3Client(target);
      await c.write(probeKey, 'ok');
      await c.file(probeKey).delete();
      return { ok: true, message: 'S3 写入与删除探测成功' };
    }
    return { ok: false, message: '未知驱动' };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}
