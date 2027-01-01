import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer, type ServerOptions } from '../src/app';
import type { AppConfig } from '../src/config';

const FIXTURE_GEN = join(import.meta.dir, 'make_ipa.py');

export function makeIpa(opts: {
  bundleId?: string;
  version?: string;
  build?: string;
  name?: string;
  marker?: string;
  omit?: string;
}): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'distly-ipa-'));
  const path = join(dir, `${(opts.name || 'Test').replace(/\s+/g, '')}-${opts.version || '1.0'}-${opts.build || '1'}-${opts.marker || 'a'}.ipa`);
  const res = Bun.spawnSync([
    'python3',
    FIXTURE_GEN,
    path,
    opts.bundleId || 'com.example.app',
    opts.version || '1.0',
    opts.build || '100',
    opts.name || 'TestApp',
    opts.marker || 'a',
    opts.omit || '',
  ]);
  if (res.exitCode !== 0) throw new Error(`生成 IPA 失败: ${res.stderr.toString()}`);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function createTestEnv(opts?: { adminToken?: string; faults?: ServerOptions['faults']; dataDir?: string }) {
  const dir = opts?.dataDir || mkdtempSync(join(tmpdir(), 'distly-data-'));
  const config: AppConfig = {
    dataDir: dir,
    port: 0,
    adminTokenEnv: opts?.adminToken || 'admin-test-token-123456',
    baseUrl: '',
  };
  const { app, db, generatedAdminToken } = createServer({ config, faults: opts?.faults });
  return {
    app,
    db,
    dir,
    config,
    generatedAdminToken,
    cleanup: () => {
      try {
        db.close();
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function authHeader(token: string) {
  return { Authorization: `Bearer ${token}` };
}

export async function uploadIpa(
  app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> },
  ipaPath: string,
  token: string,
  extra?: Record<string, string>,
): Promise<{ status: number; body: Record<string, any> }> {
  const bytes = await Bun.file(ipaPath).arrayBuffer();
  const qs = new URLSearchParams({ filename: ipaPath.split('/').pop() || 'app.ipa', ...(extra || {}) });
  const res = await app.request(`/api/upload?${qs.toString()}`, {
    method: 'POST',
    headers: { ...authHeader(token), 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

export const sha256Buf = (buf: ArrayBuffer) => createHash('sha256').update(Buffer.from(buf)).digest('hex');
