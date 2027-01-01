import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { getKv, setKv } from './db';

function getKey(db: Database, envKey?: string): Buffer {
  if (envKey) return createHash('sha256').update(envKey).digest();
  let k = getKv(db, 'secret_key');
  if (!k) {
    k = randomBytes(32).toString('hex');
    setKv(db, 'secret_key', k);
  }
  return Buffer.from(k, 'hex');
}

export function secretKeyFingerprint(db: Database, envKey?: string): string {
  return createHash('sha256').update(getKey(db, envKey)).digest('hex').slice(0, 24);
}

export function encryptSecret(db: Database, plain: string, envKey?: string): string {
  const key = getKey(db, envKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${Buffer.concat([iv, tag, enc]).toString('base64')}`;
}

export function decryptSecret(db: Database, value: string, envKey?: string): string {
  if (!value.startsWith('enc:')) return value;
  const key = getKey(db, envKey);
  const raw = Buffer.from(value.slice(4), 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const dec = createDecipheriv('aes-256-gcm', key, iv);
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(data), dec.final()]).toString('utf8');
}

export const SECRET_FIELDS = ['secretAccessKey', 'password', 'accessKeySecret'];
