import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync, unlinkSync, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { HttpError } from './auth';

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_FIELD_BYTES = 2 * 1024 * 1024;

export const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024 * 1024;

export function multipartBodyOverhead(maxSize: number): number {
  return Math.ceil(maxSize * 0.05) + 1024 * 1024;
}

export function serverMaxRequestBodySize(maxFileSize: number): number {
  return maxFileSize + multipartBodyOverhead(maxFileSize);
}

export async function hashFile(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.length;
  }
  return { sha256: hash.digest('hex'), size };
}

class MultipartReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(): Promise<boolean> {
    try {
      const { done, value } = await this.reader.read();
      if (done) return false;
      if (value && value.byteLength) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, Buffer.from(value)]) : Buffer.from(value);
      }
      return true;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'invalid_input', '客户端连接中断或 multipart 请求流读取失败');
    }
  }

  private consume(n: number) {
    this.buf = this.buf.subarray(n);
  }

  async readBytes(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (!(await this.fill())) throw new HttpError(400, 'invalid_input', 'multipart 数据不完整');
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.consume(n);
    return out;
  }

  async readUntil(delim: Buffer, maxBytes?: number): Promise<Buffer> {
    let searchFrom = 0;
    while (true) {
      const idx = this.buf.indexOf(delim, searchFrom);
      if (idx !== -1) {
        const out = Buffer.from(this.buf.subarray(0, idx));
        this.consume(idx + delim.length);
        return out;
      }
      if (maxBytes !== undefined && this.buf.length > maxBytes) {
        throw new HttpError(400, 'invalid_input', 'multipart 字段或头部超过限制');
      }
      searchFrom = Math.max(0, this.buf.length - delim.length + 1);
      if (!(await this.fill())) {
        throw new HttpError(400, 'invalid_input', 'multipart 数据不完整');
      }
    }
  }

  async streamPart(delim: Buffer, onChunk: (chunk: Buffer) => Promise<void>): Promise<number> {
    let total = 0;
    let searchFrom = 0;
    while (true) {
      const idx = this.buf.indexOf(delim, searchFrom);
      if (idx !== -1) {
        while (this.buf.length < idx + delim.length + 2) {
          if (!(await this.fill())) break;
        }
        const after = this.buf.subarray(idx + delim.length, idx + delim.length + 2).toString('latin1');
        if (after === '\r\n' || after === '--') {
          if (idx > 0) {
            const part = Buffer.from(this.buf.subarray(0, idx));
            await onChunk(part);
            total += part.length;
          }
          this.consume(idx + delim.length);
          return total;
        }
        searchFrom = idx + 1;
        continue;
      }
      searchFrom = 0;
      const emitEnd = this.buf.length - (delim.length - 1);
      if (emitEnd > 0) {
        const part = Buffer.from(this.buf.subarray(0, emitEnd));
        this.consume(emitEnd);
        await onChunk(part);
        total += part.length;
      }
      if (!(await this.fill())) {
        throw new HttpError(400, 'invalid_input', 'multipart 数据不完整');
      }
    }
  }

  cancel(reason?: unknown) {
    return this.reader.cancel(reason).catch(() => {});
  }
}

function parseContentDisposition(line: string): { name?: string; filename?: string } {
  const nameMatch = /(?:^|;)\s*name=(?:"([^"]*)"|([^;\s]+))/i.exec(line);
  const fileMatch = /(?:^|;)\s*filename=(?:"([^"]*)"|([^;\s]+))/i.exec(line);
  return {
    name: nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? '') : undefined,
    filename: fileMatch ? (fileMatch[1] ?? fileMatch[2] ?? '') : undefined,
  };
}

