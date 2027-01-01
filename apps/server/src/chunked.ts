import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { HttpError, assertNewAppAllowed, assertAppScope, requireLogin, getPrincipal, type Principal } from './auth';
import { publishPackage } from './publish';
import { parsePackageFile, PackageFormatError } from '@distly/parser';
import { getSetting } from './db';
import type { AnyPackageInfo } from '@distly/parser';

interface SessionRow {
  id: string;
  token_id: string | null;
  filename: string;
  total_size: number;
  chunk_size: number;
  expected_sha256: string | null;
  status: string;
  result_json: string | null;
  created_at: string;
  expires_at: string;
}

export function partsDir(dataDir: string, sessionId: string): string {
  return join(dataDir, 'uploads', `chunk-${sessionId}`);
}

export function sweepExpiredUploads(db: Database, dataDir: string): number {
  const now = new Date().toISOString();
  let removed = 0;
  const expiredChunks = db.query('SELECT id FROM chunk_sessions WHERE expires_at < ?').all(now) as { id: string }[];
  for (const s of expiredChunks) {
    db.query('DELETE FROM chunk_sessions WHERE id = ?').run(s.id);
    rmSync(partsDir(dataDir, s.id), { recursive: true, force: true });
    removed++;
  }
  const expiredTasks = db.query('SELECT id, temp_path FROM upload_tasks WHERE expires_at < ?').all(now) as { id: string; temp_path: string }[];
  for (const t of expiredTasks) {
    db.query('DELETE FROM upload_tasks WHERE id = ?').run(t.id);
    if (existsSync(t.temp_path)) unlinkSync(t.temp_path);
    removed++;
  }
  return removed;
}

function loadSessionChecked(db: Database, dataDir: string, id: string, principal: Principal): SessionRow {
  requireLogin(principal);
  const s = db.query('SELECT * FROM chunk_sessions WHERE id = ?').get(id) as SessionRow | null;
  if (!s) throw new HttpError(404, 'invalid_input', '分片任务不存在');
  if (principal.type === 'uploader' && s.token_id !== principal.tokenId) {
    throw new HttpError(403, 'app_scope_denied', '当前 Token 无权续传该分片任务');
  }
  if (s.status !== 'completed' && new Date(s.expires_at).getTime() <= Date.now()) {
    db.query('DELETE FROM chunk_sessions WHERE id = ?').run(s.id);
    rmSync(partsDir(dataDir, s.id), { recursive: true, force: true });
    throw new HttpError(410, 'invalid_input', '分片任务已过期回收');
  }
  return s;
}

function missingParts(db: Database, s: SessionRow): number[] {
  const totalParts = Math.max(1, Math.ceil(s.total_size / s.chunk_size));
  const have = new Set((db.query('SELECT part_index FROM chunk_parts WHERE session_id = ?').all(s.id) as { part_index: number }[]).map((r) => r.part_index));
  const out: number[] = [];
  for (let i = 0; i < totalParts; i++) if (!have.has(i)) out.push(i);
  return out;
}

