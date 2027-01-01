export * from './ipa';
export * from './zip';
export * from './apk';
export * from './macos';

import { extname } from 'node:path';
import { parseIpa, CorruptPackageError } from './ipa';
import { parseApk, ApkParseError } from './apk';
import { parseMacZip, parsePkg, inspectDmg, type MacPackageInfo } from './macos';
import type { AndroidPackageInfo } from './apk';

export type AnyPackageInfo = Omit<import('./ipa').ParsedPackage, 'platform'> & {
  platform: 'ios' | 'android' | 'macos';
  note?: string;
};

export class PackageFormatError extends Error {}

export function parsePackageFile(filePath: string, filename?: string): AnyPackageInfo {
  const ext = extname(filename || filePath).toLowerCase();
  try {
    if (ext === '.ipa') return parseIpa(filePath);
    if (ext === '.apk') return parseApk(filePath);
    if (ext === '.zip') {
      try {
        return parseIpa(filePath);
      } catch {
        try {
          return parseMacZip(filePath);
        } catch (e) {
          throw new PackageFormatError(`ZIP 中未找到有效的 IPA 或 macOS .app 结构: ${(e as Error).message}`);
        }
      }
    }
    if (ext === '.pkg') return parsePkg(filePath);
    if (ext === '.dmg') return inspectDmg(filePath);
    throw new PackageFormatError(`暂不支持的文件格式 ${ext}`);
  } catch (err) {
    if (err instanceof PackageFormatError) throw err;
    if (err instanceof CorruptPackageError || err instanceof ApkParseError) throw new PackageFormatError(err.message);
    throw new PackageFormatError((err as Error).message || '安装包损坏');
  }
}
