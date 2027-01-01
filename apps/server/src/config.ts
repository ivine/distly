import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface AppConfig {
  dataDir: string;
  port: number;
  adminTokenEnv?: string;
  baseUrl: string;
  secretKeyEnv?: string;
  webDistDir?: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const dataDir = resolve(env.DISTLY_DATA_DIR || './.data');
  return {
    dataDir,
    port: Number(env.DISTLY_PORT || 3180),
    adminTokenEnv: env.DISTLY_ADMIN_TOKEN || undefined,
    baseUrl: (env.DISTLY_BASE_URL || '').replace(/\/$/, ''),
    secretKeyEnv: env.DISTLY_SECRET_KEY || undefined,
    webDistDir: env.DISTLY_WEB_DIST,
  };
}

export function ensureDataDirs(dataDir: string): void {
  for (const sub of ['', 'packages', 'icons', 'uploads', 'temp', 'backups', 'logs', 'local-packages']) {
    mkdirSync(join(dataDir, sub), { recursive: true });
  }
}
