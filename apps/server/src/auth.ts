import { createHash, randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { getKv, setKv } from './db';
import type { AppConfig } from './config';

export type Principal =
  | { type: 'guest' }
  | { type: 'admin'; via: string }
  | {
      type: 'uploader';
      via: string;
      tokenId: string;
      tokenName: string;
      appIds: string[] | null;
    };

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function initAdminToken(db: Database, config: AppConfig): { generatedToken?: string } {
  if (config.adminTokenEnv) {
    setKv(db, 'admin_token_hash', sha256Hex(config.adminTokenEnv));
    return {};
  }
  if (!getKv(db, 'admin_token_hash')) {
    const token = `dst_admin_${randomBytes(24).toString('hex')}`;
    setKv(db, 'admin_token_hash', sha256Hex(token));
    setKv(db, 'admin_token_generated', '1');
    return { generatedToken: token };
  }
  return {};
}

function isTokenRowActive(row: {
  disabled: number;
  revoked_at: string | null;
  expires_at: string | null;
}): boolean {
  if (row.disabled || row.revoked_at) return false;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return false;
  return true;
}

function principalFromUploadTokenRow(db: Database, row: Record<string, unknown>, via: string): Principal | null {
  if (!isTokenRowActive(row as never)) return null;
  db.query('UPDATE upload_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), String(row.id));
  return {
    type: 'uploader',
    via,
    tokenId: String(row.id),
    tokenName: String(row.name),
    appIds: row.app_ids_json ? (JSON.parse(String(row.app_ids_json)) as string[]) : null,
  };
}

function principalFromSession(db: Database, token: string): Principal | null {
  const hash = sha256Hex(token);
  const s = db.query('SELECT * FROM sessions WHERE token_hash = ?').get(hash) as
    | { role: string; principal_id: string | null; expires_at: string }
    | null;
  if (!s) return null;
  if (new Date(s.expires_at).getTime() <= Date.now()) {
    db.query('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  if (s.role === 'admin') return { type: 'admin', via: 'session' };
  if (s.role === 'uploader' && s.principal_id) {
    const row = db.query('SELECT * FROM upload_tokens WHERE id = ?').get(s.principal_id) as Record<string, unknown> | null;
    return row ? principalFromUploadTokenRow(db, row, 'session') : null;
  }
  return null;
}

export function getPrincipal(db: Database, authorization: string | undefined, cookieHeader: string | undefined): Principal {
  let bearer: string | undefined;
  if (authorization?.startsWith('Bearer ')) bearer = authorization.slice(7).trim();
  const cookieMatch = cookieHeader?.match(/(?:^|;\s*)distly_session=([^;]+)/);
  const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : undefined;
  const credential = bearer || cookieToken;
  if (!credential) return { type: 'guest' };

  if (bearer && bearer.startsWith('dst_sess_')) return principalFromSession(db, bearer) || { type: 'guest' };
  if (cookieToken && !bearer) return principalFromSession(db, cookieToken) || { type: 'guest' };

  const hash = sha256Hex(credential);
  if (hash === getKv(db, 'admin_token_hash')) return { type: 'admin', via: 'bearer' };
  const row = db.query('SELECT * FROM upload_tokens WHERE token_hash = ?').get(hash) as Record<string, unknown> | null;
  if (row) return principalFromUploadTokenRow(db, row, 'token') || { type: 'guest' };
  return { type: 'guest' };
}

export function login(db: Database, token: string): { sessionToken: string; principal: Principal; maxAge: number } {
  const maxAge = 7 * 24 * 3600;
  let principal: Principal | null = null;
  if (sha256Hex(token) === getKv(db, 'admin_token_hash')) {
    principal = { type: 'admin', via: 'session' };
  } else {
    const row = db.query('SELECT * FROM upload_tokens WHERE token_hash = ?').get(sha256Hex(token)) as Record<string, unknown> | null;
    if (row) principal = principalFromUploadTokenRow(db, row, 'session');
  }
  if (!principal) throw new HttpError(401, 'unauthorized', 'Token 无效或已失效');
  const sessionToken = `dst_sess_${randomBytes(32).toString('base64url')}`;
  db.query('INSERT INTO sessions (token_hash, role, principal_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    sha256Hex(sessionToken),
    principal.type,
    principal.type === 'uploader' ? principal.tokenId : null,
    new Date().toISOString(),
    new Date(Date.now() + maxAge * 1000).toISOString(),
  );
  return { sessionToken, principal, maxAge };
}

export function logout(db: Database, authorization: string | undefined, cookieHeader: string | undefined): void {
  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined;
  const cookieMatch = cookieHeader?.match(/(?:^|;\s*)distly_session=([^;]+)/);
  const t = bearer?.startsWith('dst_sess_') ? bearer : cookieMatch ? decodeURIComponent(cookieMatch[1]) : undefined;
  if (t) db.query('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(t));
}

export function requireLogin(p: Principal): void {
  if (p.type === 'guest') throw new HttpError(401, 'unauthorized', '请先提供上传或管理 Token');
}

export function requireAdmin(p: Principal): void {
  if (p.type !== 'admin') throw new HttpError(403, 'forbidden', '仅管理员可执行此操作');
}

export function assertAppScope(p: Principal, appId: string): void {
  if (p.type === 'admin') return;
  if (p.type === 'guest') throw new HttpError(401, 'unauthorized', '请先提供上传或管理 Token');
  if (p.appIds !== null && !p.appIds.includes(appId)) {
    throw new HttpError(403, 'app_scope_denied', '当前 Token 无权操作该应用');
  }
}

export function assertNewAppAllowed(p: Principal): void {
  if (p.type === 'guest') throw new HttpError(401, 'unauthorized', '请先提供上传或管理 Token');
  if (p.type === 'uploader' && p.appIds !== null) {
    throw new HttpError(403, 'app_scope_denied', '限定应用的 Token 不能自动创建授权范围外的应用');
  }
}

export function logOperation(db: Database, action: string, detail: Record<string, unknown>): void {
  db.query('INSERT INTO operation_logs (id, action, detail_json, created_at) VALUES (?, ?, ?, ?)').run(
    crypto.randomUUID(),
    action,
    JSON.stringify(detail),
    new Date().toISOString(),
  );
}
