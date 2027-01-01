import type { Database } from 'bun:sqlite';
import { getLatestSelection, type BuildRow } from './dto';
import { compareBuildNumbers, compareVersions } from './versioning';

export interface SourceRow {
  id: string;
  slug: string;
  name: string;
  icon_url: string | null;
  description: string;
  enabled: number;
  is_global: number;
  created_at: string;
}

function fixedDownloadUrl(baseUrl: string, appId: string, version: string, buildNumber: string): string {
  return `${baseUrl}/download/${appId}/${encodeURIComponent(version)}/${encodeURIComponent(buildNumber)}`;
}

function absolute(baseUrl: string, path: string | null): string | undefined {
  if (!path) return undefined;
  return path.startsWith('http') ? path : `${baseUrl}${path}`;
}

function selectedBuildForMember(
  db: Database,
  appId: string,
  member?: { mode: string; pinned_build_id: string | null },
): { version: string; build: BuildRow } | null {
  if (!member || member.mode === 'latest') return getLatestSelection(db, appId);
  if (!member.pinned_build_id) return getLatestSelection(db, appId);
  const b = db.query("SELECT * FROM builds WHERE id = ? AND status = 'published'").get(member.pinned_build_id) as BuildRow | null;
  if (!b) return null;
  const v = db.query('SELECT version FROM versions WHERE id = ? AND app_id = ?').get(b.version_id, appId) as { version: string } | null;
  if (!v) return null;
  return { version: v.version, build: b };
}

function pickMembersForSource(db: Database, source: SourceRow): { appId: string; member?: { mode: string; pinned_build_id: string | null; sort_order: number } }[] {
  if (source.is_global) {
    const rows = db
      .query(
        `SELECT a.id AS app_id, COALESCE(m.mode, 'latest') AS mode, m.pinned_build_id, COALESCE(m.sort_order, 2147483647) AS sort_order
         FROM apps a LEFT JOIN source_members m ON m.app_id = a.id AND m.source_id = ?
         WHERE a.include_in_global_source = 1
         ORDER BY COALESCE(m.sort_order, 2147483647) ASC, a.updated_at DESC, a.id ASC`,
      )
      .all(source.id) as { app_id: string; mode: string; pinned_build_id: string | null; sort_order: number }[];
    return rows.map((r) => ({ appId: r.app_id, member: { mode: r.mode, pinned_build_id: r.pinned_build_id, sort_order: r.sort_order } }));
  }
  const rows = db
    .query('SELECT app_id, mode, pinned_build_id, sort_order FROM source_members WHERE source_id = ? ORDER BY sort_order ASC, app_id ASC')
    .all(source.id) as { app_id: string; mode: string; pinned_build_id: string | null; sort_order: number }[];
  return rows.map((r) => ({ appId: r.app_id, member: { mode: r.mode, pinned_build_id: r.pinned_build_id, sort_order: r.sort_order } }));
}

export function buildAltStoreJson(db: Database, source: SourceRow, baseUrl: string): Record<string, unknown> {
  const appsOut: Record<string, unknown>[] = [];
  for (const item of pickMembersForSource(db, source)) {
    const app = db.query('SELECT * FROM apps WHERE id = ?').get(item.appId) as
      | { id: string; platform: string; bundle_id: string; name: string; custom_name: string | null; icon_path: string | null; custom_icon_path: string | null; min_os_version: string | null; description: string }
      | null;
    if (!app || app.platform !== 'ios') continue;
    const sel = selectedBuildForMember(db, app.id, item.member);
    if (!sel) continue;
    const icon = app.custom_icon_path || app.icon_path;
    const iconUrl = absolute(baseUrl, icon ? `/icons/${icon.split('/').pop()}` : `/icons/default-ios.svg`);
    const entry: Record<string, unknown> = {
      version: sel.version,
      date: sel.build.created_at.slice(0, 10),
      localizedDescription: sel.build.changelog || app.description || '无更新日志',
      downloadURL: fixedDownloadUrl(baseUrl, app.id, sel.version, sel.build.build_number),
      size: sel.build.file_size,
      buildVersion: sel.build.original_build_number || sel.build.build_number,
    };
    if (app.min_os_version) entry.minOSVersion = app.min_os_version;
    appsOut.push({
      name: app.custom_name || app.name,
      bundleIdentifier: app.bundle_id,
      iconURL: iconUrl,
      localizedDescription: app.description || undefined,
      versions: [entry],
    });
  }
  return {
    name: source.name,
    identifier: `com.distly.source.${source.slug}`,
    iconURL: source.icon_url ? absolute(baseUrl, source.icon_url) : `${baseUrl}/icons/default-ios.svg`,
    apps: appsOut,
    news: [],
  };
}

export function buildDistlyJson(
  db: Database,
  source: SourceRow,
  baseUrl: string,
  platformFilter?: string | null,
): Record<string, unknown> {
  const allowed = platformFilter
    ? new Set(platformFilter.split(',').map((s) => s.trim()).filter(Boolean))
    : null;
  const appsOut: Record<string, unknown>[] = [];
  for (const item of pickMembersForSource(db, source)) {
    const app = db.query('SELECT * FROM apps WHERE id = ?').get(item.appId) as Record<string, unknown> | null;
    if (!app) continue;
    if (allowed && !allowed.has(String(app.platform))) continue;
    const sel = selectedBuildForMember(db, String(app.id), item.member);
    const icon = (app.custom_icon_path || app.icon_path) as string | null;
    appsOut.push({
      id: app.id,
      platform: app.platform,
      bundleId: app.bundle_id,
      name: app.custom_name || app.name,
      iconUrl: absolute(baseUrl, icon ? `/icons/${icon.split('/').pop()}` : `/icons/default-${String(app.platform)}.svg`),
      detailUrl: `${baseUrl}/apps/${String(app.id)}`,
      latest: sel
        ? {
            version: sel.version,
            buildNumber: sel.build.build_number,
            originalBuildNumber: sel.build.original_build_number,
            size: sel.build.file_size,
            sha256: sel.build.sha256,
            changelog: sel.build.changelog,
            downloadUrl: fixedDownloadUrl(baseUrl, String(app.id), sel.version, sel.build.build_number),
            updatedAt: sel.build.created_at,
          }
        : null,
    });
  }
  return { name: source.name, identifier: `distly:${source.slug}`, description: source.description, apps: appsOut };
}

export function resolveSource(db: Database, key: string): SourceRow | null {
  return (
    (db.query('SELECT * FROM sources WHERE slug = ?').get(key) as SourceRow | null) ||
    (db.query('SELECT * FROM sources WHERE id = ?').get(key) as SourceRow | null) ||
    null
  );
}
