import type { AppDetailDTO, AppSummary, BuildDTO, UploadResult } from '@distly/contracts';

export type { AppDetailDTO, AppSummary, BuildDTO, UploadResult };

export interface SourceInfo {
  id: string;
  slug: string;
  name: string;
  iconUrl: string | null;
  description: string;
  enabled: boolean;
  isGlobal: boolean;
  urls: { altstore: string; distly: string };
}

export interface UploadOptions {
  changelog?: string;
}

export interface UploadTaskItem {
  id: string;
  filename: string;
  progress: number;
  speedBps: number;
  etaSeconds?: number | null;
  status: 'uploading' | 'done' | 'duplicate' | 'pending' | 'needs_completion' | 'failed' | 'cancelled';
  message?: string;
  result?: UploadResult;
  file: File;
  taskId?: string;
  chunkSessionId?: string;
  chunkSize?: number;
  missingFields?: string[];
  options?: UploadOptions;
}
