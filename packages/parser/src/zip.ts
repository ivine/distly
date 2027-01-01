import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export class CorruptZipError extends Error {
  constructor(message = '安装包不是有效的 ZIP 文件') {
    super(message);
    this.name = 'CorruptZipError';
  }
}

const EOCD_SIG = 0x06054b50;
const CDIR_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function withZip<T>(filePath: string, fn: (fd: number, entries: ZipEntry[]) => T): T {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 22) throw new CorruptZipError();
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new CorruptZipError();
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset + cdSize > size) throw new CorruptZipError();
    const cd = Buffer.alloc(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== CDIR_SIG) {
        throw new CorruptZipError('ZIP 中央目录损坏');
      }
      const method = cd.readUInt16LE(pos + 10);
      const compressedSize = cd.readUInt32LE(pos + 20);
      const uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const localHeaderOffset = cd.readUInt32LE(pos + 42);
      const name = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
      entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return fn(fd, entries);
  } finally {
    closeSync(fd);
  }
}

export function readZipEntry(fd: number, entry: ZipEntry, maxBytes = 32 * 1024 * 1024): Buffer {
  if (entry.uncompressedSize > maxBytes) {
    throw new CorruptZipError(`包内文件过大: ${entry.name}`);
  }
  const header = Buffer.alloc(30);
  readSync(fd, header, 0, 30, entry.localHeaderOffset);
  if (header.readUInt32LE(0) !== LFH_SIG) throw new CorruptZipError('ZIP 本地文件头损坏');
  const nameLen = header.readUInt16LE(26);
  const extraLen = header.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;
  const compressed = Buffer.alloc(entry.compressedSize);
  readSync(fd, compressed, 0, entry.compressedSize, dataOffset);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return inflateRawSync(compressed, { maxOutputLength: maxBytes });
  throw new CorruptZipError(`不支持的 ZIP 压缩方式: ${entry.method}`);
}
