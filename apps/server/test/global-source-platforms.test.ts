import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';
import { makeStoredZip, buildAxmlManifest } from './synth';

const ADMIN = 'admin-test-token-123456';
const NEW_DESC = 'Distly 全局软件源，默认收录所有平台的应用';
const OLD_DESC = 'Distly 全局软件源，默认收录 iOS 应用';

describe('全局软件源默认描述与三平台收录', () => {
  test('新实例全局源使用新默认描述', async () => {
    const env = createTestEnv();
    try {
      const detail = await (await env.app.request('/api/sources/global')).json();
      expect(detail.description).toBe(NEW_DESC);
    } finally {
      env.cleanup();
    }
  });

  test('已有数据库重开时仅更新完全匹配旧默认文案的全局源，保留自定义描述与手动排除项', () => {
    const dir = mkdtempSync(join(tmpdir(), 'distly-global-desc-'));
    try {
      let db = openDb(dir);
      db.query('UPDATE sources SET description = ? WHERE slug = ?').run(OLD_DESC, 'global');
      db.query("INSERT INTO sources (id, slug, name, description, enabled, is_global, created_at) VALUES ('s-custom', 'custom', '自定义源', ?, 1, 0, ?)").run(OLD_DESC, new Date().toISOString());
      const now = new Date().toISOString();
      db.query('INSERT INTO apps (id, platform, bundle_id, name, include_in_global_source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'excluded-app', 'ios', 'com.excluded.app', '手动排除', 0, now, now,
      );
      db.close();

      db = openDb(dir);
      const globalRow = db.query("SELECT description FROM sources WHERE slug = 'global'").get() as { description: string };
      const customRow = db.query("SELECT description FROM sources WHERE slug = 'custom'").get() as { description: string };
      const excluded = db.query("SELECT include_in_global_source FROM apps WHERE id = 'excluded-app'").get() as { include_in_global_source: number };
      expect(globalRow.description).toBe(NEW_DESC);
      expect(customRow.description).toBe(OLD_DESC);
      expect(excluded.include_in_global_source).toBe(0);

      db.query('UPDATE sources SET description = ? WHERE slug = ?').run('用户自定义全局描述', 'global');
      db.close();
      db = openDb(dir);
      expect((db.query("SELECT description FROM sources WHERE slug = 'global'").get() as { description: string }).description).toBe('用户自定义全局描述');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('默认收录 iOS/Android/macOS 三平台：/distly.json 与全局别名齐全，AltStore 仍仅输出 iOS', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.tri.ios', version: '1.0', build: '1', name: '同名应用', marker: 'ios-tri' });
    try {
      const ri = await uploadIpa(env.app, ipa.path, ADMIN);
      expect(ri.status).toBe(200);
      const manifest = buildAxmlManifest({ package: 'com.tri.android', versionName: '1.0', versionCode: 1 });
      const apk = makeStoredZip({ 'AndroidManifest.xml': manifest, 'classes.dex': Buffer.from('dex') });
      const ra = await (await env.app.request('/api/upload?filename=tri.apk', { method: 'POST', headers: { ...authHeader(ADMIN), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(apk) })).json();
      expect(ra.app.platform).toBe('android');
      const now = new Date().toISOString();
      env.db.query('INSERT INTO apps (id, platform, bundle_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('mac-tri', 'macos', 'com.tri.macos', '同名应用', now, now);

      for (const url of ['/distly.json', '/sources/global/distly.json', '/sources/source-global/distly.json']) {
        const body = await (await env.app.request(url)).json();
        expect(body.description).toBe(NEW_DESC);
        expect(new Set(body.apps.map((a: { platform: string }) => a.platform))).toEqual(new Set(['ios', 'android', 'macos']));
      }
      for (const url of ['/source.json', '/sources/global.json']) {
        const body = await (await env.app.request(url)).json();
        expect(body.apps.map((a: { bundleIdentifier: string }) => a.bundleIdentifier)).toEqual(['com.tri.ios']);
      }

      // 手动排除 Android 后不影响其他平台，且 /distly.json?platform=ios 仍按参数过滤
      expect((await env.app.request(`/api/sources/source-global/members/${ra.app.id}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
      const filtered = await (await env.app.request('/distly.json')).json();
      expect(new Set(filtered.apps.map((a: { platform: string }) => a.platform))).toEqual(new Set(['ios', 'macos']));
      const iosOnly = await (await env.app.request('/distly.json?platform=ios')).json();
      expect(iosOnly.apps.map((a: { platform: string }) => a.platform)).toEqual(['ios']);
    } finally {
      ipa.cleanup();
      env.cleanup();
    }
  });
});
