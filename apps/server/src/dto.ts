import type { Database } from 'bun:sqlite';
import type { AppDetailDTO, AppSummary, BuildDTO, Platform } from '@distly/contracts';
import { compareBuildNumbers, compareVersions } from './versioning';

export interface AppRow {
  id: string;
  platform: Platform;
  bundle_id: string;
  name: string;
  custom_name: string | null;
  icon_path: string | null;
  custom_icon_path: string | null;
  min_os_version: string | null;
  description: string;
  homepage: string | null;
  source_url: string | null;
  is_favorite: number;
  is_pinned: number;
  include_in_global_source: number;
  settings_json: string;
  created_at: string;
  updated_at: string;
}

export interface BuildRow {
  id: string;
  version_id: string;
  build_number: string;
  original_build_number: string | null;
  changelog: string;
  sha256: string;
  file_size: number;
  original_filename: string;
  storage_id: string;
  storage_key: string;
  status: string;
  upload_token_name: string | null;
  locked: number;
  created_at: string;
}

export function makeLinks(appId: string, version: string, buildNumber: string) {
  const v = encodeURIComponent(version);
  const b = encodeURIComponent(buildNumber);
  return {
    detail: `/apps/${appId}`,
    download: `/download/${appId}/${v}/${b}`,
    versionDownload: `/download/${appId}/${v}`,
    latestDownload: `/download/${appId}/latest`,
  };
}

export function buildDto(row: BuildRow, version: string, appId: string, isAdmin = false): BuildDTO {
  const dto: BuildDTO = {
    id: row.id,
    buildNumber: row.build_number,
    originalBuildNumber: row.original_build_number,
    changelog: row.changelog,
    sha256: row.sha256,
    fileSize: row.file_size,
    originalFilename: row.original_filename,
    locked: Boolean(row.locked),
    status: row.status,
    createdAt: row.created_at,
    links: makeLinks(appId, version, row.build_number),
  };
  if (isAdmin) {
    dto.uploadTokenName = row.upload_token_name;
    dto.storageId = row.storage_id;
  }
  return dto;
}

export function getLatestSelection(
  db: Database,
  appId: string,
): { version: string; build: BuildRow } | null {
  const versions = db.query('SELECT id, version FROM versions WHERE app_id = ?').all(appId) as { id: string; version: string }[];
  const groups: { version: string; builds: BuildRow[] }[] = [];
  for (const v of versions) {
    const builds = db
      .query("SELECT * FROM builds WHERE version_id = ? AND status = 'published'")
      .all(v.id) as BuildRow[];
    if (builds.length) {
      builds.sort((a, b) => compareBuildNumbers(b.build_number, a.build_number) || b.created_at.localeCompare(a.created_at));
      groups.push({ version: v.version, builds });
    }
  }
  groups.sort((a, b) => compareVersions(b.version, a.version));
  if (!groups.length) return null;
  return { version: groups[0].version, build: groups[0].builds[0] };
}

export function appSummary(db: Database, row: AppRow): AppSummary {
  const latest = getLatestSelection(db, row.id);
  const icon = row.custom_icon_path || row.icon_path;
  return {
    id: row.id,
    platform: row.platform,
    bundleId: row.bundle_id,
    name: row.custom_name || row.name,
    customName: row.custom_name,
    iconUrl: icon ? `/icons/${encodeURIComponent(icon.split('/').pop()!)}` : `/icons/default-${row.platform}.svg`,
    minOsVersion: row.min_os_version,
    description: row.description,
    homepage: row.homepage,
    sourceUrl: row.source_url,
    isPinned: Boolean(row.is_pinned),
    includeInGlobalSource: Boolean(row.include_in_global_source),
    latestVersion: latest?.version ?? null,
    latestBuildNumber: latest?.build.build_number ?? null,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

export function appDetail(db: Database, row: AppRow, isAdmin = false): AppDetailDTO {
  const vRows = db.query('SELECT id, version FROM versions WHERE app_id = ?').all(row.id) as { id: string; version: string }[];
  const versions = vRows
    .map((v) => {
      const builds = (db.query(isAdmin ? "SELECT * FROM builds WHERE version_id = ? AND status IN ('published', 'pending')" : "SELECT * FROM builds WHERE version_id = ? AND status = 'published'").all(v.id) as BuildRow[])
        .sort((a, b) => compareBuildNumbers(b.build_number, a.build_number) || b.created_at.localeCompare(a.created_at))
        .map((b) => buildDto(b, v.version, row.id, isAdmin));
      return { id: v.id, version: v.version, builds };
    })
    .filter((v) => v.builds.length > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  return {
    app: appSummary(db, row),
    versions,
    settings: JSON.parse(row.settings_json || '{}'),
  };
}
