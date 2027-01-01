import { describe, expect, test } from 'bun:test';
import { authHeader, createTestEnv, makeIpa, uploadIpa } from './helpers';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

describe('精简应用库契约', () => {
  test('标签与收藏接口移除、历史数据保留且独立置顶可用', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.simplify.one', version: '1.0', build: '1', marker: 's1' });
    const up = await uploadIpa(env.app, ipa.path, ADMIN);
    ipa.cleanup();
    const id = up.body.app.id as string;

    env.db.query('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)').run('legacy-tag', '历史标签', '#ff0000');
    env.db.query('INSERT INTO app_tags (app_id, tag_id) VALUES (?, ?)').run(id, 'legacy-tag');
    env.db.query('UPDATE apps SET is_favorite = 1 WHERE id = ?').run(id);

    for (const [method, path] of [
      ['GET', '/api/tags'],
      ['POST', '/api/tags'],
      ['PATCH', '/api/tags/legacy-tag'],
      ['DELETE', '/api/tags/legacy-tag'],
      ['POST', '/api/apps/batch/tags'],
    ] as const) {
      const res = await env.app.request(path, { method, headers: jsonAuth, body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify({ name: 'x', appIds: [id] }) });
      expect(res.status).toBe(404);
    }

    const patch = await env.app.request(`/api/apps/${id}`, {
      method: 'PATCH',
      headers: jsonAuth,
      body: JSON.stringify({ isFavorite: false, tags: ['新标签'], isPinned: true }),
    });
    expect(patch.status).toBe(200);
    const detail = await patch.json();
    expect(detail.app.isPinned).toBe(true);
    expect(detail.app.isFavorite).toBeUndefined();
    expect(detail.app.tags).toBeUndefined();
    expect(detail.tags).toBeUndefined();

    expect((env.db.query('SELECT is_favorite FROM apps WHERE id = ?').get(id) as any).is_favorite).toBe(1);
    expect((env.db.query('SELECT COUNT(*) AS n FROM app_tags WHERE app_id = ?').get(id) as any).n).toBe(1);
    expect((env.db.query('SELECT name FROM tags WHERE id = ?').get('legacy-tag') as any).name).toBe('历史标签');

    const favQuery = await (await env.app.request('/api/apps?favorite=true')).json();
    expect(favQuery.apps.length).toBe(1);
    expect(favQuery.apps[0].isFavorite).toBeUndefined();

    env.cleanup();
  });

  test('REST changelog/storageId 契约保留，Web 分片上传忽略高级覆盖参数', async () => {
    const env = createTestEnv();
    const defaultStorageId = (env.db.query('SELECT id FROM storages WHERE is_default = 1').get() as any)?.id;
    const stRes = await env.app.request('/api/storages', {
      method: 'POST',
      headers: jsonAuth,
      body: JSON.stringify({ name: '次级存储', driver: 'local', config: { path: `${env.dir}/secondary` } }),
    });
    if (!stRes.ok) {
      env.cleanup();
      throw new Error(`创建测试存储失败: ${stRes.status} ${await stRes.text()}`);
    }
    const secondaryId = (await stRes.json()).id as string;

    const ipa1 = makeIpa({ bundleId: 'com.simplify.rest', version: '1.0', build: '1', marker: 'r1' });
    const form = new FormData();
    form.append('file', new File([Bun.file(ipa1.path)], 'rest.ipa'));
    form.append('changelog', 'CI 更新日志');
    form.append('tags', '不应写入');
    const rest = await (await env.app.request('/api/upload', { method: 'POST', headers: authHeader(ADMIN), body: form })).json();
    ipa1.cleanup();
    expect(rest.status).toBe('published');
    expect(rest.build.changelog).toBe('CI 更新日志');
    expect(rest.app.tags).toBeUndefined();
    expect((env.db.query('SELECT COUNT(*) AS n FROM app_tags').get() as any).n).toBe(0);

    const ipa2 = makeIpa({ bundleId: 'com.simplify.chunk', version: '1.0', build: '2', marker: 'c2' });
    const bytes = new Uint8Array(await Bun.file(ipa2.path).arrayBuffer());
    ipa2.cleanup();
    const sess = await (await env.app.request('/api/uploads/chunked', {
      method: 'POST', headers: jsonAuth, body: JSON.stringify({ filename: 'chunk.ipa', totalSize: bytes.byteLength }),
    })).json();
    const put = await env.app.request(`/api/uploads/chunked/${sess.taskId}/parts/0`, {
      method: 'PUT', headers: authHeader(ADMIN), body: bytes,
    });
    expect(put.status).toBe(200);
    const done = await (await env.app.request(`/api/uploads/chunked/${sess.taskId}/complete`, {
      method: 'POST',
      headers: jsonAuth,
      body: JSON.stringify({ changelog: '分片日志', storageId: secondaryId, autoIncrement: false, tags: ['分片标签'] }),
    })).json();
    expect(done.status).toBe('published');
    expect(done.build.changelog).toBe('分片日志');
    expect(done.app.tags).toBeUndefined();
    const stored = env.db.query('SELECT storage_id FROM builds WHERE id = ?').get(done.build.id) as any;
    expect(stored.storage_id).toBe(defaultStorageId);
    expect((env.db.query('SELECT COUNT(*) AS n FROM app_tags').get() as any).n).toBe(0);

    env.cleanup();
  });
});
