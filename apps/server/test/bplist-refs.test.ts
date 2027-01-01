import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBinaryPlist } from '@distly/parser/src/bplist';
import { createTestEnv, uploadIpa } from './helpers';
import { makeStoredZip } from './synth';

type Node = { kind: 'str'; value: string } | { kind: 'arr'; items: Node[] } | { kind: 'dict'; entries: [string, Node][] };

function buildPlist(root: Node, offsetIntSize: number, objectRefSize: number): Buffer {
  type Entry = { kind: 'str'; value: string } | { kind: 'arr'; refs: number[] } | { kind: 'dict'; keys: number[]; vals: number[] };
  const objects: Entry[] = [];
  const expand = (n: Node): number => {
    if (n.kind === 'str') {
      objects.push({ kind: 'str', value: n.value });
      return objects.length - 1;
    }
    if (n.kind === 'arr') {
      const refs = n.items.map(expand);
      objects.push({ kind: 'arr', refs });
      return objects.length - 1;
    }
    const keys = n.entries.map(([k]) => expand({ kind: 'str', value: k }));
    const vals = n.entries.map(([, v]) => expand(v));
    objects.push({ kind: 'dict', keys, vals });
    return objects.length - 1;
  };
  const top = expand(root);
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let pos = 8;
  const writeRefs = (refs: number[]) => {
    const b = Buffer.alloc(refs.length * objectRefSize);
    refs.forEach((r, i) => {
      if (objectRefSize === 1) b.writeUInt8(r, i);
      else b.writeUInt16BE(r, i * 2);
    });
    return b;
  };
  for (const obj of objects) {
    let body: Buffer;
    if (obj.kind === 'str') {
      const b = Buffer.from(obj.value, 'ascii');
      body = b.length < 15 ? Buffer.concat([Buffer.from([0x50 | b.length]), b]) : Buffer.concat([Buffer.from([0x5f, 0x10, b.length]), b]);
    } else if (obj.kind === 'arr') {
      body = Buffer.concat([Buffer.from([0xa0 | obj.refs.length]), writeRefs(obj.refs)]);
    } else {
      body = Buffer.concat([Buffer.from([0xd0 | obj.keys.length]), writeRefs(obj.keys), writeRefs(obj.vals)]);
    }
    offsets.push(pos);
    chunks.push(body);
    pos += body.length;
  }
  const table = Buffer.alloc(objects.length * offsetIntSize);
  offsets.forEach((o, i) => {
    if (offsetIntSize === 1) table.writeUInt8(o, i);
    else table.writeUInt16BE(o, i);
  });
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetIntSize;
  trailer[7] = objectRefSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(top), 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...chunks, table, trailer]);
}

describe('binary plist objectRefSize 解析', () => {
  test('offsetIntSize=1 且 objectRefSize=2 的嵌套数组字典 IPA 可上传发布下载并出现在软件源', async () => {
    const info = buildPlist({
      kind: 'dict',
      entries: [
        ['CFBundleIdentifier', { kind: 'str', value: 'com.example.gifhelper' }],
        ['CFBundleShortVersionString', { kind: 'str', value: '2.1.0' }],
        ['CFBundleVersion', { kind: 'str', value: '42' }],
        ['CFBundleIconFiles', { kind: 'arr', items: [{ kind: 'str', value: 'AppIcon60x60' }] }],
        ['CFBundleIcons', {
          kind: 'dict',
          entries: [
            ['CFBundlePrimaryIcon', {
              kind: 'dict',
              entries: [['CFBundleIconFiles', { kind: 'arr', items: [{ kind: 'str', value: 'AppIcon60x60' }] }]],
            }],
          ],
        }],
      ],
    }, 1, 2);

    const parsed = parseBinaryPlist(info) as Record<string, any>;
    expect(parsed.CFBundleIdentifier).toBe('com.example.gifhelper');
    expect(parsed.CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconFiles).toEqual(['AppIcon60x60']);

    const ipa = makeStoredZip({
      'Payload/GIFHelper.app/Info.plist': info,
      'Payload/GIFHelper.app/AppIcon60x60.png': Buffer.from('89504e470d0a1a0a', 'hex'),
    }, true);
    const dir = mkdtempSync(join(tmpdir(), 'distly-bplist-ipa-'));
    const ipaPath = join(dir, 'GIFHelper.ipa');
    writeFileSync(ipaPath, ipa);

    const env = createTestEnv();
    try {
      const up = await uploadIpa(env.app, ipaPath, 'admin-test-token-123456');
      expect(up.status).toBe(200);
      expect(up.body.status).toBe('published');
      const apps = await (await env.app.request('/api/apps')).json();
      const app = apps.apps.find((a: any) => a.bundleId === 'com.example.gifhelper');
      expect(app).toBeDefined();

      const dl = await env.app.request(`/download/${app.id}/latest`);
      expect(dl.status).toBe(200);
      expect(Buffer.from(await dl.arrayBuffer()).equals(ipa)).toBe(true);

      const source = await (await env.app.request('/source.json')).json();
      expect(JSON.stringify(source)).toContain('com.example.gifhelper');
    } finally {
      env.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
