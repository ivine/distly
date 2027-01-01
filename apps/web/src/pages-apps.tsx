import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Grid, List, Link2, QrCode, Pin, Upload, Pencil, Trash2, Check, Lock, Send } from 'lucide-react';
import { toast } from 'sonner';
import ReactMarkdown from 'react-markdown';
import { api } from './api';
import { useApp } from './contexts';
import { CopyBtn, QrModal, formatBytes } from './components';
import { Button, Dialog } from './components/ui/primitives';
import type { AppDetailDTO, AppSummary } from './types';

const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS', android: 'Android', macos: 'macOS' };

export function LibraryPage() {
  const { auth, enqueueFiles } = useApp();
  const qc = useQueryClient();
  const [view, setView] = useState<'grid' | 'list'>(() => (localStorage.getItem('distly_view') as 'grid' | 'list') || 'grid');
  const [q, setQ] = useState('');
  const [platform, setPlatform] = useState('');
  const [sort, setSort] = useState('updated');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [qrTarget, setQrTarget] = useState<{ title: string; url: string } | null>(null);

  useEffect(() => localStorage.setItem('distly_view', view), [view]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['apps', q, platform, sort],
    queryFn: () =>
      api<{ apps: AppSummary[] }>(
        `/api/apps?q=${encodeURIComponent(q)}&platform=${encodeURIComponent(platform)}&sort=${sort}`,
      ),
  });

  const apps = data?.apps || [];

  return (
    <div className="page">
      <div className="page-toolbar">
        <div className="seg-tabs">
          {[['', '全部'], ['ios', 'iOS'], ['android', 'Android'], ['macos', 'macOS']].map(([val, label]) => (
            <button key={val} className={platform === val ? 'active' : ''} onClick={() => setPlatform(val)}>{label}</button>
          ))}
        </div>
        <div className="toolbar-right">
          <input className="search-input" placeholder="搜索名称或标识…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="updated">最近更新</option>
            <option value="added">最近添加</option>
            <option value="name">名称</option>
            <option value="size">文件大小</option>
          </select>
          <div className="view-toggle">
            <button className={`icon-btn ${view === 'grid' ? 'selected' : ''}`} onClick={() => setView('grid')} title="网格视图"><Grid size={16} /></button>
            <button className={`icon-btn ${view === 'list' ? 'selected' : ''}`} onClick={() => setView('list')} title="列表视图"><List size={16} /></button>
          </div>
          {auth.role !== 'guest' && (
            <label className="btn btn-primary">
              <Upload size={15} /> 上传
              <input type="file" multiple hidden onChange={(e) => { if (e.target.files) enqueueFiles(Array.from(e.target.files)); e.target.value = ''; }} />
            </label>
          )}
        </div>
      </div>

      {isLoading && <div className="empty-state">加载中…</div>}
      {isError && <div className="empty-state">加载失败 <button className="btn btn-sm" onClick={() => refetch()}>重试</button></div>}
      {!isLoading && !isError && apps.length === 0 && (
        <div className="empty-state">
          {q || platform ? (
            <>没有匹配的应用 <button className="btn btn-sm" onClick={() => { setQ(''); setPlatform(''); }}>清除筛选</button></>
          ) : auth.role === 'guest' ? (
            '应用库为空。可点击右上角「授权入口」登录，授权后可上传安装包。'
          ) : (
            '应用库为空，拖拽安装包到页面任意位置即可上传发布。'
          )}
        </div>
      )}

      <div className={view === 'grid' ? 'app-grid' : 'app-list'}>
        {apps.map((a) => {
          const fixedUrl = `${location.origin}/download/${a.id}/latest`;
          return (
            <div
              key={a.id}
              className={`app-card ${view === 'list' ? 'list-row' : ''} relative cursor-pointer`}
              onClick={(e) => { if (!(e.target as HTMLElement).closest('.app-actions, label, input')) setDetailId(a.id); }}
            >
              <button type="button" className="app-card-main" onClick={() => setDetailId(a.id)}>
                <img className="app-icon" src={a.iconUrl || '/icons/default-ios.svg'} alt="" />
                <div className="app-info">
                  <div className="app-title">{a.name} {a.isPinned ? <Pin size={12} /> : null}</div>
                  <div className="muted small">{PLATFORM_LABEL[a.platform]} · {a.bundleId}</div>
                  <div className="muted small">{a.latestVersion ? `${a.latestVersion} (${a.latestBuildNumber})` : '暂无已发布构建'}</div>
                </div>
              </button>
              <div className="app-actions" onClick={(e) => e.stopPropagation()}>
                {a.latestVersion && (
                  <a className="icon-btn" href={`/download/${a.id}/latest`} title="下载最新版"><Download size={16} /></a>
                )}
                <button className="icon-btn" title="复制最新版链接" onClick={() => navigator.clipboard?.writeText(fixedUrl).then(() => toast.success('已复制'))}><Link2 size={16} /></button>
                <button className="icon-btn" title="二维码" onClick={() => setQrTarget({ title: `${a.name} 最新版`, url: fixedUrl })}><QrCode size={16} /></button>
                {auth.role === 'admin' && (
                  <button className={`icon-btn ${a.isPinned ? 'selected' : ''}`} onClick={async () => { await api(`/api/apps/${a.id}`, { method: 'PATCH', body: JSON.stringify({ isPinned: !a.isPinned }) }); qc.invalidateQueries({ queryKey: ['apps'] }); }} title="置顶"><Pin size={15} /></button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {qrTarget && <QrModal title={qrTarget.title} url={qrTarget.url} onClose={() => setQrTarget(null)} />}
      <Dialog open={detailId !== null} onOpenChange={(open) => { if (!open) setDetailId(null); }} title="应用详情" wide>
        {detailId && (
          <AppDetailView
            id={detailId}
            embedded
            onDeleted={() => { setDetailId(null); qc.invalidateQueries({ queryKey: ['apps'] }); }}
          />
        )}
      </Dialog>
    </div>
  );
}

export function AppDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  return <div className="page"><AppDetailView id={id || ''} onDeleted={() => nav('/')} /></div>;
}

export function AppDetailView({ id, embedded = false, onDeleted }: { id: string; embedded?: boolean; onDeleted: () => void }) {
  const { auth } = useApp();
  const qc = useQueryClient();
  const [qr, setQr] = useState<{ title: string; url: string } | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [openVersions, setOpenVersions] = useState<Record<string, boolean>>({});
  const [storages, setStorages] = useState<{ id: string; name: string }[]>([]);

  const { data, isLoading } = useQuery({
    queryKey: ['app', id],
    queryFn: () => api<AppDetailDTO>(`/api/apps/${id}`),
    enabled: Boolean(id),
  });

  const saveMut = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api(`/api/apps/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['app', id] });
      qc.invalidateQueries({ queryKey: ['apps'] });
      setEditOpen(false);
      toast.success('应用信息与设置已保存');
    },
    onError: (e) => toast.error((e as Error).message),
  });

  if (isLoading) return <div className={embedded ? '' : 'page'}><div className="empty-state">加载中…</div></div>;
  if (!data) return <div className={embedded ? '' : 'page'}><div className="empty-state">应用不存在</div></div>;

  const { app, versions } = data;
  const s = data.settings || {};
  const openEdit = async () => {
    setForm({
      customName: app.customName || '', description: app.description, homepage: app.homepage || '', sourceUrl: app.sourceUrl || '',
      includeInGlobalSource: app.includeInGlobalSource,
      autoInc: s.autoIncrement === undefined || s.autoIncrement === null ? 'inherit' : String(s.autoIncrement),
      cleanupEnabled: s.cleanupEnabled === undefined || s.cleanupEnabled === null ? 'inherit' : String(s.cleanupEnabled),
      keepVersions: s.keepVersions != null ? String(s.keepVersions) : '', keepBuilds: s.keepBuilds != null ? String(s.keepBuilds) : '', storageId: s.storageId ? String(s.storageId) : '',
    });
    try { setStorages(await api('/api/storages')); } catch { setStorages([]); }
    setEditOpen(true);
  };

  return (
    <div>
      <div className="detail-hero card">
        <div className="flex flex-col items-center gap-2">
          <img className="detail-icon" src={app.iconUrl || '/icons/default-ios.svg'} alt="" />
          {auth.role === 'admin' && (
            <label className="link-btn cursor-pointer text-xs">
              更换图标
              <input type="file" accept="image/*" hidden onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const fd = new FormData();
                fd.append('icon', f);
                const res = await fetch(`/api/apps/${app.id}/icon`, { method: 'POST', body: fd, credentials: 'same-origin' });
                if (res.ok) { qc.invalidateQueries({ queryKey: ['app', id] }); qc.invalidateQueries({ queryKey: ['apps'] }); toast.success('图标已更新'); }
                else toast.error('图标上传失败');
              }} />
            </label>
          )}
        </div>
        <div className="detail-head-info">
          <div className="flex flex-wrap items-center gap-2">
            <h1>{app.name}</h1>
          </div>
          <div className="muted">{PLATFORM_LABEL[app.platform]} · {app.bundleId}</div>
          <div className="small muted">
            {app.latestVersion ? `最新版本 ${app.latestVersion} (${app.latestBuildNumber})` : '暂无已发布构建'}
            {app.minOsVersion ? ` · 最低系统 ${app.minOsVersion}` : ''}
          </div>
          {app.homepage && <div className="mt-1 text-xs"><a className="link-btn" href={app.homepage} target="_blank" rel="noreferrer">项目主页</a>{app.sourceUrl && <> · <a className="link-btn" href={app.sourceUrl} target="_blank" rel="noreferrer">源码地址</a></>}</div>}
          {app.description && <div className="prose-sm my-3 max-w-3xl text-sm leading-relaxed"><ReactMarkdown>{app.description}</ReactMarkdown></div>}
          <div className="hero-actions">
            {app.latestVersion && (
              <a className="btn btn-primary" href={`/download/${app.id}/latest`}><Download size={15} /> 下载最新版</a>
            )}
            <button className="btn" onClick={() => navigator.clipboard?.writeText(`${location.origin}/apps/${app.id}`).then(() => toast.success('已复制'))}><Link2 size={15} /> 复制详情链接</button>
            <button className="btn" onClick={() => setQr({ title: app.name, url: `${location.origin}/apps/${app.id}` })}><QrCode size={15} /> 二维码</button>
            {auth.role === 'admin' && (
              <>
                <button className="btn danger-text" onClick={async () => {
                  const totalBuilds = versions.reduce((n, v) => n + v.builds.length, 0);
                  if (confirm(`确认删除应用「${app.name}」？\n影响范围：${versions.length} 个版本、${totalBuilds} 个构建的安装包与记录将被永久删除（被软件源固定的构建需先解除引用）。`)) {
                    try { await api(`/api/apps/${app.id}`, { method: 'DELETE' }); onDeleted(); } catch (e) { qc.invalidateQueries({ queryKey: ['app', id] }); qc.invalidateQueries({ queryKey: ['apps'] }); toast.error((e as Error).message); }
                  }
                }}>删除应用</button>
                <button className="btn" onClick={openEdit}><Pencil size={14} /> 编辑与应用设置</button>
                <button className={`icon-btn ${app.isPinned ? 'selected' : ''}`} onClick={() => saveMut.mutate({ isPinned: !app.isPinned })} title="置顶"><Pin size={15} /></button>
              </>
            )}
          </div>
        </div>
      </div>

      <h2 className="section-title">历史版本</h2>
      {!versions.length && <div className="empty-state small">暂无已发布构建</div>}
      {versions.map((vg, idx) => {
        const open = openVersions[vg.version] ?? idx === 0;
        return (
          <div className="card version-group" key={vg.version}>
            <div className="flex items-center justify-between">
              <button className="version-head" onClick={() => setOpenVersions({ ...openVersions, [vg.version]: !open })}>
                <span>版本 {vg.version} <span className="muted small">({vg.builds.length} 个构建)</span></span>
                <span>{open ? '收起' : '展开'}</span>
              </button>
              {auth.role === 'admin' && vg.id && (
                <button className="icon-btn danger mr-3" title="删除整个版本" onClick={async () => {
                  if (!confirm(`确认删除版本 ${vg.version} 及其全部 ${vg.builds.length} 个构建？`)) return;
                  try { await api(`/api/versions/${vg.id}`, { method: 'DELETE' }); qc.invalidateQueries({ queryKey: ['app', id] }); toast.success('版本已删除'); } catch (e) { qc.invalidateQueries({ queryKey: ['app', id] }); toast.error((e as Error).message); }
                }}><Trash2 size={15} /></button>
              )}
            </div>
            {open && vg.builds.map((b) => (
              <div className="build-row" key={b.id}>
                <div className="build-info">
                  <div>
                    <strong>构建 {b.buildNumber}</strong>
                    {b.status === 'pending' && <span className="ml-2 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs text-amber-600">待发布</span>}
                    {b.locked && <span className="ml-2 text-xs text-amber-600">已锁定</span>}
                    {b.originalBuildNumber && b.originalBuildNumber !== b.buildNumber && <span className="muted small">（原始构建号 {b.originalBuildNumber}）</span>}
                    <span className="muted small"> · {formatBytes(b.fileSize)} · {new Date(b.createdAt).toLocaleString()}</span>
                  </div>
                  <div className="build-log">{b.changelog || '无更新日志'}</div>
                  <div className="small muted break-all">{b.originalFilename} · SHA-256: {b.sha256} <CopyBtn text={b.sha256} label="复制哈希" /></div>
                  {auth.role === 'admin' && (
                    <div className="small muted">存储实例: {b.storageId || '-'} · Token: {b.uploadTokenName || '管理员'}</div>
                  )}
                </div>
                <div className="build-actions">
                  {b.status === 'pending' && auth.role === 'admin' && (
                    <Button size="sm" variant="default" onClick={async () => { await api(`/api/builds/${b.id}/publish`, { method: 'POST' }); qc.invalidateQueries({ queryKey: ['app', id] }); toast.success('构建已发布'); }}><Send size={13} /> 立即发布</Button>
                  )}
                  {b.status !== 'pending' && <a className="btn btn-sm" href={`/download/${app.id}/${encodeURIComponent(vg.version)}/${encodeURIComponent(b.buildNumber)}`}><Download size={14} /> 下载</a>}
                  <CopyBtn text={`${location.origin}/download/${app.id}/${encodeURIComponent(vg.version)}/${encodeURIComponent(b.buildNumber)}`} label="复制链接" />
                  <button className="icon-btn" onClick={() => setQr({ title: `${app.name} ${vg.version} (${b.buildNumber})`, url: `${location.origin}/download/${app.id}/${encodeURIComponent(vg.version)}/${encodeURIComponent(b.buildNumber)}` })}><QrCode size={15} /></button>
                  {auth.role === 'admin' && (
                    <>
                      <button className={`icon-btn ${b.locked ? 'selected' : ''}`} title={b.locked ? '解除清理锁定' : '锁定防止清理'} onClick={async () => { await api(`/api/builds/${b.id}`, { method: 'PATCH', body: JSON.stringify({ locked: !b.locked }) }); qc.invalidateQueries({ queryKey: ['app', id] }); }}><Lock size={14} /></button>
                      <button
                        className="icon-btn danger"
                        title="删除构建"
                        onClick={async () => {
                          if (confirm(`确认删除版本 ${vg.version} 构建 ${b.buildNumber}？该编号将写入墓碑不可复用。`)) {
                            try { await api(`/api/builds/${b.id}`, { method: 'DELETE' }); qc.invalidateQueries({ queryKey: ['app', id] }); } catch (e) { toast.error((e as Error).message); }
                          }
                        }}
                      ><Trash2 size={15} /></button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        );
      })}

      <Dialog
        open={editOpen}
        onOpenChange={setEditOpen}
        title="编辑应用与应用设置"
        wide
        footer={
          <>
            <Button variant="outline" onClick={() => setForm({ ...form, autoInc: 'inherit', cleanupEnabled: 'inherit', keepVersions: '', keepBuilds: '', storageId: '' })}>恢复跟随全局（重置表单）</Button>
            <Button variant="outline" onClick={() => setEditOpen(false)}>取消</Button>
            <Button
              variant="default"
              onClick={() => {
                const nextSettings: Record<string, unknown> = {
                  ...s,
                  autoIncrement: form.autoInc === 'inherit' ? null : form.autoInc === 'true',
                  cleanupEnabled: form.cleanupEnabled === 'inherit' ? null : form.cleanupEnabled === 'true',
                  keepVersions: form.keepVersions === '' ? null : Number(form.keepVersions),
                  keepBuilds: form.keepBuilds === '' ? null : Number(form.keepBuilds),
                  storageId: form.storageId || null,
                };
                saveMut.mutate({
                  customName: form.customName || null,
                  description: form.description,
                  homepage: form.homepage || null,
                  sourceUrl: form.sourceUrl || null,
                  includeInGlobalSource: form.includeInGlobalSource,
                  settings: nextSettings,
                });
              }}
            >
              <Check size={14} /> 保存
            </Button>
          </>
        }
      >
        <div className="form-body">
          <label>手动名称（留空跟随解析）<input value={String(form.customName ?? '')} onChange={(e) => setForm({ ...form, customName: e.target.value })} /></label>
          <label>描述（支持 Markdown）<textarea rows={4} value={String(form.description ?? '')} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label>项目主页<input value={String(form.homepage ?? '')} onChange={(e) => setForm({ ...form, homepage: e.target.value })} /></label>
            <label>源码地址<input value={String(form.sourceUrl ?? '')} onChange={(e) => setForm({ ...form, sourceUrl: e.target.value })} /></label>
          </div>
          <label className="row-label"><input type="checkbox" checked={Boolean(form.includeInGlobalSource)} onChange={(e) => setForm({ ...form, includeInGlobalSource: e.target.checked })} /> 收录到全局软件源</label>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <label>自动递增覆盖
              <select value={String(form.autoInc)} onChange={(e) => setForm({ ...form, autoInc: e.target.value })}>
                <option value="inherit">跟随全局设置</option><option value="true">开启递增</option><option value="false">关闭递增</option>
              </select>
            </label>
            <label>清理开关覆盖
              <select value={String(form.cleanupEnabled)} onChange={(e) => setForm({ ...form, cleanupEnabled: e.target.value })}>
                <option value="inherit">跟随全局设置</option><option value="true">启用该应用清理</option><option value="false">不清理该应用</option>
              </select>
            </label>
            <label>上传存储覆盖
              <select value={String(form.storageId)} onChange={(e) => setForm({ ...form, storageId: e.target.value })}>
                <option value="">跟随默认存储</option>
                {storages.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
              </select>
            </label>
            <label>保留版本数（空为跟随）<input type="number" min={1} value={String(form.keepVersions)} onChange={(e) => setForm({ ...form, keepVersions: e.target.value })} /></label>
            <label>每版本保留构建数（空为跟随）<input type="number" min={1} value={String(form.keepBuilds)} onChange={(e) => setForm({ ...form, keepBuilds: e.target.value })} /></label>
          </div>
        </div>
      </Dialog>
      {qr && <QrModal title={qr.title} url={qr.url} onClose={() => setQr(null)} />}
    </div>
  );
}
