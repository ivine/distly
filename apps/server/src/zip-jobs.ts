import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import type { ZipDirEntry, ZipEntrySpec, ZipProgress } from './zip-store';

export type ZipJobProgress = ZipProgress & { phase: 'archive' | 'extract' | 'verify' };

let workerOverrideForTests: string | null = null;
export function setZipWorkerPathForTests(path: string | null) {
  workerOverrideForTests = path;
}

function workerPath(): string {
  if (process.env.DISTLY_ZIP_WORKER_PATH) return process.env.DISTLY_ZIP_WORKER_PATH;
  if (workerOverrideForTests) return workerOverrideForTests;
  const name = import.meta.url.endsWith('.ts') ? 'zip-worker.ts' : 'zip-worker.js';
  return fileURLToPath(new URL(`./${name}`, import.meta.url));
}

function runWorker<T>(buildMsg: (id: string) => Record<string, unknown>, onProgress?: (p: ZipJobProgress) => void, timeoutMs = 30 * 60_000): Promise<T> {
  const wp = workerPath();
  if (!existsSync(wp)) return Promise.reject(new Error(`ZIP Worker 文件不存在: ${wp}`));
  return new Promise<T>((resolve, reject) => {
    const id = crypto.randomUUID();
    const worker = new Worker(wp);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('ZIP 后台任务超时'))), timeoutMs);
    worker.addEventListener('message', (ev: MessageEvent) => {
      const data = ev.data as { id?: string; type?: string; error?: string } & ZipJobProgress;
      if (!data || data.id !== id) return;
      if (data.type === 'progress') onProgress?.(data);
      else if (data.type === 'done') finish(() => resolve(undefined as T));
      else if (data.type === 'error') finish(() => reject(new Error(data.error || 'ZIP 后台任务失败')));
    });
    worker.addEventListener('error', (ev: ErrorEvent) => {
      finish(() => reject(new Error(`ZIP Worker 异常: ${ev.message || 'worker error'}`)));
    });
    worker.postMessage({ ...buildMsg(id), id });
  });
}

export function writeZipStoreInWorker(destPath: string, entries: ZipEntrySpec[], onProgress?: (p: ZipJobProgress) => void): Promise<void> {
  return runWorker<void>((id) => ({ op: 'write', destPath, entries }), onProgress);
}

export function extractZipEntriesInWorker(
  zipPath: string,
  jobs: { entry: ZipDirEntry; destPath: string }[],
  onProgress?: (p: ZipJobProgress) => void,
): Promise<void> {
  return runWorker<void>((id) => ({ op: 'extract', zipPath, jobs }), onProgress);
}
