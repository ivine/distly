import { inflateSync, gunzipSync } from 'node:zlib';
import { openSync, readSync, closeSync, fstatSync, readdirSync, mkdtempSync, rmSync, existsSync, statSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBinaryPlist } from './bplist';
import { parseXmlPlist } from './xmlplist';
import { CorruptZipError, readZipEntry, withZip } from './zip';

export interface MacPackageInfo {
  platform: 'macos';
  bundleId?: string;
  name?: string;
  version?: string;
  buildNumber?: string;
  minOsVersion?: string;
  iconData?: Buffer;
  missingFields: string[];
  note?: string;
}

type Dict = Record<string, unknown>;

function fromPlist(buf: Buffer): Dict {
  const v = buf.subarray(0, 6).toString() === 'bplist' ? parseBinaryPlist(buf) : parseXmlPlist(buf.toString('utf8'));
  if (!v || typeof v !== 'object') throw new Error('Info.plist 无效');
  return v as Dict;
}

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);

export function parseMacZip(filePath: string): MacPackageInfo {
  try {
    return withZip(filePath, (fd, entries) => {
      const candidates = entries.filter((e) => {
        const m = e.name.match(/(?:^|\/)([^/]+)\.app\/Contents\/Info\.plist$/);
        return Boolean(m) && !e.name.includes('/Contents/PlugIns/') && !e.name.includes('/Contents/Resources/');
      });
      if (!candidates.length) throw new Error('ZIP 中未找到 .app/Contents/Info.plist');
      candidates.sort((a, b) => a.name.length - b.name.length);
      const chosen = candidates[0];
      const info = fromPlist(readZipEntry(fd, chosen, 16 * 1024 * 1024));
      const bundleId = s(info.CFBundleIdentifier);
      const version = s(info.CFBundleShortVersionString) || s(info.CFBundleVersion);
      const missingFields: string[] = [];
      if (!bundleId) missingFields.push('bundleId');
      if (!version) missingFields.push('version');
      return {
        platform: 'macos',
        bundleId,
        name: s(info.CFBundleDisplayName) || s(info.CFBundleName),
        version,
        buildNumber: s(info.CFBundleVersion),
        minOsVersion: s(info.LSMinimumSystemVersion),
        missingFields,
      };
    });
  } catch (err) {
    throw new Error(`ZIP 应用解析失败: ${(err as Error).message}`);
  }
}

export interface XarFileEntry {
  path: string;
  offset: number;
  size: number;
  length: number;
  encoding: string;
}

export function parseXarEntries(buf: Buffer): XarFileEntry[] {
  if (buf.length < 28 || buf.toString('ascii', 0, 4) !== 'xar!') throw new Error('不是 XAR (PKG) 归档');
  const headerSize = buf.readUInt16BE(4);
  const tocCompLen = Number(buf.readBigUInt64BE(8));
  const tocUncompLen = Number(buf.readBigUInt64BE(16));
  const checksumAlg = buf.readUInt32BE(24);
  const checksumLen = checksumAlg === 1 ? 20 : checksumAlg === 2 ? 32 : 0;
  const compBuf = buf.subarray(headerSize, headerSize + tocCompLen);
  let tocXml: string;
  try {
    tocXml = inflateSync(compBuf).toString('utf8');
  } catch {
    tocXml = inflateSync(compBuf, { finishFlush: 1 } as never).toString('utf8');
  }
  const closeIdx = tocXml.lastIndexOf('</toc>');
  if (closeIdx >= 0) tocXml = tocXml.slice(0, closeIdx + 6);

  const heapBases = [headerSize + tocCompLen, headerSize + tocCompLen + checksumLen];
  const results: XarFileEntry[] = [];
  // 递归解析嵌套 file 节点
  const parseBlock = (xml: string, prefix: string) => {
    let i = 0;
    while (i < xml.length) {
      const open = xml.indexOf('<file>', i);
      if (open < 0) break;
      const close = xml.indexOf('</file>', open);
      if (close < 0) break;
      const inner = xml.slice(open + 6, close);
      const nameMatch = inner.match(/<name>([^<]+)<\/name>/);
      const name = nameMatch ? nameMatch[1].trim() : '';
      const fullPath = prefix ? `${prefix}/${name}` : name;
      const dataMatch = inner.match(/<data>([\s\S]*?)<\/data>/);
      if (dataMatch) {
        const d = dataMatch[1];
        const off = Number(d.match(/<offset>(\d+)<\/offset>/)?.[1] || 0);
        const size = Number(d.match(/<size>(\d+)<\/size>/)?.[1] || 0);
        const length = Number(d.match(/<length>(\d+)<\/length>/)?.[1] || size);
        const encoding = d.match(/style="([^"]+)"/)?.[1] || '';
        results.push({ path: fullPath, offset: off, size, length, encoding });
      }
      // 递归嵌套
      const nestedStart = inner.search(/<file>/);
      if (nestedStart >= 0) parseBlock(inner.slice(nestedStart), fullPath);
      i = close + 7;
    }
  };
  parseBlock(tocXml, '');
  void tocUncompLen;

  // 将相对 offset 修正为相对 heap 的偏移（返回时附带 heapBase 供调用方试算）
  return results.map((r) => ({ ...r, heapBases } as XarFileEntry & { heapBases: number[] }));
}

