import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { UploadOptions, UploadResult, UploadTaskItem } from './types';

interface AuthState {
  role: string;
  ready: boolean;
  tokenName?: string;
}

interface CtxValue {
  auth: AuthState;
  refreshAuth: () => Promise<void>;
  login: (token: string, remember: boolean) => Promise<void>;
  logout: () => Promise<void>;
  health: { name: string; version: string; ok: boolean } | null;
  tasks: UploadTaskItem[];
  enqueueFiles: (files: File[], options?: UploadOptions) => void;
  cancelTask: (id: string) => void;
  retryTask: (id: string) => void;
  retryAllFailed: () => void;
  completeUpload: (id: string, fields: Record<string, string>) => Promise<void>;
  dismissTask: (id: string) => void;
}

const AppCtx = createContext<CtxValue | null>(null);

export function useApp(): CtxValue {
  const v = useContext(AppCtx);
  if (!v) throw new Error('useApp must be used inside AppProvider');
  return v;
}

class CancelledError extends Error {}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [auth, setAuth] = useState<AuthState>({ role: 'guest', ready: false });
  const [health, setHealth] = useState<{ name: string; version: string; ok: boolean } | null>(null);
  const [tasks, setTasks] = useState<UploadTaskItem[]>([]);
  const tasksRef = useRef<UploadTaskItem[]>([]);
  const activeCount = useRef(0);
  const queueRef = useRef<string[]>([]);
  const cancelledRef = useRef<Set<string>>(new Set());
  const xhrsRef = useRef<Map<string, XMLHttpRequest>>(new Map());
  const concurrencyRef = useRef(3);

  tasksRef.current = tasks;
  const roleRef = useRef(auth.role);
  roleRef.current = auth.role;

  useEffect(() => {
    if (auth.ready && auth.role === 'guest') {
      for (const xhr of xhrsRef.current.values()) xhr.abort();
      xhrsRef.current.clear();
      queueRef.current = [];
      cancelledRef.current.clear();
      tasksRef.current = [];
      setTasks([]);
    }
  }, [auth.ready, auth.role]);

  const refreshAuth = useCallback(async () => {
    try {
      const me = await api<{ role: string; tokenName?: string }>('/api/auth/me');
      setAuth({ role: me.role, ready: true, tokenName: me.tokenName });
    } catch {
      setAuth({ role: 'guest', ready: true });
    }
  }, []);

  useEffect(() => {
    refreshAuth();
    api<{ concurrency: number; theme?: string }>('/api/upload-config')
      .then((cfg) => {
        concurrencyRef.current = cfg.concurrency || 3;
        if (cfg.theme && cfg.theme !== 'system') document.documentElement.dataset.theme = cfg.theme;
      })
      .catch(() => {});
    api<{ ok: boolean; name: string; version: string }>('/api/health')
      .then((h) => setHealth({ name: h.name, version: h.version, ok: h.ok }))
      .catch(() => setHealth(null));
  }, [refreshAuth]);

  const login = useCallback(
    async (token: string, remember: boolean) => {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ token, remember }),
      });
      await refreshAuth();
    },
    [refreshAuth],
  );

  const logout = useCallback(async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } finally {
      await refreshAuth();
    }
  }, [refreshAuth]);

  const updateTask = useCallback((id: string, patch: Partial<UploadTaskItem>) => {
    setTasks((prev) => {
      const next = prev.map((t) => (t.id === id ? { ...t, ...patch } : t));
      tasksRef.current = next;
      return next;
    });
  }, []);

  const applyResult = useCallback(
    (id: string, body: UploadResult) => {
      if (body.status === 'published') {
        updateTask(id, { progress: 100, speedBps: 0, etaSeconds: 0, status: 'done', result: body, message: undefined });
      } else if (body.status === 'pending') {
        updateTask(id, { progress: 100, speedBps: 0, etaSeconds: 0, status: 'pending', result: body, message: '已归档，等待管理员手动发布' });
      } else if (body.status === 'duplicate') {
        updateTask(id, { progress: 100, speedBps: 0, status: 'duplicate', result: body, message: '相同文件已存在，已跳过' });
      } else if (body.status === 'needs_completion') {
        updateTask(id, { status: 'needs_completion', taskId: body.taskId, missingFields: body.missingFields, result: body });
      }
      qc.invalidateQueries({ queryKey: ['apps'] });
    },
    [qc, updateTask],
  );

  const createSession = useCallback(async (item: UploadTaskItem): Promise<{ id: string; chunkSize: number }> => {
    const res = await api<{ taskId: string; chunkSize: number }>('/api/uploads/chunked', {
      method: 'POST',
      body: JSON.stringify({ filename: item.file.name, totalSize: item.file.size }),
    });
    return { id: res.taskId, chunkSize: res.chunkSize };
  }, []);

  const putPart = useCallback(
    (taskId: string, sessionId: string, index: number, blob: Blob, onProgress: (loaded: number) => void) =>
      new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhrsRef.current.set(taskId, xhr);
        xhr.open('PUT', `/api/uploads/chunked/${sessionId}/parts/${index}`);
        xhr.withCredentials = false;
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded);
        };
        xhr.onload = () => {
          xhrsRef.current.delete(taskId);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else {
            let msg = `分片 ${index} 上传失败 (${xhr.status})`;
            try { msg = JSON.parse(xhr.responseText).message || msg; } catch {}
            reject(new Error(msg));
          }
        };
        xhr.onerror = () => {
          xhrsRef.current.delete(taskId);
          reject(new Error('网络中断或连接失败，已保留断点，可点击重试续传'));
        };
        xhr.onabort = () => {
          xhrsRef.current.delete(taskId);
          reject(new CancelledError());
        };
        xhr.send(blob);
      }),
    [],
  );

  const startUpload = useCallback(
    async (item: UploadTaskItem) => {
      activeCount.current += 1;
      cancelledRef.current.delete(item.id);
      let sessionId = item.chunkSessionId || '';
      let chunkSize = item.chunkSize || 10 * 1024 * 1024;
      const runStart = Date.now();
      let uploadedThisRun = 0;
      try {
        if (!sessionId) {
          const s = await createSession(item);
          sessionId = s.id;
          chunkSize = s.chunkSize;
          updateTask(item.id, { chunkSessionId: sessionId, chunkSize });
        }
        if (cancelledRef.current.has(item.id)) throw new CancelledError();

        let info: { status: string; missing: number[]; result?: UploadResult } | null = null;
        try {
          info = await api(`/api/uploads/chunked/${sessionId}`);
        } catch (e) {
          if ((e as { status?: number }).status === 404 || (e as { status?: number }).status === 410) {
            const s = await createSession(item);
            sessionId = s.id;
            chunkSize = s.chunkSize;
            updateTask(item.id, { chunkSessionId: sessionId, chunkSize });
            info = await api(`/api/uploads/chunked/${sessionId}`);
          } else throw e;
        }

        const infoData = info!;
        if (infoData.result) {
          applyResult(item.id, infoData.result);
          return;
        }

        const totalParts = Math.max(1, Math.ceil(item.file.size / chunkSize));
        const missingSet = new Set(infoData.missing || Array.from({ length: totalParts }, (_, i) => i));
        const partSize = (idx: number) => (idx === totalParts - 1 ? item.file.size - idx * chunkSize : chunkSize);
        let completedBytes = 0;
        for (let i = 0; i < totalParts; i++) if (!missingSet.has(i)) completedBytes += partSize(i);

        for (let i = 0; i < totalParts; i++) {
          if (!missingSet.has(i)) continue;
          if (cancelledRef.current.has(item.id)) throw new CancelledError();
          const blob = item.file.slice(i * chunkSize, (i + 1) * chunkSize);
          const baseBytes = completedBytes;
          await putPart(item.id, sessionId, i, blob, (loaded) => {
            const done = baseBytes + loaded;
            const elapsed = Math.max(0.5, (Date.now() - runStart) / 1000);
            const speed = uploadedThisRun / elapsed;
            const totalDone = Math.min(item.file.size, done);
            const eta = speed > 0 ? Math.max(0, (item.file.size - totalDone) / speed) : null;
            updateTask(item.id, {
              progress: Math.min(99, Math.round((done / Math.max(1, item.file.size)) * 100)),
              speedBps: speed,
              etaSeconds: eta,
            });
          });
          completedBytes += partSize(i);
          uploadedThisRun += partSize(i);
        }

        updateTask(item.id, { progress: 100, speedBps: 0, message: '正在合并与解析安装包…' });
        const body = await api<UploadResult>(`/api/uploads/chunked/${sessionId}/complete`, {
          method: 'POST',
          body: JSON.stringify({ changelog: item.options?.changelog }),
        });
        applyResult(item.id, body);
      } catch (err) {
        if (err instanceof CancelledError || cancelledRef.current.has(item.id)) {
          updateTask(item.id, { status: 'cancelled', message: '已取消，分片临时数据已清理' });
        } else {
          updateTask(item.id, { status: 'failed', speedBps: 0, etaSeconds: null, message: (err as Error).message || '上传失败' });
        }
      } finally {
        xhrsRef.current.delete(item.id);
        activeCount.current -= 1;
        pumpRef.current();
      }
    },
    [applyResult, createSession, putPart, updateTask],
  );

  const pump = useCallback(() => {
    while (activeCount.current < concurrencyRef.current && queueRef.current.length > 0) {
      const id = queueRef.current.shift()!;
      const item = tasksRef.current.find((t) => t.id === id);
      if (item && item.status === 'uploading' && !cancelledRef.current.has(id)) void startUpload(item);
    }
  }, [startUpload]);
  const pumpRef = useRef(pump);
  pumpRef.current = pump;

  const enqueueFiles = useCallback((files: File[], options?: UploadOptions) => {
    if (roleRef.current === 'guest' || !files.length) return;
    const newItems: UploadTaskItem[] = files.map((file) => ({
      id: crypto.randomUUID(),
      filename: file.name,
      progress: 0,
      speedBps: 0,
      status: 'uploading',
      file,
      options,
    }));
    setTasks((prev) => {
      tasksRef.current = [...newItems, ...prev];
      return tasksRef.current;
    });
    queueRef.current.push(...newItems.map((i) => i.id));
    setTimeout(() => pumpRef.current(), 0);
  }, []);

  const cancelTask = useCallback(
    (id: string) => {
      const item = tasksRef.current.find((t) => t.id === id);
      cancelledRef.current.add(id);
      queueRef.current = queueRef.current.filter((q) => q !== id);
      const xhr = xhrsRef.current.get(id);
      if (xhr) xhr.abort();
      updateTask(id, { status: 'cancelled', speedBps: 0, etaSeconds: null, message: '正在取消并清理临时分片…' });
      if (item?.taskId && item.status === 'needs_completion') {
        api(`/api/uploads/${item.taskId}`, { method: 'DELETE' }).catch(() => {});
      } else if (item?.chunkSessionId) {
        api(`/api/uploads/chunked/${item.chunkSessionId}`, { method: 'DELETE' })
          .then(() => updateTask(id, { message: '已取消' }))
          .catch(() => updateTask(id, { message: '已取消（服务端任务稍后自动回收）' }));
      } else {
        updateTask(id, { message: '已取消' });
      }
    },
    [updateTask],
  );

  const retryTask = useCallback(
    (id: string) => {
      const item = tasksRef.current.find((t) => t.id === id);
      if (!item) return;
      cancelledRef.current.delete(id);
      if (item.taskId && item.status === 'needs_completion') return;
      updateTask(id, { status: 'uploading', message: '继续上传缺失分片…' });
      queueRef.current.push(id);
      setTimeout(() => pumpRef.current(), 0);
    },
    [updateTask],
  );

  const retryAllFailed = useCallback(() => {
    const failedIds = tasksRef.current.filter((t) => t.status === 'failed' || t.status === 'cancelled').map((t) => t.id);
    for (const id of failedIds) cancelledRef.current.delete(id);
    setTasks((prev) => {
      const next = prev.map((t) => (t.status === 'failed' || t.status === 'cancelled' ? { ...t, status: 'uploading' as const, message: undefined } : t));
      tasksRef.current = next;
      return next;
    });
    queueRef.current.push(...failedIds);
    setTimeout(() => pumpRef.current(), 0);
  }, []);

  const completeUpload = useCallback(
    async (id: string, fields: Record<string, string>) => {
      const item = tasksRef.current.find((t) => t.id === id);
      if (!item?.taskId) return;
      try {
        const body = await api<UploadResult>(`/api/uploads/${item.taskId}/complete`, {
          method: 'POST',
          body: JSON.stringify(fields),
        });
        applyResult(id, body);
      } catch (err) {
        updateTask(id, { message: (err as Error).message });
      }
    },
    [applyResult, updateTask],
  );

  const dismissTask = useCallback(
    (id: string) => {
      const item = tasksRef.current.find((t) => t.id === id);
      if (item?.status === 'uploading') cancelTask(id);
      setTasks((prev) => {
        const next = prev.filter((t) => t.id !== id);
        tasksRef.current = next;
        return next;
      });
    },
    [cancelTask],
  );

  return (
    <AppCtx.Provider
      value={{ auth, refreshAuth, login, logout, health, tasks, enqueueFiles, cancelTask, retryTask, retryAllFailed, completeUpload, dismissTask }}
    >
      {children}
    </AppCtx.Provider>
  );
}
