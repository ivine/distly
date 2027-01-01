import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Update(crc: number, buf: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
}

export interface ZipEntrySpec {
  name: string;
  data?: Buffer;
  filePath?: string;
}

export interface ZipDirEntry {
  name: string;
  crc32: number;
  size: number;
  localHeaderOffset: number;
}

export interface ZipProgress {
  processedBytes: number;
  totalBytes: number;
  entryName: string;
}

const EOCD_SIG = 0x06054b50;
const EOCD64_SIG = 0x06064b50;
const LOC64_SIG = 0x07064b50;
const CDIR_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

function safeNum(n: bigint, label: string): number {
  const v = Number(n);
  if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${label} 超出安全整数范围`);
  return v;
}

function u64le(value: number | bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function writeAll(fd: number, buf: Buffer | Uint8Array, position: number): void {
  let written = 0;
  while (written < buf.byteLength) {
    written += writeSync(fd, buf, written, buf.byteLength - written, position + written);
  }
}

export function assertSafeZipEntryName(name: string): void {
  if (!name || name.startsWith('/') || name.startsWith('\\') || name.includes('\\')) throw new Error(`非法归档路径: ${name}`);
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`非法归档路径: ${name}`);
}

export function writeZipStore(destPath: string, entries: ZipEntrySpec[], onProgress?: (p: ZipProgress) => void): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const fd = openSync(tmp, 'w');
  const central: ZipDirEntry[] = [];
  const totalBytes = entries.reduce((s, e) => s + (e.data ? e.data.length : e.filePath ? Number(statSync(e.filePath).size) : 0), 0);
  let position = 0;
  let processedBytes = 0;
  try {
    for (const e of entries) {
      assertSafeZipEntryName(e.name);
      const nameBuf = Buffer.from(e.name, 'utf8');
      if (nameBuf.length > U16_MAX) throw new Error(`ZIP 条目名称过长: ${e.name}`);
      const offset = position;
      const dataSize = e.data ? e.data.length : e.filePath ? Number(statSync(e.filePath).size) : 0;
      const sizeZip64 = dataSize >= U32_MAX;
      let extra = Buffer.alloc(0);
      if (sizeZip64) {
        extra = Buffer.alloc(20);
        extra.writeUInt16LE(ZIP64_EXTRA_ID, 0);
        extra.writeUInt16LE(16, 2);
        u64le(dataSize).copy(extra, 4);
        u64le(dataSize).copy(extra, 12);
      }
      const header = Buffer.alloc(30);
      header.writeUInt32LE(LFH_SIG, 0);
      header.writeUInt16LE(sizeZip64 ? 45 : 20, 4);
      header.writeUInt16LE(0x0800, 6);
      header.writeUInt16LE(0, 8);
      header.writeUInt32LE(sizeZip64 ? U32_MAX : dataSize, 18);
      header.writeUInt32LE(sizeZip64 ? U32_MAX : dataSize, 22);
      header.writeUInt16LE(nameBuf.length, 26);
      header.writeUInt16LE(extra.length, 28);
      writeAll(fd, header, offset);
      writeAll(fd, nameBuf, offset + 30);
      writeAll(fd, extra, offset + 30 + nameBuf.length);
      position += 30 + nameBuf.length + extra.length;

      let crc = 0xffffffff;
      if (e.data) {
        writeAll(fd, e.data, position);
        crc = crc32Update(crc, e.data);
        position += e.data.length;
        processedBytes += e.data.length;
      } else if (e.filePath) {
        const srcFd = openSync(e.filePath, 'r');
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        try {
          let readOffset = 0;
          let n: number;
          while ((n = readSync(srcFd, chunk, 0, chunk.length, readOffset)) > 0) {
            const sub = chunk.subarray(0, n);
            writeAll(fd, sub, position);
            crc = crc32Update(crc, sub);
            position += n;
            readOffset += n;
            processedBytes += n;
            onProgress?.({ processedBytes, totalBytes, entryName: e.name });
          }
        } finally {
          closeSync(srcFd);
        }
      }
      const finalCrc = (crc ^ 0xffffffff) >>> 0;
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32LE(finalCrc, 0);
      writeAll(fd, crcBuf, offset + 14);
      onProgress?.({ processedBytes, totalBytes, entryName: e.name });
      central.push({ name: e.name, crc32: finalCrc, size: dataSize, localHeaderOffset: offset });
    }

    const cdStart = position;
    for (const c of central) {
      const nameBuf = Buffer.from(c.name, 'utf8');
      const sizeZip64 = c.size >= U32_MAX;
      const offZip64 = c.localHeaderOffset >= U32_MAX;
      const zip64Parts: Buffer[] = [];
      if (sizeZip64) zip64Parts.push(u64le(c.size), u64le(c.size));
      if (offZip64) zip64Parts.push(u64le(c.localHeaderOffset));
      const zip64Data = Buffer.concat(zip64Parts);
      const extra = Buffer.alloc(zip64Data.length ? zip64Data.length + 4 : 0);
      if (zip64Data.length) {
        extra.writeUInt16LE(ZIP64_EXTRA_ID, 0);
        extra.writeUInt16LE(zip64Data.length, 2);
        zip64Data.copy(extra, 4);
      }
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(CDIR_SIG, 0);
      ch.writeUInt16LE(zip64Data.length ? 45 : 20, 4);
      ch.writeUInt16LE(zip64Data.length ? 45 : 20, 6);
      ch.writeUInt16LE(0x0800, 8);
      ch.writeUInt32LE(c.crc32, 16);
      ch.writeUInt32LE(sizeZip64 ? U32_MAX : c.size, 20);
      ch.writeUInt32LE(sizeZip64 ? U32_MAX : c.size, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt16LE(extra.length, 30);
      ch.writeUInt32LE(offZip64 ? U32_MAX : c.localHeaderOffset, 42);
      writeAll(fd, ch, position);
      writeAll(fd, nameBuf, position + 46);
      writeAll(fd, extra, position + 46 + nameBuf.length);
      position += 46 + nameBuf.length + extra.length;
    }
    const cdSize = position - cdStart;
    if (central.length >= U16_MAX || cdSize >= U32_MAX || cdStart >= U32_MAX) {
      const eocd64Offset = position;
      const e64 = Buffer.alloc(56);
      e64.writeUInt32LE(EOCD64_SIG, 0);
      e64.writeBigUInt64LE(44n, 4);
      e64.writeUInt16LE(45, 12);
      e64.writeUInt16LE(45, 14);
      e64.writeBigUInt64LE(BigInt(central.length), 24);
      e64.writeBigUInt64LE(BigInt(central.length), 32);
      e64.writeBigUInt64LE(BigInt(cdSize), 40);
      e64.writeBigUInt64LE(BigInt(cdStart), 48);
      writeAll(fd, e64, position);
      position += 56;
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(LOC64_SIG, 0);
      loc.writeUInt32LE(0, 4);
      loc.writeBigUInt64LE(BigInt(eocd64Offset), 8);
      loc.writeUInt32LE(1, 16);
      writeAll(fd, loc, position);
      position += 20;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(EOCD_SIG, 0);
    end.writeUInt16LE(Math.min(central.length, U16_MAX), 8);
    end.writeUInt16LE(Math.min(central.length, U16_MAX), 10);
    end.writeUInt32LE(Math.min(cdSize, U32_MAX), 12);
    end.writeUInt32LE(Math.min(cdStart, U32_MAX), 16);
    writeAll(fd, end, position);
  } catch (err) {
    closeSync(fd);
    if (existsSync(tmp)) unlinkSync(tmp);
    throw err;
  }
  closeSync(fd);
  renameSync(tmp, destPath);
}

function findEocd(tail: Buffer): number {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tail.length) return i;
  }
  return -1;
}

export function listZipStore(zipPath: string): ZipDirEntry[] {
  const fd = openSync(zipPath, 'r');
  try {
    const size = statSync(zipPath).size;
    const tailLen = Math.min(size, 65577);
    const tail = Buffer.alloc(tailLen);
    if (readSync(fd, tail, 0, tailLen, size - tailLen) !== tailLen) throw new Error('读取 ZIP 尾部失败');
    const eocd = findEocd(tail);
    if (eocd < 0) throw new Error('ZIP 中央目录结尾签名缺失');
    let count: number = tail.readUInt16LE(eocd + 10);
    let cdSize: number = tail.readUInt32LE(eocd + 12);
    let cdOffset: number = tail.readUInt32LE(eocd + 16);
    if (count === U16_MAX || cdSize === U32_MAX || cdOffset === U32_MAX) {
      const eocdAbs = size - tailLen + eocd;
      const loc = Buffer.alloc(20);
      readSync(fd, loc, 0, 20, eocdAbs - 20);
      if (loc.readUInt32LE(0) !== LOC64_SIG) throw new Error('ZIP64 EOCD 定位器缺失');
      const eocd64Offset = safeNum(loc.readBigUInt64LE(8), 'ZIP64 EOCD 偏移');
      const e64 = Buffer.alloc(56);
      readSync(fd, e64, 0, 56, eocd64Offset);
      if (e64.readUInt32LE(0) !== EOCD64_SIG) throw new Error('ZIP64 EOCD 损坏');
      count = safeNum(e64.readBigUInt64LE(32), '条目数');
      cdSize = safeNum(e64.readBigUInt64LE(40), '中央目录大小');
      cdOffset = safeNum(e64.readBigUInt64LE(48), '中央目录偏移');
    }
    if (count > 1_000_000 || cdSize > 512 * 1024 * 1024 || cdOffset + cdSize > size) throw new Error('ZIP 中央目录超出合法边界');
    const cd = Buffer.alloc(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    const out: ZipDirEntry[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CDIR_SIG) throw new Error('中央目录损坏');
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new Error('中央目录条目越界');
      let usize = cd.readUInt32LE(p + 24);
      const csize = cd.readUInt32LE(p + 20);
      let localOffset = cd.readUInt32LE(p + 42);
      if (usize === U32_MAX || csize === U32_MAX || localOffset === U32_MAX) {
        const extraEnd = p + 46 + nameLen + extraLen;
        let ep = p + 46 + nameLen;
        while (ep + 4 <= extraEnd) {
          const id = cd.readUInt16LE(ep);
          const len = cd.readUInt16LE(ep + 2);
          ep += 4;
          if (ep + len > extraEnd) throw new Error('ZIP64 extra 字段损坏');
          if (id === ZIP64_EXTRA_ID) {
            let q = ep;
            if (usize === U32_MAX) { usize = safeNum(cd.readBigUInt64LE(q), '文件大小'); q += 8; }
            if (csize === U32_MAX) { q += 8; }
            if (localOffset === U32_MAX) { localOffset = safeNum(cd.readBigUInt64LE(q), '本地头偏移'); q += 8; }
            break;
          }
          ep += len;
        }
        if ((usize === U32_MAX || localOffset === U32_MAX)) throw new Error('缺少 ZIP64 大小或偏移字段');
      }
      if (localOffset >= size) throw new Error(`ZIP 条目本地头偏移越界: ${localOffset}`);
      out.push({
        name: cd.toString('utf8', p + 46, p + 46 + nameLen),
        crc32: cd.readUInt32LE(p + 16),
        size: usize,
        localHeaderOffset: localOffset,
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

export function extractZipEntry(zipPath: string, entry: ZipDirEntry, destPath: string): void {
  const fd = openSync(zipPath, 'r');
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    const lh = Buffer.alloc(30);
    if (readSync(fd, lh, 0, 30, entry.localHeaderOffset) !== 30) throw new Error('本地文件头读取失败');
    if (lh.readUInt32LE(0) !== LFH_SIG) throw new Error('本地文件头损坏');
    if (lh.readUInt16LE(8) !== 0) throw new Error(`不支持的压缩方式 ${lh.readUInt16LE(8)}`);
    const nameLen = lh.readUInt16LE(26);
    const extraLen = lh.readUInt16LE(28);
    const dataPosStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
    if (dataPosStart + entry.size > fstatSync(fd).size) throw new Error(`归档数据不完整: ${entry.name}`);
    const tmp = `${destPath}.part`;
    const outFd = openSync(tmp, 'w');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let remaining = entry.size;
    let crc = 0xffffffff;
    let dataPos = dataPosStart;
    try {
      while (remaining > 0) {
        const n = Math.min(chunk.length, remaining);
        const readN = readSync(fd, chunk, 0, n, dataPos);
        if (readN <= 0) throw new Error('数据提前结束，文件不完整');
        crc = crc32Update(crc, chunk.subarray(0, readN));
        writeAll(outFd, chunk.subarray(0, readN), dataPos - dataPosStart);
        dataPos += readN;
        remaining -= readN;
      }
    } catch (err) {
      closeSync(outFd);
      if (existsSync(tmp)) unlinkSync(tmp);
      throw err;
    }
    closeSync(outFd);
    if (((crc ^ 0xffffffff) >>> 0) !== entry.crc32) {
      unlinkSync(tmp);
      throw new Error(`CRC32 校验失败: ${entry.name}`);
    }
    renameSync(tmp, destPath);
  } finally {
    closeSync(fd);
  }
}