export function findCpioPlist(cpioBuf: Buffer): { plist: Buffer; prefix: string } | null {
  let pos = 0;
  while (pos + 110 <= cpioBuf.length) {
    const magic = cpioBuf.toString('ascii', pos, pos + 6);
    if (magic !== '070701' && magic !== '070702') break;
    const filesize = parseInt(cpioBuf.toString('ascii', pos + 54, pos + 62), 16);
    const namesize = parseInt(cpioBuf.toString('ascii', pos + 94, pos + 102), 16);
    const name = cpioBuf.toString('utf8', pos + 110, pos + 110 + namesize - 1);
    const dataStart = (pos + 110 + namesize + 3) & ~3;
    if (name === 'TRAILER!!!') break;
    const rel = name.replace(/^\.\//, '');
    if (/(?:^|\/)([^/]+)\.app\/Contents\/Info\.plist$/.test(rel) && !rel.includes('/PlugIns/')) {
      return { plist: Buffer.from(cpioBuf.subarray(dataStart, dataStart + filesize)), prefix: rel };
    }
    pos = (dataStart + filesize + 3) & ~3;
  }
  return null;
}

export function parsePkg(filePath: string): MacPackageInfo {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 28) throw new Error('PKG 文件过小');
    const head = Buffer.alloc(28);
    readSync(fd, head, 0, 28, 0);
    if (head.toString('ascii', 0, 4) !== 'xar!') throw new Error('PKG 缺少 xar! 文件头');
    const headerSize = head.readUInt16BE(4);
    const tocCompLen = Number(head.readBigUInt64BE(8));
    const tocBuf = Buffer.alloc(tocCompLen);
    readSync(fd, tocBuf, 0, tocCompLen, headerSize);
    const full = Buffer.alloc(size);
    readSync(fd, full, 0, size, 0);
    const entries = parseXarEntries(full);
    const payload = entries.find((e) => e.path === 'Payload' || e.path.endsWith('/Payload'));
    if (!payload) throw new Error('PKG 中未找到 Payload 条目');
    const heapCandidates = [headerSize + tocCompLen, headerSize + tocCompLen + 20, headerSize + tocCompLen + 32];
    for (const base of heapCandidates) {
      try {
        const raw = full.subarray(base + payload.offset, base + payload.offset + payload.length);
        const cpio = payload.encoding.includes('gzip') ? gunzipSync(raw) : raw;
        const found = findCpioPlist(cpio);
        if (found) {
          const info = fromPlist(found.plist);
          const bundleId = s(info.CFBundleIdentifier);
          const version = s(info.CFBundleShortVersionString) || s(info.CFBundleVersion);
          const missingFields: string[] = [];
          if (!bundleId) missingFields.push('bundleId');
          if (!version) missingFields.push('version');
          return {
            platform: 'macos',
            bundleId,
            name: s(info.CFBundleDisplayName) || s(info.CFBundleName),
            version,
            buildNumber: s(info.CFBundleVersion),
            minOsVersion: s(info.LSMinimumSystemVersion),
            missingFields,
          };
        }
      } catch {}
    }
    throw new Error('PKG Payload 无法解析为 CPIO .app');
  } finally {
    closeSync(fd);
  }
}

function collectAppPlists(dir: string, depth: number, out: string[]): void {
  if (depth > 5) return;
  let items: string[] = [];
  try {
    items = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of items) {
    const full = join(dir, name);
    if (name.endsWith('.app')) {
      const plist = join(full, 'Contents', 'Info.plist');
      if (existsSync(plist)) out.push(plist);
      continue;
    }
    try {
      if (statSync(full).isDirectory()) collectAppPlists(full, depth + 1, out);
    } catch {}
  }
}

function macInfoFromPlist(plist: Buffer, note?: string): MacPackageInfo {
  const info = fromPlist(plist);
  const bundleId = s(info.CFBundleIdentifier);
  const version = s(info.CFBundleShortVersionString) || s(info.CFBundleVersion);
  const missingFields: string[] = [];
  if (!bundleId) missingFields.push('bundleId');
  if (!version) missingFields.push('version');
  return {
    platform: 'macos',
    bundleId,
    name: s(info.CFBundleDisplayName) || s(info.CFBundleName),
    version,
    buildNumber: s(info.CFBundleVersion),
    minOsVersion: s(info.LSMinimumSystemVersion),
    missingFields,
    note,
  };
}

export function inspectDmg(filePath: string): MacPackageInfo {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 512) throw new Error('DMG 文件过小');
    const tail = Buffer.alloc(512);
    readSync(fd, tail, 0, 512, size - 512);
    if (tail.toString('ascii', 0, 4) !== 'koly') throw new Error('DMG 缺少 UDIF koly 尾部签名，文件可能已损坏');
  } finally {
    closeSync(fd);
  }

  if (process.platform === 'darwin') {
    const mountPoint = mkdtempSync(join(tmpdir(), 'distly-dmg-'));
    try {
      const res = spawnSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, filePath], { timeout: 60_000 });
      if (res.status === 0) {
        const found: string[] = [];
        collectAppPlists(mountPoint, 0, found);
        if (found.length) {
          found.sort((a, b) => a.length - b.length);
          const chosen = found[0];
          const rel = chosen.slice(mountPoint.length + 1);
          return macInfoFromPlist(
            readFileSync(chosen),
            found.length > 1 ? `DMG 内含 ${found.length} 个 .app，已选择顶层路径最短者: ${rel}` : `从 DMG 内 ${rel} 解析`,
          );
        }
      }
    } finally {
      spawnSync('hdiutil', ['detach', mountPoint, '-force'], { timeout: 30_000 });
      rmSync(mountPoint, { recursive: true, force: true });
    }
  }

  return {
    platform: 'macos',
    missingFields: ['bundleId', 'version'],
    note: 'DMG 已完成 UDIF koly 容器校验，但当前环境未能挂载提取 .app（Linux 无 hdiutil 或镜像内无可用 HFS+ 应用），允许手动补全归档',
  };
}
