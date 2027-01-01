import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { X, Copy, QrCode, Download, ChevronDown, ChevronUp } from 'lucide-react';
import { toast } from 'sonner';
import { useApp } from './contexts';
import { Button, Dialog } from './components/ui/primitives';
import type { UploadTaskItem } from './types';

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(sec?: number | null): string {
  if (sec === undefined || sec === null || !Number.isFinite(sec)) return '估算中';
  if (sec < 1) return '即将完成';
  if (sec < 60) return `约 ${Math.ceil(sec)} 秒`;
  return `约 ${Math.floor(sec / 60)} 分 ${Math.ceil(sec % 60)} 秒`;
}

export function CopyBtn({ text, label = '复制' }: { text: string; label?: string }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast.success('已复制到剪贴板');
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          toast.success('已复制');
        }
      }}
    >
      <Copy size={12} /> {label}
    </Button>
  );
}

export function QrModal({ title, url, onClose }: { title: string; url: string; onClose: () => void }) {
  const [dataUrl, setDataUrl] = useState('');
  useEffect(() => {
    QRCode.toDataURL(url, { width: 240, margin: 1 }).then(setDataUrl).catch(() => setDataUrl(''));
  }, [url]);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }} title={title}>
      <div className="flex flex-col items-center gap-3 text-center">
        {dataUrl ? <img src={dataUrl} alt={title} width={240} height={240} /> : <p>生成中…</p>}
        <p className="muted break-all text-xs">{url}</p>
      </div>
    </Dialog>
  );
}

const STATUS_LABEL: Record<UploadTaskItem['status'], string> = {
  uploading: '上传中',
  done: '已发布',
  pending: '待发布',
  duplicate: '重复跳过',
  needs_completion: '待补全',
  failed: '失败',
  cancelled: '已取消',
};

function TaskRow({ t }: { t: UploadTaskItem }) {
  const { cancelTask, retryTask, completeUpload, dismissTask } = useApp();
  const [fill, setFill] = useState<Record<string, string>>({});
  const [qr, setQr] = useState<string | null>(null);
  const r = t.result;
  const appId = r && 'app' in r ? r.app.id : undefined;
  const detailUrl = appId ? `${location.origin}/apps/${appId}` : '';

  return (
    <div className="task-row">
      <div className="task-top">
        <span className="task-name" title={t.filename}>{t.filename}</span>
        <span className={`badge badge-${t.status}`}>
          {t.status === 'uploading' ? `${STATUS_LABEL[t.status]} ${t.progress}%` : STATUS_LABEL[t.status]}
        </span>
        <button className="icon-btn" onClick={() => dismissTask(t.id)} title="移除记录"><X size={14} /></button>
      </div>
      {t.status === 'uploading' && (
        <>
          <div className="progress"><div className="progress-bar" style={{ width: `${t.progress}%` }} /></div>
          <div className="task-meta">
            {formatBytes(t.file.size)} · {formatBytes(t.speedBps)}/s · 剩余 {formatDuration(t.etaSeconds)}
            {t.message ? ` · ${t.message}` : ''}
            <div className="mt-1">
              <button className="link-btn" onClick={() => cancelTask(t.id)}>取消并清理分片</button>
            </div>
          </div>
        </>
      )}
      {(t.status === 'done' || t.status === 'pending') && r && (r.status === 'published' || r.status === 'pending') && (
        <div className="task-meta space-y-1">
          <div>
            版本 {r.version} · 构建 {r.buildNumber}
            {r.autoIncremented ? `（自动递增：原始 ${r.originalBuildNumber ?? '-'} → ${r.buildNumber}）` : ''}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {appId && <a className="link-btn" href={`/apps/${appId}`}>查看详情</a>}
            {appId && <a className="link-btn" href={r.links.download}><Download size={11} className="inline" /> 下载</a>}
            <button className="link-btn" onClick={() => navigator.clipboard.writeText(detailUrl).then(() => toast.success('已复制分享链接'))}>复制链接</button>
            <button className="link-btn" onClick={() => setQr(detailUrl)}><QrCode size={11} className="inline" /> 二维码</button>
          </div>
        </div>
      )}
      {t.status === 'duplicate' && appId && (
        <div className="task-meta">{t.message} · <a className="link-btn" href={`/apps/${appId}`}>定位已有构建</a></div>
      )}
      {(t.status === 'failed' || t.status === 'cancelled') && (
        <div className="task-meta error-text space-x-2">
          <span>{t.message}</span>
          <button className="link-btn" onClick={() => retryTask(t.id)}>{t.chunkSessionId ? '断点续传' : '重试'}</button>
        </div>
      )}
      {t.status === 'needs_completion' && (
        <div className="complete-form">
          <div className="task-meta">缺少: {(t.missingFields || []).join(', ')}</div>
          {(t.missingFields?.includes('platform') || !t.missingFields?.length) && (
            <select value={fill.platform || ''} onChange={(e) => setFill({ ...fill, platform: e.target.value })}>
              <option value="">选择平台…</option><option value="ios">iOS</option><option value="android">Android</option><option value="macos">macOS</option>
            </select>
          )}
          {(t.missingFields?.includes('bundleId') || !t.missingFields?.length) && (
            <input placeholder="Bundle ID / 包名" value={fill.bundleId || ''} onChange={(e) => setFill({ ...fill, bundleId: e.target.value })} />
          )}
          {(t.missingFields?.includes('version') || !t.missingFields?.length) && (
            <input placeholder="版本号 (如 1.0.0)" value={fill.version || ''} onChange={(e) => setFill({ ...fill, version: e.target.value })} />
          )}
          <input placeholder="构建号（可选）" value={fill.buildNumber || ''} onChange={(e) => setFill({ ...fill, buildNumber: e.target.value })} />
          <input placeholder="更新日志（可选）" value={fill.changelog || ''} onChange={(e) => setFill({ ...fill, changelog: e.target.value })} />
          {t.message && <div className="error-text small">{t.message}</div>}
          <div className="flex items-center justify-between">
            <button className="btn btn-primary btn-sm" onClick={() => completeUpload(t.id, fill)}>提交补全并归档</button>
            <button className="link-btn small" onClick={() => cancelTask(t.id)}>取消任务</button>
          </div>
        </div>
      )}
      {qr && <QrModal title={t.filename} url={qr} onClose={() => setQr(null)} />}
    </div>
  );
}

export function UploadPanel() {
  const { tasks, retryAllFailed } = useApp();
  const [collapsed, setCollapsed] = useState(false);
  if (tasks.length === 0) return null;
  const failedCount = tasks.filter((t) => t.status === 'failed' || t.status === 'cancelled').length;
  return (
    <div className="upload-panel">
      <div className="upload-panel-head" onClick={() => setCollapsed(!collapsed)}>
        <strong>上传任务 ({tasks.length})</strong>
        <div className="flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
          {failedCount > 0 && <button className="link-btn" onClick={retryAllFailed}>重试全部失败/取消 ({failedCount})</button>}
          <button className="icon-btn" onClick={() => setCollapsed(!collapsed)}>{collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</button>
        </div>
      </div>
      {!collapsed && (
        <div className="upload-panel-body">
          {tasks.map((t) => <TaskRow key={t.id} t={t} />)}
        </div>
      )}
    </div>
  );
}
