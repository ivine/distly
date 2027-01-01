import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Database } from 'bun:sqlite';
import type { Platform, UploadResult } from '@distly/contracts';
import type { AnyPackageInfo } from '@distly/parser';
import { HttpError, assertAppScope, assertNewAppAllowed, logOperation, type Principal } from './auth';
import { appSummary, buildDto, makeLinks, type AppRow } from './dto';
import { getSetting } from './db';
import { removePackageAsync, resolveUploadStorage, writePackageAsync, StorageUnavailableError } from './storage';
import { compareVersions, nextBuildNumber } from './versioning';
import { isMaintenance } from './maintenance';

export interface PublishFields {
  platform?: Platform;
  bundleId?: string;
  name?: string;
  version?: string;
  buildNumber?: string;
  changelog?: string;
  storageId?: string;
  autoIncrement?: boolean;
}

export interface PublishContext {
  tmpPath: string;
  originalFilename: string;
  fileSize: number;
  sha256: string;
  parsed: AnyPackageInfo | null;
  fields: PublishFields;
  principal: Principal;
  source: string;
  cleanupTemp?: boolean;
}

export interface FaultHooks {
  failStorageWrite?: () => boolean;
  failDbCommit?: () => boolean;
}

export function sanitizeFilename(name: string): string {
  return basename(name).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_') || 'package.bin';
}

function bumpAppTime(db: Database, appId: string, now: string) {
  db.query('UPDATE apps SET updated_at = ? WHERE id = ?').run(now, appId);
}

