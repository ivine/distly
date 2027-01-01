import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/app';
import type { AppConfig } from '../src/config';

const root = mkdtempSync(join(tmpdir(), 'distly-spa-test-'));
const webDistDir = join(root, 'dist');
mkdirSync(webDistDir);
writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><html><body>spa</body></html>');

const config: AppConfig = {
  dataDir: join(root, 'data'),
  port: 0,
  adminTokenEnv: 'admin-test-token-123456',
  baseUrl: '',
  webDistDir,
};
const { app, db } = createServer({ config });

afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('生产模式 SPA 回退不吞掉未知 /api 请求', async () => {
  const tags = await app.request('/api/tags');
  expect(tags.status).toBe(404);
  expect(tags.headers.get('content-type')).toContain('application/json');

  const apiRoot = await app.request('/api');
  expect(apiRoot.status).toBe(404);
  expect(apiRoot.headers.get('content-type')).toContain('application/json');

  const spa = await app.request('/apps/xxx');
  expect(spa.status).toBe(200);
  expect(spa.headers.get('content-type')).toContain('text/html');
  expect(await spa.text()).toContain('spa');
});
