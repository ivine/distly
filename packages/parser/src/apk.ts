import { CorruptZipError, readZipEntry, withZip } from './zip';
import type { ParsedPackage } from './ipa';

export class ApkParseError extends Error {}

interface StringPool {
  get: (index: number) => string;
}

function readLen8(buf: Buffer, off: number): [number, number] {
  const first = buf.readUInt8(off);
  if ((first & 0x80) !== 0) return [((first & 0x7f) << 8) | buf.readUInt8(off + 1), 2];
  return [first, 1];
}

function parseStringPool(buf: Buffer, offset: number): StringPool {
  const stringCount = buf.readUInt32LE(offset + 8);
  const flags = buf.readUInt32LE(offset + 16);
  const stringsStart = buf.readUInt32LE(offset + 20);
  const isUtf8 = (flags & 0x100) !== 0;
  const offsetsPos = offset + buf.readUInt16LE(offset + 2);
  const stringsBase = offset + stringsStart;
  return {
    get(index: number): string {
      if (index < 0 || index >= stringCount) return '';
      const so = buf.readUInt32LE(offsetsPos + index * 4);
      const pos = stringsBase + so;
      if (isUtf8) {
        const [, l1] = readLen8(buf, pos);
        const [byteLen, l2] = readLen8(buf, pos + l1);
        return buf.toString('utf8', pos + l1 + l2, pos + l1 + l2 + byteLen);
      }
      let len = buf.readUInt16LE(pos);
      let headerBytes = 2;
      if ((len & 0x8000) !== 0) {
        len = ((len & 0x7fff) << 16) | buf.readUInt16LE(pos + 2);
        headerBytes = 4;
      }
      return buf.toString('utf16le', pos + headerBytes, pos + headerBytes + len * 2);
    },
  };
}

export function parseAxml(buf: Buffer): { packageName?: string; versionName?: string; versionCode?: string; label?: string } {
  if (buf.length < 8 || buf.readUInt16LE(0) !== 0x0003) throw new ApkParseError('AndroidManifest.xml 不是二进制 AXML');
  const totalSize = buf.readUInt32LE(4);
  if (totalSize > buf.length) throw new ApkParseError('AXML 长度越界');
  let pos = buf.readUInt16LE(2);
  let pool: StringPool | null = null;
  let result: { packageName?: string; versionName?: string; versionCode?: string; label?: string } = {};

  while (pos + 8 <= totalSize) {
    const type = buf.readUInt16LE(pos);
    const headerSize = buf.readUInt16LE(pos + 2);
    const chunkSize = buf.readUInt32LE(pos + 4);
    if (chunkSize < 8) throw new ApkParseError('AXML chunk 大小非法');
    if (type === 0x0001) {
      pool = parseStringPool(buf, pos);
    } else if (type === 0x0182 && pool) {
      const nameIdx = buf.readUInt32LE(pos + 20);
      const elemName = pool.get(nameIdx);
      if (elemName === 'manifest') {
        const attrCount = buf.readUInt16LE(pos + 28);
        const attrStart = buf.readUInt16LE(pos + 24);
        for (let i = 0; i < attrCount; i++) {
          const aPos = pos + 16 + attrStart + i * 20;
          const attrName = pool.get(buf.readUInt32LE(aPos + 4));
          const rawVal = buf.readUInt32LE(aPos + 8);
          const dataType = buf.readUInt8(aPos + 15);
          const data = buf.readUInt32LE(aPos + 16);
          let value: string;
          if (rawVal !== 0xffffffff) value = pool.get(rawVal);
          else if (dataType === 0x03) value = pool.get(data);
          else value = String(data >>> 0);
          if (attrName === 'package') result.packageName = value;
          if (attrName === 'versionName') result.versionName = value;
          if (attrName === 'versionCode') result.versionCode = value;
        }
      }
    }
    pos += chunkSize;
  }
  return result;
}

export interface AndroidPackageInfo {
  platform: 'android';
  bundleId?: string;
  name?: string;
  version?: string;
  buildNumber?: string;
  iconData?: Buffer;
  missingFields: string[];
}

export function parseApk(filePath: string): AndroidPackageInfo {
  try {
    return withZip(filePath, (fd, entries) => {
      const manifest = entries.find((e) => e.name === 'AndroidManifest.xml');
      if (!manifest) throw new ApkParseError('APK 缺少 AndroidManifest.xml');
      const axml = readZipEntry(fd, manifest, 16 * 1024 * 1024);
      const parsed = parseAxml(axml);
      if (!parsed.packageName) {
        // 包名为空但 XML 有效时进入手动补全；完全无包名且无 dex 结构视为损坏
        if (!entries.some((e) => e.name.endsWith('.dex'))) {
          throw new ApkParseError('APK 缺少有效的包名与 dex 内容，文件可能已损坏');
        }
      }
      const pngIcon = entries
        .filter((e) => /^res\/.*ic_launcher.*\.png$/.test(e.name) || e.name === 'res/icon.png')
        .sort((a, b) => b.uncompressedSize - a.uncompressedSize)[0];
      const iconData = pngIcon ? readZipEntry(fd, pngIcon, 16 * 1024 * 1024) : undefined;
      const missingFields: string[] = [];
      if (!parsed.packageName) missingFields.push('bundleId');
      if (!parsed.versionName) missingFields.push('version');
      return {
        platform: 'android',
        bundleId: parsed.packageName,
        name: undefined,
        version: parsed.versionName,
        buildNumber: parsed.versionCode,
        iconData,
        missingFields,
      };
    });
  } catch (err) {
    if (err instanceof ApkParseError) throw err;
    throw new ApkParseError('APK 文件损坏或不是有效的 ZIP/APK');
  }
}
