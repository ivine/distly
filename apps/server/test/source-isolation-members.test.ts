import { describe, expect, test } from 'bun:test';
import { createTestEnv, makeIpa, uploadIpa, authHeader } from './helpers';

const ADMIN = 'admin-test-token-123456';
const jsonAuth = { ...authHeader(ADMIN), 'Content-Type': 'application/json' };

async function createSource(app: { request: (p: string, i?: RequestInit) => Response | Promise<Response> }, name: string, slug: string) {
  const res = await app.request('/api/sources', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name, slug }) });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; slug: string };
}

function altBundles(json: any): string[] {
  return (json.apps as any[]).map((a) => a.bundleIdentifier).sort();
}

function distlyIds(json: any): string[] {
  return (json.apps as any[]).map((a) => a.id).sort();
}

describe('软件源隔离启停、源内应用管理与权限回归', () => {
  test('全局源+两个自定义源共享应用：分别停用/恢复只影响对应源的所有订阅别名，重新启用后恢复', async () => {
    const env = createTestEnv();
    const ipa = makeIpa({ bundleId: 'com.shared.app', version: '1.0', build: '10', name: '共享应用', marker: 'shared' });
    try {
      const up = await uploadIpa(env.app, ipa.path, ADMIN);
      expect(up.status).toBe(200);
      const appId = up.body.app.id as string;

      const s1 = await createSource(env.app, '自定义源一', 'custom-one');
      const s2 = await createSource(env.app, '自定义源二', 'custom-two');
      for (const sid of [s1.id, s2.id]) {
        const res = await env.app.request(`/api/sources/${sid}/members`, {
          method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId, mode: 'latest' }),
        });
        expect(res.status).toBe(200);
      }

      const aliasesOf = (slug: string, id: string, global?: boolean) => ({
        alt: global
          ? [`/source.json`, `/sources/${slug}.json`, `/sources/${id}.json`]
          : [`/sources/${slug}.json`, `/sources/${id}.json`],
        distly: global
          ? [`/distly.json`, `/sources/${slug}/distly.json`, `/sources/${id}/distly.json`]
          : [`/sources/${slug}/distly.json`, `/sources/${id}/distly.json`],
      });
      const targets = [
        { name: '全局兼容源', id: 'source-global', slug: 'global', global: true },
        { name: '自定义源一', id: s1.id, slug: s1.slug, global: false },
        { name: '自定义源二', id: s2.id, slug: s2.slug, global: false },
      ];

      const expectAllUp = async (skipName?: string) => {
        for (const t of targets) {
          const a = aliasesOf(t.slug, t.id, t.global);
          for (const url of a.alt) {
            const res = await env.app.request(url);
            if (t.name === skipName) expect(res.status).toBe(404);
            else {
              expect(res.status).toBe(200);
              expect(altBundles(await res.json())).toContain('com.shared.app');
            }
          }
          for (const url of a.distly) {
            const res = await env.app.request(url);
            if (t.name === skipName) expect(res.status).toBe(404);
            else {
              expect(res.status).toBe(200);
              expect(distlyIds(await res.json())).toContain(appId);
            }
          }
        }
      };
      await expectAllUp();

      for (const t of targets) {
        const off = await env.app.request(`/api/sources/${t.id}`, {
          method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ enabled: false }),
        });
        expect(off.status).toBe(200);
        expect((await off.json()).enabled).toBe(false);

        await expectAllUp(t.name);

        // 停用错误信息包含具体源名与已停用状态，且禁止缓存旧状态
        const disabledRes = await env.app.request(aliasesOf(t.slug, t.id, t.global).alt[0]);
        expect(disabledRes.status).toBe(404);
        expect(disabledRes.headers.get('cache-control')).toBe('no-cache');
        const body = await disabledRes.json();
        expect(body.error).toContain(t.name);
        expect(body.error).toContain('已停用');
        for (const u of [...aliasesOf(t.slug, t.id, t.global).alt, ...aliasesOf(t.slug, t.id, t.global).distly]) {
          expect((await env.app.request(u)).headers.get('cache-control')).toBe('no-cache');
        }

        // 列表与详情仅该源显示停用，其他源保持启用
        const list = await (await env.app.request('/api/sources')).json();
        for (const row of list) {
          expect(row.enabled).toBe(row.id === t.id ? false : true);
        }
        const detailOff = await (await env.app.request(`/api/sources/${t.slug}`)).json();
        expect(detailOff.name).toBe(t.name);
        expect(detailOff.enabled).toBe(false);
        expect(detailOff.members.some((m: any) => m.app_id === appId)).toBe(true);

        // 管理端重新启用
        const on = await env.app.request(`/api/sources/${t.slug}`, {
          method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ enabled: true }),
        });
        expect(on.status).toBe(200);
        expect((await on.json()).enabled).toBe(true);
        await expectAllUp();
      }
    } finally {
      ipa.cleanup();
      env.cleanup();
    }
  });

  test('源内应用增删改查、跟随/固定切换、固定引用保护及游客/上传者只读权限', async () => {
    const env = createTestEnv();
    const ipaA1 = makeIpa({ bundleId: 'com.alpha.app', version: '1.0', build: '101', name: 'Alpha应用', marker: 'a1' });
    const ipaA2 = makeIpa({ bundleId: 'com.alpha.app', version: '1.1', build: '102', name: 'Alpha应用', marker: 'a2' });
    const ipaB = makeIpa({ bundleId: 'com.beta.app', version: '3.0', build: '300', name: 'Beta应用', marker: 'b1' });
    try {
      const rA1 = await uploadIpa(env.app, ipaA1.path, ADMIN);
      const rA2 = await uploadIpa(env.app, ipaA2.path, ADMIN);
      const rB = await uploadIpa(env.app, ipaB.path, ADMIN);
      const appA = rA1.body.app.id as string;
      const appB = rB.body.app.id as string;
      const buildA101 = rA1.body.build.id as string;
      const buildA102 = rA2.body.build.id as string;
      const buildB = rB.body.build.id as string;

      const src = await createSource(env.app, 'CRUD测试源', 'crud-src');

      // 权限：游客可读列表/详情，所有写接口 403；上传者同样不能管理源与源内应用
      expect((await env.app.request('/api/sources')).status).toBe(200);
      expect((await env.app.request(`/api/sources/${src.id}`)).status).toBe(200);
      const guestWrites: [string, string, unknown][] = [
        ['POST', `/api/sources/${src.id}/members`, { appId: appA, mode: 'latest' }],
        ['PUT', `/api/sources/${src.id}/members`, [{ appId: appA, mode: 'latest' }]],
        ['PATCH', `/api/sources/${src.id}/members/${appA}`, { mode: 'latest' }],
        ['DELETE', `/api/sources/${src.id}/members/${appA}`, undefined],
        ['PATCH', `/api/sources/${src.id}`, { enabled: false }],
      ];
      for (const [method, url, body] of guestWrites) {
        expect((await env.app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).status).toBe(403);
      }
      const tokRes = await env.app.request('/api/tokens', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ name: 'up-only' }) });
      const upToken = (await tokRes.json()).token as string;
      for (const [method, url, body] of guestWrites) {
        expect((await env.app.request(url, { method, headers: { ...authHeader(upToken), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).status).toBe(403);
      }

      // 增：POST 添加 A（固定旧构建 101）与 B（跟随最新），非法应用返回 400 而非 500
      expect((await env.app.request(`/api/sources/${src.id}/members`, { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId: appA, mode: 'pinned', pinnedBuildId: buildA101 }) })).status).toBe(200);
      expect((await env.app.request(`/api/sources/${src.id}/members`, { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId: appB, mode: 'latest' }) })).status).toBe(200);
      expect((await env.app.request(`/api/sources/${src.id}/members`, { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId: 'missing-app', mode: 'latest' }) })).status).toBe(400);
      expect((await env.app.request(`/api/sources/${src.id}/members`, { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId: appA, mode: 'pinned', pinnedBuildId: buildB }) })).status).toBe(400);

      // 查：详情含名称、标识、模式、选中构建，支持按名称/标识匹配的数据
      let detail = await (await env.app.request(`/api/sources/${src.id}`)).json();
      expect(detail.members.map((m: any) => m.app_id)).toEqual([appA, appB]);
      const rowA = detail.members.find((m: any) => m.app_id === appA);
      expect(rowA.mode).toBe('pinned');
      expect(rowA.selected_build).toBe('101');
      expect(rowA.bundle_id).toBe('com.alpha.app');
      expect(detail.members.filter((m: any) => m.name.toLowerCase().includes('beta') || m.bundle_id.includes('beta'))).toHaveLength(1);

      // AltStore 与 Distly JSON 反映固定/跟随
      let alt = await (await env.app.request('/sources/crud-src.json')).json();
      let distly = await (await env.app.request('/sources/crud-src/distly.json')).json();
      expect(alt.apps.find((a: any) => a.bundleIdentifier === 'com.alpha.app').versions[0].version).toBe('1.0');
      expect(distly.apps.find((a: any) => a.id === appA).latest.version).toBe('1.0');
      expect(distly.apps.find((a: any) => a.id === appB).latest.version).toBe('3.0');

      // 固定引用保护：固定中的 101 不可删除
      const delProtected = await env.app.request(`/api/builds/${buildA101}`, { method: 'DELETE', headers: authHeader(ADMIN) });
      expect(delProtected.status).toBe(409);
      expect((await delProtected.json()).code).toBe('build_pinned');

      // 改：PATCH 将 A 从固定切回跟随最新，释放固定引用
      const patchRes = await env.app.request(`/api/sources/${src.id}/members/${appA}`, {
        method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ mode: 'latest' }),
      });
      expect(patchRes.status).toBe(200);
      detail = await (await env.app.request(`/api/sources/${src.id}`)).json();
      const rowAAfter = detail.members.find((m: any) => m.app_id === appA);
      expect(rowAAfter.mode).toBe('latest');
      expect(rowAAfter.pinned_build_id).toBeNull();
      expect(rowAAfter.selected_build).toBe('102');
      alt = await (await env.app.request('/sources/crud-src.json')).json();
      expect(alt.apps.find((a: any) => a.bundleIdentifier === 'com.alpha.app').versions[0].version).toBe('1.1');

      // 解除固定后可删除旧构建 101（安装包与记录只由显式删除移除）
      expect((await env.app.request(`/api/builds/${buildA101}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);

      // 排序保存（PUT 完整列表）调整 B 在 A 前，并同步模式
      const putRes = await env.app.request(`/api/sources/${src.id}/members`, {
        method: 'PUT', headers: jsonAuth,
        body: JSON.stringify([
          { appId: appB, mode: 'latest', sortOrder: 0 },
          { appId: appA, mode: 'latest', sortOrder: 1 },
        ]),
      });
      expect(putRes.status).toBe(200);
      detail = await (await env.app.request(`/api/sources/${src.slug}`)).json();
      expect(detail.members.map((m: any) => m.app_id)).toEqual([appB, appA]);

      // 删：DELETE 移除 B，不删除应用、构建或安装包，也不影响全局源
      expect((await env.app.request(`/api/sources/${src.id}/members/${appB}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
      detail = await (await env.app.request(`/api/sources/${src.id}`)).json();
      expect(detail.members.map((m: any) => m.app_id)).toEqual([appA]);
      expect((await env.app.request(`/api/apps/${appB}`)).status).toBe(200);
      expect((await env.app.request(`/download/${appB}/latest`)).status).toBe(200);
      expect((await env.app.request(`/api/builds/${buildB}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
      void buildA102;
    } finally {
      ipaA1.cleanup();
      ipaA2.cleanup();
      ipaB.cleanup();
      env.cleanup();
    }
  });

  test('全局源详情直接管理收录/移除/固定与排序，保留新应用默认自动收录并释放固定引用', async () => {
    const env = createTestEnv();
    const ipaX = makeIpa({ bundleId: 'com.global.x', version: '1.0', build: '1', name: '全局X', marker: 'x1' });
    const ipaX2 = makeIpa({ bundleId: 'com.global.x', version: '2.0', build: '2', name: '全局X', marker: 'x2' });
    const ipaY = makeIpa({ bundleId: 'com.global.y', version: '5.0', build: '50', name: '全局Y', marker: 'y1' });
    try {
      const rx1 = await uploadIpa(env.app, ipaX.path, ADMIN);
      const appX = rx1.body.app.id as string;
      const buildX1 = rx1.body.build.id as string;
      const rx2 = await uploadIpa(env.app, ipaX2.path, ADMIN);
      expect(rx2.body.app.id).toBe(appX);
      const ry = await uploadIpa(env.app, ipaY.path, ADMIN);
      const appY = ry.body.app.id as string;

      // 新应用默认自动收录全局源
      let detail = await (await env.app.request('/api/sources/global')).json();
      expect(detail.isGlobal).toBe(true);
      expect(detail.members.map((m: any) => m.app_id).sort()).toEqual([appX, appY].sort());

      // 从全局详情移除 Y（DELETE members），应用与包仍在
      expect((await env.app.request(`/api/sources/source-global/members/${appY}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);
      expect((await env.app.request(`/api/apps/${appY}`)).status).toBe(200);
      expect((await env.app.request(`/download/${appY}/latest`)).status).toBe(200);
      let globalDistly = await (await env.app.request('/distly.json')).json();
      expect(distlyIds(globalDistly)).toEqual([appX]);

      // POST 重新收录 Y 并直接指定固定构建，验证 POST 对全局源真实生效
      expect((await env.app.request('/api/sources/global/members', { method: 'POST', headers: jsonAuth, body: JSON.stringify({ appId: appY, mode: 'latest' }) })).status).toBe(200);
      // 将 X 固定到旧构建 buildX1 并排在 Y 前（PUT 全局）
      const put = await env.app.request('/api/sources/source-global/members', {
        method: 'PUT', headers: jsonAuth,
        body: JSON.stringify([
          { appId: appX, mode: 'pinned', pinnedBuildId: buildX1, sortOrder: 0 },
          { appId: appY, mode: 'latest', sortOrder: 1 },
        ]),
      });
      expect(put.status).toBe(200);
      detail = await (await env.app.request('/api/sources/source-global')).json();
      expect(detail.members.map((m: any) => m.app_id)).toEqual([appX, appY]);
      expect(detail.members[0].mode).toBe('pinned');
      expect(detail.members[0].selected_build).toBe('1');

      // 全局 AltStore/Distly 使用固定构建与指定顺序；其他自定义源跟随不受影响
      const globalAlt = await (await env.app.request('/source.json')).json();
      expect(globalAlt.apps.map((a: any) => a.bundleIdentifier)).toEqual(['com.global.x', 'com.global.y']);
      expect(globalAlt.apps[0].versions[0].version).toBe('1.0');
      globalDistly = await (await env.app.request('/distly.json')).json();
      expect(globalDistly.apps.map((a: any) => a.id)).toEqual([appX, appY]);
      expect(globalDistly.apps[0].latest.version).toBe('1.0');

      // 全局源内固定引用同样保护构建不被删除；PATCH 改为跟随最新后释放引用
      expect((await env.app.request(`/api/builds/${buildX1}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(409);
      expect((await env.app.request(`/api/sources/source-global/members/${appX}`, { method: 'PATCH', headers: jsonAuth, body: JSON.stringify({ mode: 'latest' }) })).status).toBe(200);
      expect((await env.app.request(`/api/builds/${buildX1}`, { method: 'DELETE', headers: authHeader(ADMIN) })).status).toBe(200);

      // 全局 PUT 移除 X（仅取消收录，不删应用），随后新上传的应用仍默认自动收录
      await env.app.request('/api/sources/source-global/members', {
        method: 'PUT', headers: jsonAuth, body: JSON.stringify([{ appId: appY, mode: 'latest', sortOrder: 0 }]),
      });
      expect(distlyIds(await (await env.app.request('/distly.json')).json())).toEqual([appY]);
      expect((await env.app.request(`/api/apps/${appX}`)).status).toBe(200);

      const ipaZ = makeIpa({ bundleId: 'com.global.z', version: '1.0', build: '9', name: '新应用Z', marker: 'z1' });
      try {
        const rz = await uploadIpa(env.app, ipaZ.path, ADMIN);
        expect(distlyIds(await (await env.app.request('/distly.json')).json())).toContain(rz.body.app.id);
      } finally {
        ipaZ.cleanup();
      }
    } finally {
      ipaX.cleanup();
      ipaX2.cleanup();
      ipaY.cleanup();
      env.cleanup();
    }
  });
});