async function saveMultipartBody(
  body: ReadableStream<Uint8Array>,
  boundary: string,
  tmpPath: string,
  maxSize: number,
  fallbackName: string,
  fields: Record<string, string>,
): Promise<{ fileSize: number; originalFilename: string }> {
  const mr = new MultipartReader(body.getReader());
  const delim = Buffer.from(`\r\n--${boundary}`);
  let ws: WriteStream | null = null;
  let writeError: Error | null = null;
  let originalFilename = fallbackName;
  let fileSize = 0;
  let foundFile = false;
  const writeToFile = async (chunk: Buffer) => {
    fileSize += chunk.length;
    if (fileSize > maxSize) {
      throw new HttpError(413, 'file_too_large', '文件超过大小限制');
    }
    if (!ws) {
      const created = createWriteStream(tmpPath, { highWaterMark: 256 * 1024 });
      created.on('error', (err) => {
        writeError ??= err;
      });
      ws = created;
    }
    const target: WriteStream = ws;
    if (writeError) throw writeError;
    if (!target.write(chunk)) {
      await once(target, 'drain');
    }
    if (writeError) throw writeError;
  };

  const closeWriter = async () => {
    if (writeError) throw writeError;
    if (!ws) {
      await Bun.write(tmpPath, '');
      return;
    }
    const current = ws;
    ws = null;
    if (current.closed || current.destroyed) {
      throw writeError || new Error('临时文件写入流提前关闭');
    }
    const finished = once(current, 'finish');
    current.end();
    await finished;
    if (writeError) throw writeError;
  };

  try {
    // 跳过 preamble，定位首个 --boundary（后接 \r\n 开始首部分）
    await mr.readUntil(Buffer.from(`--${boundary}`), MAX_HEADER_BYTES);
    const firstTail = (await mr.readBytes(2)).toString('latin1');
    if (firstTail === '--') throw new HttpError(400, 'invalid_input', '缺少 file 文件字段');
    if (firstTail !== '\r\n') throw new HttpError(400, 'invalid_input', 'multipart 边界格式错误');

    while (true) {
      const headerBuf = await mr.readUntil(Buffer.from('\r\n\r\n'), MAX_HEADER_BYTES);
      const headerText = headerBuf.toString('utf8');
      let name: string | undefined;
      let filename: string | undefined;
      for (const line of headerText.split('\r\n')) {
        if (/^content-disposition:/i.test(line)) {
          const parsed = parseContentDisposition(line.slice(line.indexOf(':') + 1));
          name = parsed.name;
          filename = parsed.filename;
        }
      }

      if (name === 'file' && filename !== undefined && !foundFile) {
        foundFile = true;
        originalFilename = filename || fallbackName;
        await mr.streamPart(delim, writeToFile);
      } else if (filename === undefined && name !== undefined) {
        const value = await mr.readUntil(delim, MAX_FIELD_BYTES);
        fields[name] = value.toString('utf8');
      } else {
        await mr.streamPart(delim, async () => {});
      }

      const tail = (await mr.readBytes(2)).toString('latin1');
      if (tail === '--') break;
      if (tail !== '\r\n') throw new HttpError(400, 'invalid_input', 'multipart 边界格式错误');
    }

    if (!foundFile) throw new HttpError(400, 'invalid_input', '缺少 file 文件字段');
    await closeWriter();
    return { fileSize, originalFilename };
  } catch (err) {
    const current: WriteStream | null = ws as WriteStream | null;
    ws = null;
    if (current && !current.destroyed) {
      const closed = once(current, 'close');
      current.destroy();
      await closed.catch(() => {});
    }
    await mr.cancel(err);
    throw err;
  }
}

export async function saveUploadBody(
  req: Request,
  tmpPath: string,
  maxSize: number,
  fallbackName: string,
): Promise<{ fileSize: number; sha256: string; originalFilename: string; fields: Record<string, string> }> {
  const contentType = req.headers.get('content-type') || '';
  const isMultipart = contentType.includes('multipart/form-data');
  const contentLength = Number(req.headers.get('content-length') || 0);
  const maxRequestBytes = isMultipart ? maxSize + multipartBodyOverhead(maxSize) : maxSize;
  if (contentLength && contentLength > maxRequestBytes) {
    throw new HttpError(413, 'file_too_large', `文件超过大小限制 (${maxSize} 字节)`);
  }
  const fields: Record<string, string> = {};
  let originalFilename = fallbackName;
  try {
    if (contentType.includes('multipart/form-data')) {
      const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
      const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
      if (!boundary) throw new HttpError(400, 'invalid_input', 'multipart 缺少 boundary');
      if (!req.body) throw new HttpError(400, 'invalid_input', '请求体为空');
      const result = await saveMultipartBody(req.body, boundary, tmpPath, maxSize, fallbackName, fields);
      originalFilename = result.originalFilename;
    } else {
      if (!req.body) throw new HttpError(400, 'invalid_input', '请求体为空');
      const writer = Bun.file(tmpPath).writer();
      let total = 0;
      const reader = req.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxSize) {
          writer.end();
          throw new HttpError(413, 'file_too_large', '文件超过大小限制');
        }
        writer.write(value);
      }
      await writer.end();
    }
  } catch (err) {
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
    throw err;
  }
  const { sha256, size } = await hashFile(tmpPath);
  return { fileSize: size || statSync(tmpPath).size, sha256, originalFilename, fields };
}
