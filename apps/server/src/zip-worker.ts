import { extractZipEntry, writeZipStore, type ZipDirEntry, type ZipEntrySpec } from './zip-store';

interface WriteMsg { id: string; op: 'write'; destPath: string; entries: ZipEntrySpec[] }
interface ExtractMsg { id: string; op: 'extract'; zipPath: string; jobs: { entry: ZipDirEntry; destPath: string }[] }
type WorkerMsg = WriteMsg | ExtractMsg;

const scope = globalThis as unknown as { onmessage: ((ev: MessageEvent<WorkerMsg>) => void) | null; postMessage: (msg: unknown) => void };

scope.onmessage = (ev) => {
  const msg = ev.data;
  try {
    if (msg.op === 'write') {
      writeZipStore(msg.destPath, msg.entries, (p) => scope.postMessage({ id: msg.id, type: 'progress', phase: 'archive', ...p }));
    } else {
      const totalBytes = msg.jobs.reduce((s, j) => s + j.entry.size, 0);
      let processedBytes = 0;
      for (const job of msg.jobs) {
        extractZipEntry(msg.zipPath, job.entry, job.destPath);
        processedBytes += job.entry.size;
        scope.postMessage({ id: msg.id, type: 'progress', phase: 'extract', processedBytes, totalBytes, entryName: job.entry.name });
      }
    }
    scope.postMessage({ id: msg.id, type: 'done' });
  } catch (err) {
    scope.postMessage({ id: msg.id, type: 'error', error: (err as Error).message || String(err) });
  }
};
