import { z } from 'zod';

export const PlatformSchema = z.enum(['ios', 'android', 'macos']);
export type Platform = z.infer<typeof PlatformSchema>;

export const UploadErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'app_scope_denied',
  'file_too_large',
  'corrupted_package',
  'build_conflict',
  'storage_unavailable',
  'invalid_input',
]);
export type UploadErrorCode = z.infer<typeof UploadErrorCodeSchema>;

export interface BuildLinks {
  detail: string;
  download: string;
  versionDownload: string;
  latestDownload: string;
}

export interface AppSummary {
  id: string;
  platform: Platform;
  bundleId: string;
  name: string;
  customName: string | null;
  iconUrl: string | null;
  minOsVersion: string | null;
  description: string;
  homepage: string | null;
  sourceUrl: string | null;
  isPinned: boolean;
  includeInGlobalSource: boolean;
  latestVersion: string | null;
  latestBuildNumber: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface BuildDTO {
  id: string;
  buildNumber: string;
  originalBuildNumber: string | null;
  changelog: string;
  sha256: string;
  fileSize: number;
  originalFilename: string;
  locked: boolean;
  status?: string;
  createdAt: string;
  uploadTokenName?: string | null;
  storageId?: string;
  links: BuildLinks;
}

export interface VersionGroupDTO {
  id?: string;
  version: string;
  builds: BuildDTO[];
}

export interface AppDetailDTO {
  app: AppSummary;
  versions: VersionGroupDTO[];
  settings: Record<string, unknown>;
}

export interface PublishedPayload {
  app: AppSummary;
  version: string;
  originalBuildNumber: string | null;
  buildNumber: string;
  autoIncremented: boolean;
  build: BuildDTO;
  links: BuildLinks;
}

export type UploadResult =
  | ({ status: 'published' } & PublishedPayload)
  | ({ status: 'pending' } & PublishedPayload)
  | {
      status: 'duplicate';
      skipped: true;
      app: AppSummary;
      version: string;
      buildNumber: string;
      build: BuildDTO;
      links: BuildLinks;
    }
  | {
      status: 'needs_completion';
      taskId: string;
      missingFields: string[];
      prefill: {
        filename: string;
        platform?: Platform;
        bundleId?: string;
        name?: string;
        version?: string;
        buildNumber?: string;
      };
    }
  | {
      status: 'failed';
      code: UploadErrorCode;
      message: string;
    };

export const LoginSchema = z.object({
  token: z.string().min(1),
  remember: z.boolean().optional().default(true),
});

export const CreateUploadTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  note: z.string().max(500).optional().default(''),
  appIds: z.array(z.string().min(1)).nullable().optional().default(null),
  expiresAt: z.string().datetime().nullable().optional().default(null),
});

export const UpdateUploadTokenSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  note: z.string().max(500).optional(),
  appIds: z.array(z.string().min(1)).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  disabled: z.boolean().optional(),
});

export const CompleteUploadSchema = z.object({
  platform: PlatformSchema.optional(),
  bundleId: z.string().trim().min(1).optional(),
  name: z.string().trim().max(200).optional(),
  version: z.string().trim().min(1).max(100).optional(),
  buildNumber: z.string().trim().min(1).max(100).optional(),
  changelog: z.string().max(20000).optional(),
});

export const CreateSourceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
  iconUrl: z.string().optional(),
  description: z.string().max(500).optional().default(''),
});

export const UpdateSourceMemberSchema = z.object({
  appId: z.string().min(1),
  mode: z.enum(['latest', 'pinned']),
  pinnedBuildId: z.string().min(1).optional(),
  sortOrder: z.number().int().optional(),
});
