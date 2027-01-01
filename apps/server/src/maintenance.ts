import type { Database } from 'bun:sqlite';
import { getKv, setKv } from './db';
import { HttpError } from './auth';

interface MaintenanceState {
  active: boolean;
  pendingWrites: number;
  waiters: (() => void)[];
}

const states = new WeakMap<Database, MaintenanceState>();

function stateFor(db: Database): MaintenanceState {
  let s = states.get(db);
  if (!s) {
    s = { active: false, pendingWrites: 0, waiters: [] };
    states.set(db, s);
  }
  return s;
}

export function resetMaintenanceOnStartup(db: Database): void {
  const s = stateFor(db);
  if (s.active) return;
  s.active = false;
  if (getKv(db, 'maintenance_mode') === '1') setKv(db, 'maintenance_mode', '0');
}

export function isMaintenance(db: Database): boolean {
  const s = stateFor(db);
  return s.active || getKv(db, 'maintenance_mode') === '1';
}

export async function runTrackedWrite<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  const s = stateFor(db);
  s.pendingWrites++;
  try {
    return await fn();
  } finally {
    s.pendingWrites--;
    if (s.pendingWrites === 0) {
      const ws = s.waiters.splice(0);
      for (const w of ws) w();
    }
  }
}

export async function beginMaintenance(db: Database, opts: { waitTimeoutMs?: number } = {}): Promise<() => void> {
  const s = stateFor(db);
  if (s.active) throw new HttpError(409, 'maintenance', '已有恢复维护任务正在进行中，拒绝并发恢复');
  s.active = true;
  const timeoutMs = opts.waitTimeoutMs ?? 60_000;
  try {
    setKv(db, 'maintenance_mode', '1');
    if (s.pendingWrites > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve) => s.waiters.push(resolve)),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('等待进行中的写请求结束超时')), timeoutMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  } catch (err) {
    s.active = false;
    try { setKv(db, 'maintenance_mode', '0'); } catch {}
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    s.active = false;
    setKv(db, 'maintenance_mode', '0');
  };
}
