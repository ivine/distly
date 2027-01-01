import { CorruptZipError, readZipEntry, withZip } from './zip';
import { parseBinaryPlist } from './bplist';
import { parseXmlPlist } from './xmlplist';

export class CorruptPackageError extends Error {
  constructor(message = '安装包损坏或缺少必要结构') {
    super(message);
    this.name = 'CorruptPackageError';
  }
}

export interface ParsedPackage {
  platform: 'ios';
  bundleId?: string;
  name?: string;
  version?: string;
  buildNumber?: string;
  minOsVersion?: string;
  iconData?: Buffer;
  missingFields: string[];
}

type PlistDict = Record<string, unknown>;

export function parseIpa(filePath: string): ParsedPackage {
  try {
    return withZip(filePath, (fd, entries) => {
      const plistEntries = entries.filter((e) => {
        const parts = e.name.split('/');
        return parts.length === 3 && parts[0] === 'Payload' && parts[2] === 'Info.plist' && parts[1].endsWith('.app');
      });
      if (plistEntries.length === 0) {
        throw new CorruptPackageError('IPA 中未找到 Payload/*.app/Info.plist');
      }
      // 多 .app 时选择顶层第一个应用（排除 Watch 扩展目录）
      plistEntries.sort((a, b) => a.name.length - b.name.length);
      const chosen = plistEntries[0];
      const plistBuf = readZipEntry(fd, chosen, 16 * 1024 * 1024);
      let info: PlistDict;
      try {
        info = (plistBuf.subarray(0, 6).toString() === 'bplist'
          ? parseBinaryPlist(plistBuf)
          : parseXmlPlist(plistBuf.toString('utf8'))) as PlistDict;
      } catch {
        throw new CorruptPackageError('Info.plist 无法解析');
      }
      if (!info || typeof info !== 'object') throw new CorruptPackageError('Info.plist 内容无效');

      const appDir = chosen.name.slice(0, chosen.name.lastIndexOf('/') + 1);
      const bundleId = str(info.CFBundleIdentifier);
      const name = str(info.CFBundleDisplayName) || str(info.CFBundleName);
      const version = str(info.CFBundleShortVersionString);
      const buildNumber = str(info.CFBundleVersion);
      const minOsVersion = str(info.MinimumOSVersion);

      const iconCandidates = collectIconNames(info);
      const pngEntries = entries.filter(
        (e) => e.name.startsWith(appDir) && !e.name.slice(appDir.length).includes('/') && e.name.toLowerCase().endsWith('.png'),
      );
      let iconData: Buffer | undefined;
      for (const candidate of iconCandidates) {
        const found = pngEntries.find(
          (e) =>
            e.name.slice(appDir.length).toLowerCase() === `${candidate.toLowerCase()}.png` ||
            e.name.slice(appDir.length).toLowerCase() === candidate.toLowerCase(),
        );
        if (found) {
          iconData = readZipEntry(fd, found, 16 * 1024 * 1024);
          break;
        }
      }
      if (!iconData) {
        const appIcons = pngEntries
          .filter((e) => /appicon/i.test(e.name))
          .sort((a, b) => b.uncompressedSize - a.uncompressedSize);
        if (appIcons[0]) iconData = readZipEntry(fd, appIcons[0], 16 * 1024 * 1024);
      }

      const missingFields: string[] = [];
      if (!bundleId) missingFields.push('bundleId');
      if (!version) missingFields.push('version');

      return {
        platform: 'ios',
        bundleId,
        name,
        version,
        buildNumber,
        minOsVersion,
        iconData,
        missingFields,
      };
    });
  } catch (err) {
    if (err instanceof CorruptPackageError) throw err;
    if (err instanceof CorruptZipError) throw new CorruptPackageError(err.message);
    throw new CorruptPackageError('IPA 解压或解析失败');
  }
}

function str(v: unknown): string | undefined {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number') return String(v);
  return undefined;
}

function collectIconNames(info: PlistDict): string[] {
  const names: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string') names.push(v);
    else if (Array.isArray(v)) v.forEach((x) => typeof x === 'string' && names.push(x));
  };
  add(info.CFBundleIconFiles);
  add(info.CFBundleIconName);
  const icons = info.CFBundleIcons as PlistDict | undefined;
  if (icons && typeof icons === 'object') {
    add(icons.CFBundlePrimaryIcon ? (icons.CFBundlePrimaryIcon as PlistDict).CFBundleIconName : undefined);
    add((icons.CFBundlePrimaryIcon as PlistDict | undefined)?.CFBundleIconFiles);
  }
  return names;
}