export function registerChunkedRoutes(app: any, db: Database, dataDir: string, publishFaults?: unknown) {
  currentDb = db;
  const wrap = (fn: (c: any) => any) => async (c: any) => {
    try {
      const r = await fn(c);
      return r;
    } catch (err) {
      if (err instanceof HttpError) {
        return c.json({ status: 'failed', code: err.code, message: err.message }, err.status as never);
      }
      return c.json({ status: 'failed', code: 'invalid_input', message: (err as Error).message }, 500);
    }
  };

  app.post('/api/uploads/chunked', wrap(async (c: any) => {
    const p = getPrincipalSafe(c);
    requireLogin(p);
    const body = await c.req.json();
    const filename = String(body.filename || '').trim();
    const totalSize = Number(body.totalSize);
    if (!filename || !Number.isFinite(totalSize) || totalSize <= 0) throw new HttpError(400, 'invalid_input', 'filename 与正整数 totalSize 必填');
    const maxSize = Number(getSetting(db, 'maxFileSize') || 10 * 1024 * 1024 * 1024);
    if (totalSize > maxSize) throw new HttpError(413, 'file_too_large', '文件超过大小限制');
    const chunkSize = Math.min(Math.max(Number(body.chunkSize || getSetting(db, 'chunkSize') || 10 * 1024 * 1024), 64 * 1024), 64 * 1024 * 1024);
    const id = crypto.randomUUID();
    const now = Date.now();
    const hours = Number(getSetting(db, 'uploadRetentionHours') || 24);
    mkdirSync(partsDir(dataDir, id), { recursive: true });
    db.query(
      'INSERT INTO chunk_sessions (id, token_id, filename, total_size, chunk_size, expected_sha256, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, p.type === 'uploader' ? p.tokenId : null, filename, Math.floor(totalSize), chunkSize, body.sha256 ? String(body.sha256) : null, new Date(now).toISOString(), new Date(now + hours * 3600 * 1000).toISOString());
    return c.json({ taskId: id, chunkSize, expiresAt: new Date(now + hours * 3600 * 1000).toISOString() }, 201);
  }));

  app.get('/api/uploads/chunked/:id', wrap(async (c: any) => {
    const s = loadSessionChecked(db, dataDir, c.req.param('id'), getPrincipalSafe(c));
    const missing = missingParts(db, s);
    return c.json({ id: s.id, status: s.status, totalSize: s.total_size, chunkSize: s.chunk_size, filename: s.filename, missing, expiresAt: s.expires_at, result: s.result_json ? JSON.parse(s.result_json) : undefined });
  }));

  app.put('/api/uploads/chunked/:id/parts/:index', wrap(async (c: any) => {
    const s = loadSessionChecked(db, dataDir, c.req.param('id'), getPrincipalSafe(c));
    if (s.status !== 'uploading') return c.json({ ok: true, status: s.status });
    const idx = Number(c.req.param('index'));
    const totalParts = Math.max(1, Math.ceil(s.total_size / s.chunk_size));
    if (!Number.isInteger(idx) || idx < 0 || idx >= totalParts) throw new HttpError(400, 'invalid_input', '分片序号越界');
    const buf = Buffer.from(await c.req.arrayBuffer());
    const expectedLen = idx === totalParts - 1 ? s.total_size - idx * s.chunk_size : s.chunk_size;
    if (buf.length !== expectedLen) throw new HttpError(400, 'invalid_input', `分片大小应为 ${expectedLen}，实际 ${buf.length}`);
    // 原子写入：先写临时再重命名，中断的写入不计入已收分片
    const dir = partsDir(dataDir, s.id);
    mkdirSync(dir, { recursive: true });
    const finalPath = join(dir, `${idx}.part`);
    const tmpPath = join(dir, `${idx}.${process.pid}.tmp`);
    writeFileSync(tmpPath, buf);
    writeFileSync(join(dir, `${idx}.sha`), createHash('sha256').update(buf).digest('hex'));
    renameAtomic(tmpPath, finalPath);
    db.query('INSERT INTO chunk_parts (session_id, part_index, size) VALUES (?, ?, ?) ON CONFLICT(session_id, part_index) DO UPDATE SET size = excluded.size').run(s.id, idx, buf.length);
    return c.json({ ok: true, partIndex: idx, missing: missingParts(db, s) });
  }));

  app.delete('/api/uploads/chunked/:id', wrap(async (c: any) => {
    const s = loadSessionChecked(db, dataDir, c.req.param('id'), getPrincipalSafe(c));
    db.query('DELETE FROM chunk_sessions WHERE id = ?').run(s.id);
    rmSync(partsDir(dataDir, s.id), { recursive: true, force: true });
    return c.json({ ok: true });
  }));

  app.post('/api/uploads/chunked/:id/complete', wrap(async (c: any) => {
    const p = getPrincipalSafe(c);
    const s = loadSessionChecked(db, dataDir, c.req.param('id'), p);
    if (s.result_json) return c.json(JSON.parse(s.result_json)); // 幂等：断网重试完成不重复发布
    const missing = missingParts(db, s);
    if (missing.length) return c.json({ status: 'incomplete', missing, message: `缺少 ${missing.length} 个分片` }, 409);

    const assembled = join(dataDir, 'temp', `${s.id}-assembled`);
    const out = createWriteStream(assembled);
    let total = 0;
    const hash = createHash('sha256');
    const totalParts = Math.max(1, Math.ceil(s.total_size / s.chunk_size));
    for (let i = 0; i < totalParts; i++) {
      const partPath = join(partsDir(dataDir, s.id), `${i}.part`);
      if (!existsSync(partPath)) throw new HttpError(409, 'invalid_input', `分片文件 ${i} 丢失，请重传`);
      const buf = readFileSync(partPath);
      hash.update(buf);
      total += buf.length;
      const ok = out.write(buf);
      if (!ok) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
    }
    await new Promise<void>((resolve) => out.end(() => resolve()));
    const digest = hash.digest('hex');
    if (total !== s.total_size || (s.expected_sha256 && s.expected_sha256 !== digest)) {
      throw new HttpError(400, 'invalid_input', '合并后文件大小或 SHA-256 校验失败，请检查分片');
    }

    let parsed: AnyPackageInfo;
    try {
      parsed = parsePackageFile(assembled, s.filename);
    } catch (err) {
      unlinkSync(assembled);
      if (err instanceof PackageFormatError) throw new HttpError(400, 'corrupted_package', err.message);
      throw err;
    }
    const body = await c.req.json().catch(() => ({}));
    const platform = body.platform || parsed.platform;
    const bundleId = (body.bundleId || parsed.bundleId || '').trim();
    const targetApp = bundleId ? (db.query('SELECT id FROM apps WHERE platform = ? AND bundle_id = ?').get(platform, bundleId) as { id: string } | null) : null;
    if (targetApp) assertAppScope(p, targetApp.id);
    else assertNewAppAllowed(p);

    const result = await publishPackage(
      db,
      dataDir,
      {
        tmpPath: assembled,
        originalFilename: s.filename,
        fileSize: total,
        sha256: digest,
        parsed,
        fields: {
          platform: body.platform,
          bundleId: body.bundleId,
          name: body.name,
          version: body.version,
          buildNumber: body.buildNumber,
          changelog: body.changelog,
        },
        principal: p,
        source: 'web',
      },
      publishFaults as never,
    );
    if (result.status === 'published' || result.status === 'pending' || result.status === 'duplicate' || result.status === 'needs_completion') {
      db.query("UPDATE chunk_sessions SET status = 'completed', result_json = ? WHERE id = ?").run(JSON.stringify(result), s.id);
      if (result.status !== 'needs_completion') rmSync(partsDir(dataDir, s.id), { recursive: true, force: true });
      return c.json(result);
    }
    return c.json(result, 200);
  }));
}

function renameAtomic(from: string, to: string) { renameSync(from, to); }
let currentDb: Database;
function getPrincipalSafe(c: any): Principal {
  return getPrincipal(currentDb, c.req.header('authorization'), c.req.header('cookie'));
}
