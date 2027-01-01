import type { Database } from 'bun:sqlite';
import { getAllSettings } from './db';
import { computeCleanupPlan, executeCleanupPlan } from './cleanup';
import { sweepExpiredUploads } from './chunked';
import { createConfiguredBackup } from './backup';
import { isMaintenance, runTrackedWrite } from './maintenance';

export interface ScheduleState {
  lastAutoDay: string;
  lastBackupKey: string;
}

export interface ScheduleRunOptions {
  now?: Date;
  secretKeyEnv?: string;
  state?: ScheduleState;
}

export function createScheduleState(): ScheduleState {
  return { lastAutoDay: '', lastBackupKey: '' };
}

export async function runScheduledTasks(db: Database, dataDir: string, opts: ScheduleRunOptions = {}): Promise<{ cleanupRan: boolean; backupCreated: string | null; backupError: string | null; skippedMaintenance?: boolean }> {
  if (isMaintenance(db)) return { cleanupRan: false, backupCreated: null, backupError: null, skippedMaintenance: true };
  return runTrackedWrite(db, () => runScheduledTasksTracked(db, dataDir, opts));
}

async function runScheduledTasksTracked(db: Database, dataDir: string, opts: ScheduleRunOptions) {
  if (isMaintenance(db)) return { cleanupRan: false, backupCreated: null, backupError: null, skippedMaintenance: true };
  const state = opts.state || createScheduleState();
  const now = opts.now || new Date();
  const days = Number(getAllSettings(db).logRetentionDays || 30);
  const cutoff = new Date(now.getTime() - days * 86400 * 1000).toISOString();
  db.query('DELETE FROM operation_logs WHERE created_at < ?').run(cutoff);
  sweepExpiredUploads(db, dataDir);

  const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const settings = getAllSettings(db);
  let cleanupRan = false;
  let backupCreated: string | null = null;
  let backupError: string | null = null;

  if (now.getHours() === 3 && state.lastAutoDay !== dayKey && settings.cleanupEnabled) {
    state.lastAutoDay = dayKey;
    await executeCleanupPlan(db, dataDir, opts.secretKeyEnv, computeCleanupPlan(db, { onlyEnabled: true }));
    cleanupRan = true;
  }

  const backupTime = String(settings.backupTime || '02:00');
  const backupKey = `${dayKey} ${hm}`;
  if (settings.backupEnabled && hm === backupTime && state.lastBackupKey !== backupKey) {
    state.lastBackupKey = backupKey;
    try {
      const rec = await createConfiguredBackup(db, dataDir, settings.backupType === 'full' ? 'full' : 'light', {
        envKey: opts.secretKeyEnv,
        origin: 'auto',
      });
      backupCreated = rec.id;
    } catch (err) {
      backupError = (err as Error).message;
      console.error('自动备份失败:', backupError);
    }
  }
  return { cleanupRan, backupCreated, backupError, skippedMaintenance: false };
}

export function startScheduler(
  db: Database,
  dataDir: string,
  opts: { intervalMs?: number; secretKeyEnv?: string; nowFn?: () => Date } = {},
) {
  const state = createScheduleState();
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runScheduledTasks(db, dataDir, {
      now: opts.nowFn ? opts.nowFn() : new Date(),
      secretKeyEnv: opts.secretKeyEnv,
      state,
    }).catch((err) => console.error('定时任务失败:', err)).finally(() => { running = false; });
  }, opts.intervalMs || 60_000);
  timer.unref();
  return {
    state,
    stop: () => clearInterval(timer),
  };
}