export async function publishPackage(db: Database, dataDir: string, ctx: PublishContext, faults?: FaultHooks): Promise<UploadResult> {
  if (isMaintenance(db)) throw new HttpError(503, 'storage_unavailable', '系统维护中，请稍后重试');
  const f = ctx.fields;
  const parsed = ctx.parsed;
  const platform = f.platform || parsed?.platform;
  const bundleId = (f.bundleId || parsed?.bundleId || '').trim();
  const version = (f.version || parsed?.version || '').trim();

  const missing: string[] = [];
  if (!platform) missing.push('platform');
  if (!bundleId) missing.push('bundleId');
  if (!version) missing.push('version');

  if (!platform || !bundleId || !version || !parsed) {
    if (!parsed) {
      throw new HttpError(400, 'corrupted_package', '安装包损坏，拒绝发布');
    }
    return createCompletionTask(db, dataDir, ctx, missing, { filename: ctx.originalFilename, platform, bundleId, name: f.name || parsed.name, version, buildNumber: f.buildNumber || parsed.buildNumber });
  }
  const plat: Platform = platform;

  if (!['ios', 'android', 'macos'].includes(platform)) {
    throw new HttpError(400, 'invalid_input', '不支持的平台');
  }

  const cleanup = () => {
    if (ctx.cleanupTemp !== false && existsSync(ctx.tmpPath)) {
      try {
        unlinkSync(ctx.tmpPath);
      } catch {}
    }
  };

  let appRow = db.query('SELECT * FROM apps WHERE platform = ? AND bundle_id = ?').get(plat, bundleId) as AppRow | null;
  if (appRow) {
    try {
      assertAppScope(ctx.principal, appRow.id);
    } catch (err) {
      cleanup();
      throw err;
    }
  } else {
    try {
      assertNewAppAllowed(ctx.principal);
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  const existingByHash = db
    .query('SELECT * FROM builds WHERE sha256 = ?')
    .get(ctx.sha256) as { id: string; version_id: string; build_number: string; status: string } | null;
  if (existingByHash) {
    const vRow = db.query('SELECT version, app_id FROM versions WHERE id = ?').get(existingByHash.version_id) as {
      version: string;
      app_id: string;
    };
    try {
      assertAppScope(ctx.principal, vRow.app_id);
    } catch (err) {
      cleanup();
      throw err;
    }
    const existingApp = db.query('SELECT * FROM apps WHERE id = ?').get(vRow.app_id) as AppRow;
    const fullBuild = db.query('SELECT * FROM builds WHERE id = ?').get(existingByHash.id) as never;
    cleanup();
    if (existingByHash.status === 'pending') {
      const b = fullBuild as Parameters<typeof buildDto>[0];
      return {
        status: 'pending',
        app: appSummary(db, existingApp),
        version: vRow.version,
        originalBuildNumber: b.original_build_number,
        buildNumber: b.build_number,
        autoIncremented: Boolean(b.original_build_number && b.original_build_number !== b.build_number),
        build: buildDto(fullBuild, vRow.version, vRow.app_id, ctx.principal.type === 'admin'),
        links: makeLinks(vRow.app_id, vRow.version, b.build_number),
      };
    }
    return {
      status: 'duplicate',
      skipped: true,
      app: appSummary(db, existingApp),
      version: vRow.version,
      buildNumber: existingByHash.build_number,
      build: buildDto(fullBuild, vRow.version, vRow.app_id, ctx.principal.type === 'admin'),
      links: makeLinks(vRow.app_id, vRow.version, existingByHash.build_number),
    };
  }

  const now = new Date().toISOString();
  const appId = appRow ? appRow.id : crypto.randomUUID();
  const isAdmin = ctx.principal.type === 'admin';
  const appAutoInc = appRow
    ? ((JSON.parse(appRow.settings_json || '{}').autoIncrement as boolean | undefined) ?? undefined)
    : undefined;
  const autoIncrement =
    isAdmin && f.autoIncrement !== undefined
      ? f.autoIncrement
      : (appAutoInc ?? Boolean(getSetting(db, 'autoIncrement')));

  const originalBuild = f.buildNumber || parsed?.buildNumber || null;
  const existingVersion = db
    .query('SELECT id FROM versions WHERE app_id = ? AND version = ?')
    .get(appId, version) as { id: string } | null;
  let requestedBuild = (f.buildNumber || parsed?.buildNumber || '').trim();
  const reserved = new Set(
    (db.query('SELECT build_number FROM deleted_builds WHERE app_id = ? AND version = ?').all(appId, version) as { build_number: string }[]).map(
      (r) => r.build_number,
    ),
  );

  const computeChosenBuild = (): { chosen: string; autoInc: boolean; versionId: string | null } => {
    if (existingVersion) {
      const rows = db.query('SELECT build_number FROM builds WHERE version_id = ?').all(existingVersion.id) as { build_number: string }[];
      const numbers = rows.map((r) => r.build_number);
      const base = requestedBuild || nextBuildNumber(numbers, reserved);
      if (numbers.includes(base) || reserved.has(base)) {
        if (!autoIncrement) return { chosen: '', autoInc: false, versionId: existingVersion.id };
        return { chosen: nextBuildNumber(numbers, reserved), autoInc: true, versionId: existingVersion.id };
      }
      return { chosen: base, autoInc: false, versionId: existingVersion.id };
    }
    return { chosen: requestedBuild || '1', autoInc: false, versionId: null };
  };

  const { chosen, autoInc, versionId: existingVid } = computeChosenBuild();
  if (!chosen) {
    cleanup();
    logOperation(db, 'upload.failed', { code: 'build_conflict', version, buildNumber: requestedBuild });
    throw new HttpError(409, 'build_conflict', `版本 ${version} 的构建号 ${requestedBuild} 已存在或已删除保留`);
  }

  const appSettingsJson = appRow ? appRow.settings_json : '{}';
  let target;
  try {
    target = resolveUploadStorage(db, dataDir, appSettingsJson, f.storageId, isAdmin);
  } catch (err) {
    cleanup();
    throw new HttpError(503, 'storage_unavailable', (err as Error).message);
  }

  const buildId = crypto.randomUUID();
  const safeName = sanitizeFilename(ctx.originalFilename);
  const storageKey = `${appId}/${version}/${buildId}/${safeName}`;
  if (faults?.failStorageWrite?.()) {
    cleanup();
    throw new HttpError(503, 'storage_unavailable', '模拟磁盘写入失败');
  }
  try {
    await writePackageAsync(target, storageKey, ctx.tmpPath);
  } catch (err) {
    cleanup();
    throw new HttpError(503, 'storage_unavailable', (err as Error).message);
  }

  let iconFilename: string | null = null;
  if (parsed?.iconData) {
    const iconDir = join(dataDir, 'icons');
    mkdirSync(iconDir, { recursive: true });
    iconFilename = `${appId}.png`;
    writeFileSync(join(iconDir, iconFilename), parsed.iconData);
  }

  const tokenId = ctx.principal.type === 'uploader' ? ctx.principal.tokenId : null;
  const tokenName = ctx.principal.type === 'uploader' ? ctx.principal.tokenName : null;
  const changelog = f.changelog ?? '';
  const autoPublish = Boolean(getSetting(db, 'autoPublish'));
  const buildStatus = autoPublish ? 'published' : 'pending';

  try {
    const commit = db.transaction(() => {
      if (faults?.failDbCommit?.()) throw new Error('模拟数据库提交失败');
      if (!appRow) {
        db.query(
          `INSERT INTO apps (id, platform, bundle_id, name, icon_path, min_os_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(appId, plat, bundleId, f.name || parsed?.name || safeName, iconFilename, parsed?.minOsVersion || null, now, now);
      } else {
        db.query(
          `UPDATE apps SET name = COALESCE(?, name), min_os_version = COALESCE(?, min_os_version),
           icon_path = COALESCE(?, icon_path), updated_at = ? WHERE id = ?`,
        ).run(appRow.custom_name ? null : f.name || parsed?.name || null, parsed?.minOsVersion || null, iconFilename, now, appId);
      }
      const vid = existingVid || crypto.randomUUID();
      db.query('INSERT OR IGNORE INTO versions (id, app_id, version, created_at) VALUES (?, ?, ?, ?)').run(vid, appId, version, now);
      const realV = db.query('SELECT id FROM versions WHERE app_id = ? AND version = ?').get(appId, version) as { id: string };
      db.query(
        `INSERT INTO builds (id, version_id, build_number, original_build_number, changelog, sha256, file_size, original_filename, storage_id, storage_key, status, source, upload_token_id, upload_token_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        buildId,
        realV.id,
        chosen,
        originalBuild,
        changelog,
        ctx.sha256,
        ctx.fileSize,
        ctx.originalFilename,
        target.id,
        storageKey,
        buildStatus,
        ctx.source,
        tokenId,
        tokenName,
        now,
      );
    });
    commit();
  } catch (err) {
    try {
      await removePackageAsync(target, storageKey);
    } catch {}
    if (iconFilename && !appRow) {
      try {
        unlinkSync(join(dataDir, 'icons', iconFilename));
      } catch {}
    }
    cleanup();
    const msg = (err as Error).message || '';
    logOperation(db, 'upload.failed', { code: msg.includes('UNIQUE') ? 'build_conflict' : 'storage_unavailable', message: msg });
    if (msg.includes('UNIQUE') && msg.includes('builds')) {
      const dup = db.query('SELECT id FROM builds WHERE sha256 = ?').get(ctx.sha256);
      if (dup) return publishDuplicateRetry(db, ctx.sha256, appId, version, ctx.principal);
      throw new HttpError(409, 'build_conflict', '并发构建号冲突，请重试');
    }
    throw new HttpError(500, 'storage_unavailable', `归档事务失败，已回滚且未发布: ${msg}`);
  }

  cleanup();
  logOperation(db, autoPublish ? 'upload.success' : 'upload.pending', { appId, version, buildNumber: chosen, autoIncremented: autoInc });
  const freshApp = db.query('SELECT * FROM apps WHERE id = ?').get(appId) as AppRow;
  const buildRow = db.query('SELECT * FROM builds WHERE id = ?').get(buildId) as never;
  return {
    status: autoPublish ? 'published' : 'pending',
    app: appSummary(db, freshApp),
    version,
    originalBuildNumber: originalBuild,
    buildNumber: chosen,
    autoIncremented: autoInc,
    build: buildDto(buildRow, version, appId, isAdmin),
    links: makeLinks(appId, version, chosen),
  };
}

function publishDuplicateRetry(
  db: Database,
  sha: string,
  appId: string,
  version: string,
  principal: Principal,
): UploadResult {
  const b = db.query('SELECT * FROM builds WHERE sha256 = ?').get(sha) as never as Parameters<typeof buildDto>[0];
  const a = db.query('SELECT * FROM apps WHERE id = ?').get(appId) as AppRow;
  return {
    status: 'duplicate',
    skipped: true,
    app: appSummary(db, a),
    version,
    buildNumber: b.build_number,
    build: buildDto(b, version, appId, principal.type === 'admin'),
    links: makeLinks(appId, version, b.build_number),
  };
}

function createCompletionTask(
  db: Database,
  dataDir: string,
  ctx: PublishContext,
  missingFields: string[],
  prefill: Record<string, unknown>,
): UploadResult {
  assertNewAppAllowedForTask(ctx.principal);
  const taskId = crypto.randomUUID();
  const uploadDir = join(dataDir, 'uploads');
  mkdirSync(uploadDir, { recursive: true });
  const dest = join(uploadDir, `${taskId}${extname(ctx.originalFilename) || '.ipa'}`);
  renameSync(ctx.tmpPath, dest);
  const now = Date.now();
  const expires = new Date(now + Number(getSetting(db, 'uploadRetentionHours') || 24) * 3600 * 1000).toISOString();
  db.query(
    `INSERT INTO upload_tasks (id, token_id, token_name, original_filename, temp_path, total_size, status, missing_fields_json, prefill_json, changelog, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'needs_completion', ?, ?, ?, ?, ?)`,
  ).run(
    taskId,
    ctx.principal.type === 'uploader' ? ctx.principal.tokenId : null,
    ctx.principal.type === 'uploader' ? ctx.principal.tokenName : null,
    ctx.originalFilename,
    dest,
    ctx.fileSize,
    JSON.stringify(missingFields),
    JSON.stringify(prefill),
    ctx.fields.changelog || '',
    new Date(now).toISOString(),
    expires,
  );
  return {
    status: 'needs_completion',
    taskId,
    missingFields,
    prefill: prefill as UploadResult extends infer T ? T extends { prefill: infer P } ? P : never : never,
  };
}

function assertNewAppAllowedForTask(p: Principal) {
  if (p.type === 'guest') throw new HttpError(401, 'unauthorized', '请先登录');
}
