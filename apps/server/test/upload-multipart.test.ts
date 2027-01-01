import { describe, expect, test } from 'bun:test';
import { readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { createTestEnv, makeIpa, authHeader, sha256Buf } from './helpers';
import { saveUploadBody, serverMaxRequestBodySize, DEFAULT_MAX_FILE_SIZE } from '../src/upload-body';

const ADMIN = 'admin-test-token-123456';

function buildMultipart(boundary: string, parts: { name: string; filename?: string; content: Uint8Array | string }[]): Uint8Array<ArrayBuffer> {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) head += `; filename="${p.filename}"`;
    head += '\r\n\r\n';
    chunks.push(Buffer.from(head, 'utf8'), Buffer.from(typeof p.content === 'string' ? p.content : new Uint8Array(p.content)), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return new Uint8Array(Buffer.concat(chunks));
}

async function startHttp(env: ReturnType<typeof createTestEnv>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => env.app.fetch(req) });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function tempFiles(dir: string): string[] {
  const t = join(dir, 'temp');
  return readdirSync(t).filter((n) => n.endsWith('.pkg'));
}

describe('M12 /api/upload multipart 流式上传回归', () => {
  test('字段在 file 前后均生效、二进制含伪边界跨分片、下载哈希一致与去重', async () => {
    const ipa = makeIpa({ bundleId: 'com.example.mp', version: '1.0', build: '100', name: 'MPTest' });
    const env = createTestEnv();
    const http = await startHttp(env);
    try {
      const boundary = '----distlyTestBoundary7MA4YWxk';
      const fileBuf = new Uint8Array([...(await Bun.file(ipa.path).bytes()), ...Buffer.from(`\r\n--${boundary}FAKE\r\n`, 'utf8')]);
      const body = buildMultipart(boundary, [
        { name: 'version', content: '2.3' },
        { name: 'name', content: '流式测试名' },
        { name: 'file', filename: 'multipart-stream.ipa', content: fileBuf },
        { name: 'changelog', content: 'file 之后的日志' },
        { name: 'buildNumber', content: '42' },
      ]);
      // 以不规则小块流式发送（不设置 content-length，强制 chunked），边界跨 TCP/chunk 分片
      const step = 997;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < body.length; i += step) c.enqueue(body.subarray(i, Math.min(i + step, body.length)));
          c.close();
        },
      });
      const res = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      const json = (await res.json()) as Record<string, any>;
      expect(res.status).toBe(200);
      expect(json.status).toBe('published');
      expect(json.version).toBe('2.3');
      expect(json.buildNumber).toBe('42');
      expect(json.build.changelog).toBe('file 之后的日志');
      expect(json.build.originalFilename).toBe('multipart-stream.ipa');

      const dl = await fetch(`${http.url}/download/${json.app.id}/latest`);
      expect(dl.status).toBe(200);
      const dlBuf = await dl.arrayBuffer();
      expect(sha256Buf(dlBuf)).toBe(json.build.sha256);
      expect(tempFiles(env.dir)).toEqual([]);

      // 相同文件再次 multipart 上传命中 SHA-256 去重
      const again = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
      });
      const againJson = (await again.json()) as Record<string, any>;
      expect(again.status).toBe(200);
      expect(againJson.status).toBe('duplicate');
      expect(againJson.build.sha256).toBe(json.build.sha256);
      expect(tempFiles(env.dir)).toEqual([]);
    } finally {
      http.stop();
      env.cleanup();
      ipa.cleanup();
    }
  });

  test('超限（流式中途触发与 content-length 预判）、缺少 file、截断与未授权均清理临时文件', async () => {
    const env = createTestEnv();
    const http = await startHttp(env);
    try {
      const boundary = 'bndLimitTest123';
      const patch = await fetch(`${http.url}/api/settings`, {
        method: 'PATCH',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxFileSize: 4096 }),
      });
      expect(patch.status).toBe(200);

      const smallBody = buildMultipart(boundary, [{ name: 'file', filename: 'big.ipa', content: Buffer.alloc(20 * 1024, 7) }]);
      // 无 content-length（chunked 流）绕过 contentLength 预检，由分片写入循环触发 413
      const limited = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: new Blob([smallBody]).stream(),
      });
      expect(limited.status).toBe(413);
      expect((await limited.json()).code).toBe('file_too_large');
      expect(tempFiles(env.dir)).toEqual([]);

      // content-length 预判 413
      const preCheck = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: smallBody,
      });
      expect(preCheck.status).toBe(413);
      expect(tempFiles(env.dir)).toEqual([]);

      // 缺少 file 字段
      const noFile = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: buildMultipart(boundary, [{ name: 'version', content: '1.0' }]),
      });
      expect(noFile.status).toBe(400);
      expect(tempFiles(env.dir)).toEqual([]);

      // 截断的 multipart 主体
      const okBody = buildMultipart(boundary, [{ name: 'file', filename: 'ok.ipa', content: Buffer.alloc(2048, 3) }]);
      const truncated = okBody.subarray(0, okBody.length - 30);
      const cut = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: new Blob([truncated]).stream(),
      });
      expect(cut.status).toBe(400);
      expect(tempFiles(env.dir)).toEqual([]);

      // 未登录上传拒绝且无临时文件残留
      const guest = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: buildMultipart(boundary, [{ name: 'file', filename: 'a.ipa', content: Buffer.from('x') }]),
      });
      expect(guest.status).toBeGreaterThanOrEqual(400);
      expect(tempFiles(env.dir)).toEqual([]);
    } finally {
      http.stop();
      env.cleanup();
    }
  });

  test('写入目标不可写时及时拒绝而不悬挂', async () => {
    const env = createTestEnv();
    const boundary = 'bndWriteError123';
    try {
      const body = buildMultipart(boundary, [{ name: 'file', filename: 'x.ipa', content: Buffer.alloc(1024 * 1024, 9) }]);
      const req = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: body,
      });
      // tmpPath 指向已存在的目录，createWriteStream 异步返回 EISDIR
      await expect(saveUploadBody(req, join(env.dir, 'temp'), 10 * 1024 * 1024, 'x.ipa')).rejects.toThrow();
      expect(tempFiles(env.dir)).toEqual([]);
    } finally {
      env.cleanup();
    }
  });

  test('客户端上传中途断开连接后清理临时文件且服务保持健康', async () => {
    const env = createTestEnv();
    const http = await startHttp(env);
    const port = Number(new URL(http.url).port);
    try {
      const boundary = 'bndClientAbort123';
      await new Promise<void>((resolve, reject) => {
        const sock = connect({ host: '127.0.0.1', port }, () => {
          const head = Buffer.from(
            `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${ADMIN}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 100000000\r\nConnection: close\r\n\r\n` +
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="abort.ipa"\r\n\r\n`,
          );
          sock.write(head);
          sock.write(Buffer.alloc(512 * 1024, 5), () => setTimeout(() => { sock.destroy(); resolve(); }, 50));
        });
        sock.on('error', () => {});
        sock.on('close', () => resolve());
        setTimeout(() => { sock.destroy(); reject(new Error('客户端中断测试超时')); }, 3000);
      });

      const deadline = Date.now() + 3000;
      while (tempFiles(env.dir).length > 0 && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(tempFiles(env.dir)).toEqual([]);
      const ipa = makeIpa({ bundleId: 'com.example.afterabort' });
      const okBody = buildMultipart(boundary, [{ name: 'file', filename: 'ok.ipa', content: await Bun.file(ipa.path).bytes() }]);
      ipa.cleanup();
      const ok = await fetch(`${http.url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: okBody,
      });
      expect(ok.status).toBe(200);
      expect(tempFiles(env.dir)).toEqual([]);
    } finally {
      http.stop();
      env.cleanup();
    }
  });
});

describe('M12 请求体上限与 maxFileSize 一致性', () => {
  test('服务入口请求体上限包含 multipart 开销余量且大于默认 10 GiB 文件上限', () => {
    const limit = serverMaxRequestBodySize(DEFAULT_MAX_FILE_SIZE);
    expect(limit).toBeGreaterThan(DEFAULT_MAX_FILE_SIZE);
    expect(limit).toBeGreaterThan(128 * 1024 * 1024);
    // 裸流按文件上限精确预检，multipart 允许额外封装开销但仍逐字节限制文件本身
    expect(serverMaxRequestBodySize(1024) - 1024).toBeGreaterThan(1024 * 1024);
  });

  test('multipart 总封装略超 maxFileSize 仍可发布，裸流超 maxFileSize 提前 413，非上传接口受独立上限保护', async () => {
    const env = createTestEnv();
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      maxRequestBodySize: serverMaxRequestBodySize(DEFAULT_MAX_FILE_SIZE),
      fetch: (req) => env.app.fetch(req),
    });
    const url = `http://127.0.0.1:${server.port}`;
    try {
      const ipa = makeIpa({ bundleId: 'com.example.overhead' });
      const fileBytes = new Uint8Array(await Bun.file(ipa.path).bytes());
      // 把文件大小上限设为恰好等于 IPA 大小：multipart 封装开销由 5%+1MiB 余量吸收
      const patch = await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxFileSize: fileBytes.byteLength }),
      });
      expect(patch.status).toBe(200);

      const boundary = 'bndOverheadExact123';
      const mpBody = buildMultipart(boundary, [
        { name: 'changelog', content: 'x'.repeat(64 * 1024) },
        { name: 'file', filename: 'exact.ipa', content: fileBytes },
      ]);
      expect(mpBody.byteLength).toBeGreaterThan(fileBytes.byteLength);
      const ok = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: mpBody,
      });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as Record<string, any>).status).toBe('published');
      expect(tempFiles(env.dir)).toEqual([]);

      // 裸流 Content-Length 仅比上限多 1 字节也在读取前拒绝
      const rawOver = await fetch(`${url}/api/upload?filename=over.bin`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(fileBytes.byteLength + 1),
      });
      expect(rawOver.status).toBe(413);
      expect(((await rawOver.json()) as Record<string, any>).code).toBe('file_too_large');
      expect(tempFiles(env.dir)).toEqual([]);

      // 非上传接口即使声明 100 MB Content-Length 也立即被 72 MiB 路由上限拦截（无需发送实体字节）
      await new Promise<void>((resolve, reject) => {
        const sock = connect({ host: '127.0.0.1', port: Number(server.port) }, () => {
          sock.write(
            `PATCH /api/settings HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nAuthorization: Bearer ${ADMIN}\r\nContent-Type: application/json\r\nContent-Length: 104857600\r\nConnection: close\r\n\r\n`,
          );
        });
        let buf = '';
        sock.on('data', (d) => { buf += d.toString('utf8'); });
        sock.on('error', reject);
        sock.on('close', () => {
          try {
            expect(buf).toContain('413');
            expect(buf).toContain('file_too_large');
            resolve();
          } catch (e) { reject(e); }
        });
        setTimeout(() => { sock.destroy(); reject(new Error('非上传接口 413 响应超时')); }, 3000);
      });
      ipa.cleanup();
    } finally {
      server.stop(true);
      env.cleanup();
    }
  }, 15000);

  test('真实入口 src/index.ts 可上传超过 Bun 默认 128 MiB 上限的合成 IPA 且下载哈希一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'distly-big-entry-'));
    const ipaPath = join(dir, 'big-entry.ipa');
    const gen = Bun.spawnSync([
      'python3', '-c',
      `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_STORED) as z:
    z.writestr('Payload/BigEntry.app/Info.plist', b'<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.bigentry</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>100</string></dict></plist>')
    with z.open('Payload/BigEntry.app/blob.bin', 'w') as w:
        chunk = b'7' * (1024 * 1024)
        for _ in range(132):
            w.write(chunk)
`,
      ipaPath,
    ]);
    expect(gen.exitCode).toBe(0);
    const probe = Bun.serve({ port: 0, fetch: () => new Response('ok') });
    const port = probe.port;
    probe.stop(true);
    const proc = Bun.spawn([process.execPath, 'apps/server/src/index.ts'], {
      cwd: join(import.meta.dir, '../../..'),
      env: { ...process.env, DISTLY_PORT: String(port), DISTLY_DATA_DIR: dir, DISTLY_ADMIN_TOKEN: ADMIN },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        try {
          const r = await fetch(`${base}/api/health`);
          if (r.ok) { ready = true; break; }
        } catch {}
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);

      const rawRes = await fetch(`${base}/api/upload?filename=big-entry.ipa`, {
        method: 'POST',
        headers: { ...authHeader(ADMIN), 'Content-Type': 'application/octet-stream' },
        body: Bun.file(ipaPath),
      });
      const rawJson = (await rawRes.json()) as Record<string, any>;
      expect(rawRes.status).toBe(200);
      expect(rawJson.status).toBe('published');
      const dl = await fetch(`${base}/download/${rawJson.app.id}/latest`);
      expect(dl.status).toBe(200);
      expect(sha256Buf(await dl.arrayBuffer())).toBe(sha256Buf(await Bun.file(ipaPath).arrayBuffer()));
      expect(readdirSync(join(dir, 'temp')).filter((n) => n.endsWith('.pkg'))).toEqual([]);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
