import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, QrCode, Trash2, GripVertical, Save, Pencil, ArrowUp, ArrowDown } from 'lucide-react';
import { toast } from 'sonner';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { api, fetchFileBlob } from './api';
import { useApp } from './contexts';
import { CopyBtn, QrModal, formatBytes } from './components';
import { AppDetailView } from './pages-apps';
import { Button, Dialog, Input, Select, Textarea } from './components/ui/primitives';
import type { AppSummary, SourceInfo } from './types';

const createSourceSchema = z.object({
  name: z.string().trim().min(1, '请输入名称'),
  slug: z.string().trim().regex(/^[a-zA-Z0-9_-]*$/, '仅支持字母、数字、下划线和连字符').optional(),
  description: z.string().max(500).optional(),
});
type CreateSourceValues = z.infer<typeof createSourceSchema>;

export function SourcesPage() {
  const { auth } = useApp();
  const qc = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['sources'], queryFn: () => api<SourceInfo[]>('/api/sources') });
  const { register, handleSubmit, reset, formState: { errors } } = useForm<CreateSourceValues>({
    resolver: zodResolver(createSourceSchema),
    defaultValues: { name: '', slug: '', description: '' },
  });
  const activeSource = (data || []).find((s) => s.slug === activeSlug);

  return (
    <div className="page">
      <div className="page-toolbar">
        <h1 className="page-title">软件源</h1>
        {auth.role === 'admin' && <Button variant="default" onClick={() => setCreateOpen(true)}><Plus size={15} /> 创建软件源</Button>}
      </div>
      <div className="card-grid">
        {(data || []).map((s) => (
          <div
            key={s.id}
            className="card source-card"
            role="button"
            tabIndex={0}
            onClick={() => setActiveSlug(s.slug)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActiveSlug(s.slug);
              }
            }}
            style={{ cursor: 'pointer' }}
          >
            <div className="app-title">{s.name} {s.isGlobal ? <span className="badge">全局</span> : null} {!s.enabled && <span className="badge badge-failed">已停用</span>}</div>
            <p className="muted small">{s.description || '暂无描述'}</p>
            <div className="small mono">/sources/{s.slug}.json</div>
          </div>
        ))}
      </div>
      <Dialog
        open={activeSlug !== null}
        onOpenChange={(open) => { if (!open) setActiveSlug(null); }}
        title={activeSource ? `${activeSource.name} · 软件源详情` : '软件源详情'}
        wide
      >
        {activeSlug && (
          <SourceDetailView
            slug={activeSlug}
            embedded
            onDeleted={() => {
              setActiveSlug(null);
              qc.invalidateQueries({ queryKey: ['sources'] });
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="创建自定义软件源"
        footer={
          <>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button variant="default" onClick={handleSubmit(async (v) => {
              try {
                const res = await api<{ slug: string }>('/api/sources', { method: 'POST', body: JSON.stringify({ name: v.name, slug: v.slug || undefined, description: v.description || '' }) });
                qc.invalidateQueries({ queryKey: ['sources'] });
                reset();
                setCreateOpen(false);
                setActiveSlug(res.slug);
              } catch (e) { toast.error((e as Error).message); }
            })}>创建</Button>
          </>
        }
      >
        <div className="form-body">
          <label>名称<Input {...register('name')} placeholder="如：稳定源" />{errors.name && <span className="error-text small">{errors.name.message}</span>}</label>
          <label>标识（可选，字母数字与 - _）<Input {...register('slug')} placeholder="stable" />{errors.slug && <span className="error-text small">{errors.slug.message}</span>}</label>
          <label>描述<Input {...register('description')} /></label>
        </div>
      </Dialog>
    </div>
  );
}

interface EditableMember {
  app_id: string;
  mode: 'latest' | 'pinned';
  pinned_build_id?: string | null;
  name?: string;
  custom_name?: string | null;
  bundle_id?: string;
  platform?: string;
  sort_order?: number;
  selected_version?: string | null;
  selected_build?: string | null;
}

function MemberEditorRow({ m, idx, total, admin, reorderDisabled, onChange, onRemove, onMove, onDragStart, onDropRow, onOpenApp }: {
  m: EditableMember; idx: number; total: number; admin: boolean; reorderDisabled?: boolean;
  onChange: (patch: Partial<EditableMember>) => void;
  onRemove: () => void;
  onMove: (delta: number) => void;
  onDragStart: () => void;
  onDropRow: () => void;
  onOpenApp: (appId: string) => void;
}) {
  const { data: detail } = useQuery({
    queryKey: ['app', m.app_id],
    queryFn: () => api<any>(`/api/apps/${m.app_id}`),
    enabled: admin && m.mode === 'pinned',
  });
  const canReorder = admin && !reorderDisabled;
  return (
    <div
      draggable={canReorder}
      onDragStart={onDragStart}
      onDragOver={(e) => { if (canReorder) e.preventDefault(); }}
      onDrop={(e) => { e.preventDefault(); onDropRow(); }}
      className="member-row flex-wrap rounded-lg px-2 py-2 hover:bg-[var(--surface-2)]"
    >
      {admin && <GripVertical size={15} className={`${canReorder ? 'cursor-grab' : 'opacity-40'} text-[var(--muted)]`} />}
      <div className="min-w-44 flex-1">
        <div className="flex items-center gap-2">
          <button type="button" className="font-medium text-left hover:underline cursor-pointer" onClick={() => onOpenApp(m.app_id)}>{m.custom_name || m.name || m.app_id}</button>
          <button type="button" className="link-btn text-xs" onClick={() => onOpenApp(m.app_id)}>详情</button>
        </div>
        <div className="text-xs text-[var(--muted)]">{m.bundle_id} · {m.selected_version ? `当前指向 ${m.selected_version} (${m.selected_build})` : '暂无可选构建'}</div>
      </div>
      {admin ? (
        <>
          <Select value={m.mode} onChange={(e) => onChange({ mode: e.target.value as 'latest' | 'pinned' })}>
            <option value="latest">跟随最新</option><option value="pinned">固定构建</option>
          </Select>
          {m.mode === 'pinned' && (
            <Select value={m.pinned_build_id || ''} onChange={(e) => onChange({ pinned_build_id: e.target.value })}>
              <option value="">选择固定构建…</option>
              {(detail?.versions || []).flatMap((v: any) => v.builds.filter((b: any) => b.status !== 'pending').map((b: any) => (
                <option key={b.id} value={b.id}>{v.version} ({b.buildNumber})</option>
              )))}
            </Select>
          )}
          <div className="flex items-center gap-1">
            <button className="icon-btn" disabled={!canReorder || idx === 0} onClick={() => onMove(-1)} title={reorderDisabled ? '清除搜索筛选后可排序' : '上移'}><ArrowUp size={14} /></button>
            <button className="icon-btn" disabled={!canReorder || idx === total - 1} onClick={() => onMove(1)} title={reorderDisabled ? '清除搜索筛选后可排序' : '下移'}><ArrowDown size={14} /></button>
          </div>
          <button className="icon-btn danger" title="移出软件源（不删除应用和安装包）" onClick={onRemove}><Trash2 size={15} /></button>
        </>
      ) : (
        <span className="badge">{m.mode === 'pinned' ? `固定 ${m.selected_version}(${m.selected_build})` : '跟随最新'}</span>
      )}
    </div>
  );
}

const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS', android: 'Android', macos: 'macOS' };

export function SourceDetailPage() {
  const { slug } = useParams();
  return <div className="page"><SourceDetailView slug={slug || ''} /></div>;
}

function SourceDetailView({ slug, embedded = false, onDeleted }: { slug: string; embedded?: boolean; onDeleted?: () => void }) {
  const { auth } = useApp();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [qr, setQr] = useState<{ title: string; url: string } | null>(null);
  const [detailAppId, setDetailAppId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addUpward, setAddUpward] = useState(false);
  const [addIndex, setAddIndex] = useState(0);
  const addBoxRef = useRef<HTMLDivElement>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const [memberQuery, setMemberQuery] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState({ name: '', description: '', iconUrl: '' });
  const [items, setItems] = useState<EditableMember[]>([]);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const addingIdsRef = useRef<Set<string>>(new Set());
  const slugRef = useRef(slug);
  slugRef.current = slug;

  const { data } = useQuery({
    queryKey: ['source', slug],
    queryFn: () => api<any>(`/api/sources/${slug}`),
  });
  const { data: appsData } = useQuery({ queryKey: ['apps', 'all'], queryFn: () => api<{ apps: AppSummary[] }>('/api/apps') });
  const apps = appsData?.apps || [];

  const setDirtyState = (value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
  };

  useEffect(() => {
    setDirtyState(false);
    setItems([]);
    setMemberQuery('');
    setAddOpen(false);
    setAddIndex(0);
    setDragId(null);
  }, [slug]);

  useEffect(() => {
    if (!addOpen) return;
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAddOpen(false);
        addBtnRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (addBoxRef.current && !addBoxRef.current.contains(e.target as Node)) setAddOpen(false);
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDownCapture, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [addOpen]);

  useEffect(() => {
    if (data?.members && !dirtyRef.current) {
      setItems(data.members.map((m: any) => ({ ...m, mode: m.mode || 'latest' })));
    }
  }, [data?.members, slug]);

  if (!data) return <div className={embedded ? '' : 'page'}><div className="empty-state">加载中…</div></div>;
  const admin = auth.role === 'admin';
  const normalizedQuery = memberQuery.trim().toLowerCase();
  const filteredItems = normalizedQuery
    ? items.filter((m) => [m.name, m.custom_name, m.bundle_id, m.app_id].some((v) => String(v || '').toLowerCase().includes(normalizedQuery)))
    : items;
  const memberIds = new Set(items.map((m) => m.app_id));
  const candidateApps = apps.filter((a) => !memberIds.has(a.id));

  const addCandidate = async (chosen: AppSummary) => {
    if (memberIds.has(chosen.id) || addingIdsRef.current.has(chosen.id)) return;
    const targetSlug = slug;
    const sourceId = data.id;
    addingIdsRef.current.add(chosen.id);
    setAddOpen(false);
    addBtnRef.current?.focus();
    try {
      await api(`/api/sources/${sourceId}/members`, {
        method: 'POST',
        body: JSON.stringify({ appId: chosen.id, mode: 'latest' }),
      });
      if (slugRef.current === targetSlug) {
        setItems((prev) => (prev.some((m) => m.app_id === chosen.id) ? prev : [...prev, { app_id: chosen.id, name: chosen.name, custom_name: chosen.customName, bundle_id: chosen.bundleId, platform: chosen.platform, mode: 'latest', pinned_build_id: null, selected_version: chosen.latestVersion, selected_build: chosen.latestBuildNumber }]));
        await refresh();
        toast.success(`已将「${chosen.customName || chosen.name}」加入「${data.name}」`);
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      addingIdsRef.current.delete(chosen.id);
    }
  };

  const openAddMenu = () => {
    const rect = addBtnRef.current?.getBoundingClientRect();
    setAddUpward(Boolean(rect && rect.bottom + 270 > window.innerHeight));
    setAddIndex(0);
    setAddOpen(true);
  };

  const onAddKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!addOpen) {
        openAddMenu();
        return;
      }
      if (!candidateApps.length) return;
      setAddIndex((prev) => (e.key === 'ArrowDown' ? (prev + 1) % candidateApps.length : (prev - 1 + candidateApps.length) % candidateApps.length));
      return;
    }
    if (e.key === 'Enter' && addOpen && e.target === addBtnRef.current && candidateApps[addIndex]) {
      e.preventDefault();
      addCandidate(candidateApps[addIndex]);
    }
  };

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['source', slug] });
    qc.invalidateQueries({ queryKey: ['sources'] });
    qc.invalidateQueries({ queryKey: ['apps'] });
  };

  const updateMember = (targetAppId: string, patch: Partial<EditableMember>) => {
    setItems((prev) => prev.map((m) => (m.app_id === targetAppId ? { ...m, ...patch } : m)));
    setDirtyState(true);
  };

  const removeMember = (targetAppId: string) => {
    const target = items.find((m) => m.app_id === targetAppId);
    if (!confirm(`确认将「${target?.custom_name || target?.name || targetAppId}」移出源内应用？不会删除应用或安装包。`)) return;
    setItems((prev) => prev.filter((m) => m.app_id !== targetAppId));
    setDirtyState(true);
  };

  const moveItem = (targetAppId: string, delta: number) => {
    setItems((prev) => {
      const from = prev.findIndex((m) => m.app_id === targetAppId);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it);
      return next;
    });
    setDirtyState(true);
  };

  const moveItemTo = (sourceAppId: string, targetAppId: string) => {
    if (sourceAppId === targetAppId) return;
    setItems((prev) => {
      const from = prev.findIndex((m) => m.app_id === sourceAppId);
      const to = prev.findIndex((m) => m.app_id === targetAppId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it);
      return next;
    });
    setDirtyState(true);
  };

  const saveMembers = async () => {
    for (const m of items) {
      if (m.mode === 'pinned' && !m.pinned_build_id) {
        toast.error(`源内应用 ${m.custom_name || m.name} 为固定模式，请选择固定构建`);
        return;
      }
    }
    setSaving(true);
    try {
      await api(`/api/sources/${data.id}/members`, {
        method: 'PUT',
        body: JSON.stringify(items.map((m, i) => ({ appId: m.app_id, mode: m.mode, pinnedBuildId: m.mode === 'pinned' ? m.pinned_build_id : undefined, sortOrder: i }))),
      });
      setDirtyState(false);
      await refresh();
      toast.success(`已保存「${data.name}」的源内应用`);
    } catch (e) { toast.error((e as Error).message); }
    finally { setSaving(false); }
  };

  const toggleEnabled = async () => {
    if (!data.enabled || confirm(`确认停用软件源「${data.name}」？\n仅该源的订阅地址会暂停服务，其他软件源不受影响。`)) {
      setToggling(true);
      try {
        await api(`/api/sources/${data.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !data.enabled }) });
        await refresh();
        toast.success(data.enabled ? `已停用软件源「${data.name}」，其他软件源不受影响` : `已启用软件源「${data.name}」`);
      } catch (e) { toast.error((e as Error).message); }
      finally { setToggling(false); }
    }
  };

  return (
    <div>
      <div className="detail-hero card">
        <div className="detail-head-info">
          <h1>{data.name} {data.enabled ? <span className="badge">运行中</span> : <span className="badge badge-failed">已停用</span>}</h1>
          <p className="muted">{data.description || '暂无描述'}</p>
          <p className="small muted">当前源：{data.name} · 状态：{data.enabled ? '已启用' : '已停用'}</p>
          <div className="source-urls">
            <div className="kv-row">
              <span className="small muted">AltStore / LiveContainer</span>
              <code>{location.origin}{data.urls.altstore}</code>
              <CopyBtn text={`${location.origin}${data.urls.altstore}`} />
              <button className="icon-btn" onClick={() => setQr({ title: `${data.name} AltStore 源`, url: `${location.origin}${data.urls.altstore}` })}><QrCode size={15} /></button>
            </div>
            <div className="kv-row">
              <span className="small muted">Distly JSON</span>
              <code>{location.origin}{data.urls.distly}</code>
              <CopyBtn text={`${location.origin}${data.urls.distly}`} />
              <button className="icon-btn" onClick={() => setQr({ title: `${data.name} Distly JSON`, url: `${location.origin}${data.urls.distly}` })}><QrCode size={15} /></button>
            </div>
          </div>
          {admin && (
            <div className="hero-actions">
              <Button variant="outline" size="sm" onClick={() => { setEditForm({ name: data.name, description: data.description || '', iconUrl: data.iconUrl || '' }); setEditOpen(true); }}><Pencil size={14} /> 编辑信息</Button>
              <Button variant="outline" size="sm" disabled={toggling} onClick={toggleEnabled}>
                {data.enabled ? '停用源' : '启用源'}
              </Button>
              {!data.isGlobal && (
                <Button variant="ghost" size="sm" className="danger-text" onClick={async () => { if (confirm(`确认删除软件源「${data.name}」？安装包不会被删除。`)) { try { await api(`/api/sources/${data.id}`, { method: 'DELETE' }); qc.invalidateQueries({ queryKey: ['sources'] }); qc.invalidateQueries({ queryKey: ['source', slug] }); if (onDeleted) onDeleted(); else nav('/sources'); } catch (e) { toast.error((e as Error).message); } } }}>删除源</Button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="page-toolbar">
        <h2 className="section-title">源内应用 ({filteredItems.length === items.length ? items.length : `${filteredItems.length}/${items.length}`})</h2>
        <div className="toolbar-right flex items-center gap-2">
          <Input className="w-56" placeholder="按名称或标识搜索源内应用…" value={memberQuery} onChange={(e) => setMemberQuery(e.target.value)} />
          {admin && dirty && (
            <>
              <Button variant="outline" size="sm" onClick={() => { setDirtyState(false); setItems((data.members || []).map((m: any) => ({ ...m, mode: m.mode || 'latest' }))); }}>放弃修改</Button>
              <Button variant="default" size="sm" disabled={saving} onClick={saveMembers}><Save size={14} /> 保存源内应用</Button>
            </>
          )}
        </div>
      </div>
      {admin && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div
            ref={addBoxRef}
            className="relative"
            onKeyDown={onAddKeyDown}
            onBlur={(e) => { if (addOpen && !e.currentTarget.contains(e.relatedTarget as Node | null)) setAddOpen(false); }}
          >
            <Button
              ref={addBtnRef}
              type="button"
              variant="default"
              size="sm"
              aria-haspopup="menu"
              aria-expanded={addOpen}
              onClick={() => { if (addOpen) setAddOpen(false); else openAddMenu(); }}
            >
              <Plus size={14} /> 添加应用
            </Button>
            {addOpen && (
              <div role="menu" aria-label="可添加的应用" className={`absolute left-0 z-30 max-h-64 w-80 max-w-[calc(100vw-96px)] overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1 shadow-lg ${addUpward ? 'bottom-full mb-1' : 'top-full mt-1'}`}>
                {candidateApps.length === 0 && (
                  <div className="px-3 py-4 text-center text-xs text-[var(--muted)]">没有可添加的应用</div>
                )}
                {candidateApps.map((a, i) => (
                  <button
                    key={a.id}
                    type="button"
                    role="menuitem"
                    className={`flex w-full flex-col items-start rounded-md px-3 py-2 text-left hover:bg-[var(--surface-2)] ${i === addIndex ? 'bg-[var(--surface-2)]' : ''}`}
                    onMouseEnter={() => setAddIndex(i)}
                    onClick={() => addCandidate(a)}
                  >
                    <span className="flex w-full flex-wrap items-center gap-2">
                      <span className="font-medium">{a.customName || a.name}</span>
                      <span className="badge">{PLATFORM_LABEL[a.platform] || a.platform}</span>
                    </span>
                    <span className="text-xs text-[var(--muted)]">{a.bundleId}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <div className="card">
        {filteredItems.map((m) => {
          const realIdx = items.findIndex((it) => it.app_id === m.app_id);
          return (
            <div key={m.app_id} className="border-b border-[var(--border)] last:border-b-0">
              <MemberEditorRow
                m={m}
                idx={realIdx}
                total={items.length}
                admin={admin}
                reorderDisabled={Boolean(normalizedQuery)}
                onChange={(patch) => updateMember(m.app_id, patch)}
                onRemove={() => removeMember(m.app_id)}
                onMove={(d) => moveItem(m.app_id, d)}
                onDragStart={() => setDragId(m.app_id)}
                onDropRow={() => { if (dragId) moveItemTo(dragId, m.app_id); setDragId(null); }}
                onOpenApp={(targetAppId) => setDetailAppId(targetAppId)}
              />
            </div>
          );
        })}
        {items.length === 0 && <div className="empty-state small">暂无源内应用</div>}
        {items.length > 0 && filteredItems.length === 0 && <div className="empty-state small">没有匹配的源内应用 <button className="btn btn-sm" onClick={() => setMemberQuery('')}>清除搜索</button></div>}
      </div>

      <Dialog
        open={editOpen}
        onOpenChange={setEditOpen}
        title="编辑软件源信息"
        footer={
          <>
            <Button variant="outline" onClick={() => setEditOpen(false)}>取消</Button>
            <Button variant="default" onClick={async () => { await api(`/api/sources/${data.id}`, { method: 'PATCH', body: JSON.stringify(editForm) }); setEditOpen(false); refresh(); toast.success('已保存'); }}>保存</Button>
          </>
        }
      >
        <div className="form-body">
          <label>名称<Input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></label>
          <label>描述<Textarea value={editForm.description} onChange={(e) => setEditForm({ ...editForm, description: e.target.value })} /></label>
          <label>图标 URL（可选）<Input value={editForm.iconUrl} onChange={(e) => setEditForm({ ...editForm, iconUrl: e.target.value })} /></label>
        </div>
      </Dialog>
      <Dialog open={detailAppId !== null} onOpenChange={(open) => { if (!open) setDetailAppId(null); }} title="应用详情" wide>
        {detailAppId && (
          <AppDetailView
            id={detailAppId}
            embedded
            onDeleted={() => { setDetailAppId(null); refresh(); }}
          />
        )}
      </Dialog>
      {qr && <QrModal title={qr.title} url={qr.url} onClose={() => setQr(null)} />}
    </div>
  );
}

function BasicSettingsForm({ settings, onSave }: { settings: Record<string, any>; onSave: (patch: Record<string, unknown>) => Promise<void> }) {
  const schema = z.object({ siteName: z.string().min(1), baseUrl: z.string().optional(), theme: z.string(), language: z.string() });
  const { register, handleSubmit } = useForm({ resolver: zodResolver(schema), defaultValues: { siteName: settings.siteName || 'Distly', baseUrl: settings.baseUrl || '', theme: settings.theme || 'system', language: settings.language || 'zh-CN' } });
  return (
    <form className="form-body" onSubmit={handleSubmit(async (v) => { await onSave(v); })}>
      <label>站点名称<Input {...register('siteName')} /></label>
      <label>访问地址 (DISTLY_BASE_URL 未设时生效)<Input placeholder="自动识别" {...register('baseUrl')} /></label>
      <label>主题偏好
        <Select {...register('theme')}><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></Select>
      </label>
      <label>语言<Select {...register('language')}><option value="zh-CN">简体中文</option></Select></label>
      <div><Button type="submit" variant="default">保存基础设置</Button></div>
    </form>
  );
}

function UploadSettingsForm({ settings, onSave }: { settings: Record<string, any>; onSave: (patch: Record<string, unknown>) => Promise<void> }) {
  const schema = z.object({
    autoIncrement: z.boolean(), autoPublish: z.boolean(), maxFileSize: z.coerce.number().min(1048576),
    concurrency: z.coerce.number().min(1).max(10), chunkSize: z.coerce.number().min(65536).max(67108864),
    resumeEnabled: z.boolean(), uploadRetentionHours: z.coerce.number().min(1),
  });
  const { register, handleSubmit } = useForm({
    resolver: zodResolver(schema),
    defaultValues: {
      autoIncrement: Boolean(settings.autoIncrement), autoPublish: settings.autoPublish !== false,
      maxFileSize: Number(settings.maxFileSize), concurrency: Number(settings.concurrency),
      chunkSize: Number(settings.chunkSize), resumeEnabled: settings.resumeEnabled !== false, uploadRetentionHours: Number(settings.uploadRetentionHours),
    },
  });
  return (
    <form className="form-body" onSubmit={handleSubmit(async (v) => { await onSave(v); })}>
      <label className="row-label"><input type="checkbox" {...register('autoIncrement')} /> 默认开启构建号自动递增</label>
      <label className="row-label"><input type="checkbox" {...register('autoPublish')} /> 归档成功即自动发布（关闭后构建进入「待发布」，需管理员在应用详情手动发布）</label>
      <label>单文件大小上限（字节，默认 10 GB）<Input type="number" {...register('maxFileSize')} /></label>
      <label>默认上传并发数<Input type="number" min={1} max={10} {...register('concurrency')} /></label>
      <label>分片大小（字节，10 MB = 10485760）<Input type="number" {...register('chunkSize')} /></label>
      <label className="row-label"><input type="checkbox" {...register('resumeEnabled')} /> 允许断点续传（未完成分片保留期内恢复）</label>
      <label>未完成任务保留小时数<Input type="number" {...register('uploadRetentionHours')} /></label>
      <div><Button type="submit" variant="default">保存上传设置</Button></div>
    </form>
  );
}

export function SettingsPage() {
  const { auth, login, health } = useApp();
  const qc = useQueryClient();
  const [tab, setTab] = useState('basic');
  const [tokenInput, setTokenInput] = useState('');
  const [remember, setRemember] = useState(true);
  const [loginErr, setLoginErr] = useState('');
  const [cleanupOut, setCleanupOut] = useState<string>('');
  const [stForm, setStForm] = useState({ name: '', driver: 'local', configText: '{"path":""}', isDefault: false, downloadMode: 'proxy' });
  const [storageMsg, setStorageMsg] = useState<Record<string, string>>({});
  const [oneTimeToken, setOneTimeToken] = useState<string | null>(null);
  const [tokForm, setTokForm] = useState<{ name: string; note: string; exp: string; appIds: string[] }>({ name: '', note: '', exp: '', appIds: [] });
  const [scopeAll, setScopeAll] = useState(true);

  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api<Record<string, any>>('/api/settings'), enabled: auth.role === 'admin' });
  const { data: tokens } = useQuery({ queryKey: ['tokens'], queryFn: () => api<any[]>('/api/tokens'), enabled: auth.role === 'admin' });
  const { data: logs } = useQuery({ queryKey: ['logs'], queryFn: () => api<any[]>('/api/logs'), enabled: auth.role === 'admin' && tab === 'logs' });
  const { data: storages } = useQuery({ queryKey: ['storages'], queryFn: () => api<any[]>('/api/storages'), enabled: auth.role === 'admin' && ['storages', 'backups'].includes(tab) });
  const { data: backups } = useQuery({ queryKey: ['backups'], queryFn: () => api<any[]>('/api/backups'), enabled: auth.role === 'admin' && tab === 'backups' });
  const { data: appsData } = useQuery({ queryKey: ['apps', 'for-tokens'], queryFn: () => api<{ apps: AppSummary[] }>('/api/apps'), enabled: auth.role === 'admin' && tab === 'tokens' });
  const { data: about } = useQuery({ queryKey: ['about'], queryFn: () => api<any>('/api/about'), enabled: tab === 'about' });

  if (auth.role !== 'admin') {
    return (
      <div className="page narrow-page">
        <div className="card login-card">
          <h2>管理入口</h2>
          <p className="muted small">当前身份: {auth.role === 'uploader' ? `上传 Token (${auth.tokenName || ''})` : '访客'}。输入管理 Token 后可修改设置与管理凭据。</p>
          <Input type="password" placeholder="输入管理 Token" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} />
          <label className="row-label"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> 记住登录（使用 HttpOnly 会话 Cookie，不保存原始 Token 到 localStorage）</label>
          {loginErr && <div className="error-text small">{loginErr}</div>}
          <Button variant="default" onClick={async () => {
            try { await login(tokenInput, remember); setLoginErr(''); } catch (e) { setLoginErr((e as Error).message); }
          }}>登录</Button>
        </div>
      </div>
    );
  }

  const saveSetting = async (key: string, value: unknown) => {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ [key]: value }) });
    qc.invalidateQueries({ queryKey: ['settings'] });
  };
  const saveMany = async (patch: Record<string, unknown>) => {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) });
    if (typeof patch.theme === 'string') {
      if (patch.theme === 'system') delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = patch.theme;
    }
    qc.invalidateQueries({ queryKey: ['settings'] });
    toast.success('设置已保存');
  };

  const tabs: [string, string][] = [
    ['basic', '基础'], ['upload', '上传'], ['storages', '存储管理'], ['cleanup', '清理策略'],
    ['tokens', 'API Token'], ['backups', '备份与恢复'], ['logs', '操作日志'], ['about', '关于'],
  ];

  return (
    <div className="page">
      <div className="page-toolbar">
        <h1 className="page-title">设置</h1>
      </div>
      <div className="settings-layout">
        <div className="seg-tabs vertical">
          {tabs.map(([k, label]) => <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{label}</button>)}
        </div>
        <div className="settings-content card">
          {tab === 'basic' && settings && <BasicSettingsForm settings={settings} onSave={saveMany} />}
          {tab === 'upload' && settings && <UploadSettingsForm settings={settings} onSave={saveMany} />}
          {tab === 'tokens' && (
            <div className="form-body">
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                <Input placeholder="Token 名称" value={tokForm.name} onChange={(e) => setTokForm({ ...tokForm, name: e.target.value })} />
                <Input type="datetime-local" value={tokForm.exp} onChange={(e) => setTokForm({ ...tokForm, exp: e.target.value })} title="到期时间（可选）" />
              </div>
              <Input placeholder="备注说明（可选）" value={tokForm.note} onChange={(e) => setTokForm({ ...tokForm, note: e.target.value })} />
              <label className="row-label"><input type="checkbox" checked={scopeAll} onChange={(e) => setScopeAll(e.target.checked)} /> 允许上传全部应用（不勾选则限定下方勾选的应用） </label>
              {!scopeAll && (
                <div className="max-h-36 overflow-y-auto rounded border border-[var(--border)] p-2 text-xs">
                  {(appsData?.apps || []).map((a) => (
                    <label key={a.id} className="flex items-center gap-2 py-0.5">
                      <input type="checkbox" checked={tokForm.appIds.includes(a.id)} onChange={(e) => setTokForm({ ...tokForm, appIds: e.target.checked ? [...tokForm.appIds, a.id] : tokForm.appIds.filter((x) => x !== a.id) })} />
                      {a.name} <span className="text-[var(--muted)]">({a.bundleId})</span>
                    </label>
                  ))}
                </div>
              )}
              <div><Button variant="default" size="sm" onClick={async () => {
                if (!tokForm.name.trim()) return toast.error('请输入名称');
                if (!scopeAll && !tokForm.appIds.length) return toast.error('限定范围模式请至少勾选一个应用');
                const res = await api<{ token: string }>('/api/tokens', { method: 'POST', body: JSON.stringify({ name: tokForm.name, note: tokForm.note, appIds: scopeAll ? null : tokForm.appIds, expiresAt: tokForm.exp ? new Date(tokForm.exp).toISOString() : null }) });
                setOneTimeToken(res.token);
                setTokForm({ name: '', note: '', exp: '', appIds: [] });
                qc.invalidateQueries({ queryKey: ['tokens'] });
              }}>创建上传 Token</Button></div>
              {oneTimeToken && (
                <div className="one-time-token card">
                  <div className="small"><strong>完整 Token 仅展示这一次，请立即复制保存：</strong></div>
                  <div className="kv-row"><code className="break-all">{oneTimeToken}</code><CopyBtn text={oneTimeToken} label="复制 Token" /></div>
                  <Button size="sm" variant="outline" onClick={() => setOneTimeToken(null)}>我已保存，关闭展示</Button>
                </div>
              )}
              <table className="table">
                <thead><tr><th>名称</th><th>前缀</th><th>范围</th><th>状态</th><th>到期 / 最后使用</th><th>操作</th></tr></thead>
                <tbody>
                  {(tokens || []).map((t) => (
                    <tr key={t.id}>
                      <td>{t.name}<div className="muted small">{t.note}</div></td>
                      <td className="mono small">{t.prefix}…</td>
                      <td className="small">{t.appIds ? `限定 ${t.appIds.length} 个应用` : '全部应用'}</td>
                      <td>{t.revoked ? '已撤销' : t.disabled ? '已禁用' : '正常'}</td>
                      <td className="small">{t.expiresAt ? new Date(t.expiresAt).toLocaleString() : '永久'}<div>{t.lastUsedAt ? `最后使用 ${new Date(t.lastUsedAt).toLocaleString()}` : ''}</div></td>
                      <td>
                        {!t.revoked && (
                          <>
                            <Button variant="ghost" size="sm" onClick={async () => { await api(`/api/tokens/${t.id}`, { method: 'PATCH', body: JSON.stringify({ disabled: !t.disabled }) }); qc.invalidateQueries({ queryKey: ['tokens'] }); }}>{t.disabled ? '启用' : '禁用'}</Button>
                            <Button variant="ghost" size="sm" className="danger-text" onClick={async () => { if (confirm('撤销后该 Token 立即失效，确认？')) { await api(`/api/tokens/${t.id}/revoke`, { method: 'POST' }); qc.invalidateQueries({ queryKey: ['tokens'] }); } }}>撤销</Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {tab === 'logs' && (
            <div>
              <div className="page-toolbar"><span className="small muted">普通浏览与下载不记入日志，敏感凭据不落明文</span><Button size="sm" variant="outline" onClick={async () => { await api('/api/logs', { method: 'DELETE' }); qc.invalidateQueries({ queryKey: ['logs'] }); }}>清空日志</Button></div>
              <div className="log-list">
                {(logs || []).map((l: any) => (
                  <div key={l.id} className="log-row small"><span className="muted">{new Date(l.created_at).toLocaleString()}</span> <strong>{l.action}</strong> <code className="break-all">{l.detail_json}</code></div>
                ))}
              </div>
            </div>
          )}
          {tab === 'storages' && settings && (
            <div className="form-body">
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>名称 / 驱动</th><th>用量</th><th>下载方式 / 状态</th><th>操作</th></tr></thead>
                  <tbody>
                    {(storages || []).map((s: any) => (
                      <React.Fragment key={s.id}>
                        <tr>
                          <td><strong>{s.name}</strong><div className="muted small">{s.driver}</div></td>
                          <td className="small">{formatBytes(s.usedBytes)} ({s.fileCount} 个文件)</td>
                          <td className="small">{s.driver === 's3' ? (s.config?.downloadMode === 'signed' ? '签名直连' : '代理下载') : '代理下载'} {s.isDefault ? <span className="badge ml-1">默认</span> : ''}</td>
                          <td>
                            <Button size="sm" variant="ghost" onClick={async () => { const r = await api<any>(`/api/storages/${s.id}/test`, { method: 'POST' }); setStorageMsg({ ...storageMsg, [s.id]: `${r.ok ? '正常' : '失败'}：${r.message}` }); toast[r.ok ? 'success' : 'error'](r.message); }}>测试连接</Button>
                            {s.driver === 's3' && (
                              <Button size="sm" variant="ghost" onClick={async () => { const next = s.config?.downloadMode === 'signed' ? 'proxy' : 'signed'; await api(`/api/storages/${s.id}`, { method: 'PATCH', body: JSON.stringify({ config: { downloadMode: next } }) }); qc.invalidateQueries({ queryKey: ['storages'] }); toast.success(`已切换为${next === 'signed' ? '签名直连' : '代理下载'}`); }}>切为{s.config?.downloadMode === 'signed' ? '代理' : '签名'}</Button>
                            )}
                            {!s.isDefault && <Button size="sm" variant="ghost" onClick={async () => { await api(`/api/storages/${s.id}`, { method: 'PATCH', body: JSON.stringify({ isDefault: true }) }); qc.invalidateQueries({ queryKey: ['storages'] }); }}>设为默认</Button>}
                            <Button size="sm" variant="ghost" className="danger-text" onClick={async () => { try { await api(`/api/storages/${s.id}`, { method: 'DELETE' }); qc.invalidateQueries({ queryKey: ['storages'] }); } catch (e) { toast.error((e as Error).message); } }}>删除</Button>
                          </td>
                        </tr>
                        {storageMsg[s.id] && <tr><td colSpan={4} className="small text-[var(--muted)]">{storageMsg[s.id]}</td></tr>}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
              <h3 className="section-title">新增存储实例</h3>
              <label>名称<Input value={stForm.name} onChange={(e) => setStForm({ ...stForm, name: e.target.value })} /></label>
              <label>驱动<Select value={stForm.driver} onChange={(e) => setStForm({ ...stForm, driver: e.target.value })}>
                <option value="local">Local 目录</option><option value="webdav">WebDAV</option><option value="s3">S3 兼容</option>
              </Select></label>
              {stForm.driver === 's3' && <label>下载方式<Select value={stForm.downloadMode} onChange={(e) => setStForm({ ...stForm, downloadMode: e.target.value })}><option value="proxy">服务端代理下载</option><option value="signed">签名直连 (302)</option></Select></label>}
              <label>连接配置 JSON（local: path；webdav: baseUrl/username/password；s3: endpoint/bucket/accessKeyId/secretAccessKey）
                <Textarea rows={3} className="mono" value={stForm.configText} onChange={(e) => setStForm({ ...stForm, configText: e.target.value })} />
              </label>
              <label className="row-label"><input type="checkbox" checked={stForm.isDefault} onChange={(e) => setStForm({ ...stForm, isDefault: e.target.checked })} /> 设为默认存储（密码等敏感字段将加密保存）</label>
              <Button variant="default" onClick={async () => {
                try {
                  const config = JSON.parse(stForm.configText || '{}');
                  if (stForm.driver === 's3') config.downloadMode = stForm.downloadMode;
                  if (!config.path) delete config.path;
                  await api('/api/storages', { method: 'POST', body: JSON.stringify({ name: stForm.name, driver: stForm.driver, config, isDefault: stForm.isDefault }) });
                  setStForm({ name: '', driver: 'local', configText: '{"path":""}', isDefault: false, downloadMode: 'proxy' });
                  qc.invalidateQueries({ queryKey: ['storages'] });
                  toast.success('存储实例已创建');
                } catch (e) { toast.error((e as Error).message); }
              }}>添加实例</Button>
            </div>
          )}
          {tab === 'cleanup' && settings && (
            <div className="form-body">
              <label className="row-label"><input type="checkbox" checked={Boolean(settings.cleanupEnabled)} onChange={(e) => saveSetting('cleanupEnabled', e.target.checked)} /> 启用每天 03:00 自动清理</label>
              <label>默认保留最近版本数<Input type="number" value={Number(settings.cleanupKeepVersions)} onChange={(e) => saveSetting('cleanupKeepVersions', Number(e.target.value))} /></label>
              <label>每版本默认保留构建数<Input type="number" value={Number(settings.cleanupKeepBuilds)} onChange={(e) => saveSetting('cleanupKeepBuilds', Number(e.target.value))} /></label>
              <div className="hero-actions">
                <Button variant="outline" onClick={async () => { const r = await api<any>('/api/cleanup/preview', { method: 'POST', body: JSON.stringify({ onlyEnabled: true }) }); setCleanupOut(`预览：${r.totalCount} 个候选构建，预计释放 ${formatBytes(r.estimatedBytes)}，跳过受保护构建 ${r.protectedCount} 个`); }}>预览候选</Button>
                <Button variant="default" onClick={async () => { if (!confirm('立即执行一次清理？锁定或软件源固定引用的构建会被跳过。')) return; const r = await api<any>('/api/cleanup/run', { method: 'POST', body: JSON.stringify({ onlyEnabled: true }) }); setCleanupOut(`执行完成：删除 ${r.deletedCount} 个，失败 ${r.failedCount} 个，实际释放 ${formatBytes(r.freedBytes)}`); }}>立即清理</Button>
              </div>
              {cleanupOut && <p className="small">{cleanupOut}</p>}
            </div>
          )}
          {tab === 'backups' && settings && (
            <div className="form-body">
              <h3 className="text-sm font-semibold">自动备份与远程目标</h3>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <label className="row-label self-end pb-2"><input type="checkbox" checked={Boolean(settings.backupEnabled)} onChange={(e) => saveSetting('backupEnabled', e.target.checked)} /> 启用每日自动备份</label>
                <label>执行时间（服务器本地时区）<Input type="time" defaultValue={String(settings.backupTime || '02:00')} onBlur={(e) => saveSetting('backupTime', e.target.value || '02:00')} /></label>
                <label>自动备份范围
                  <Select value={String(settings.backupType || 'light')} onChange={(e) => saveSetting('backupType', e.target.value)}>
                    <option value="light">轻量（不含本地安装包）</option><option value="full">完整本地备份</option>
                  </Select>
                </label>
                <label>保留最近自动备份份数<Input type="number" min={1} defaultValue={Number(settings.backupKeep || 7)} onBlur={(e) => saveSetting('backupKeep', Number(e.target.value) || 7)} /></label>
                <label className="md:col-span-2">远程备份写入目标（备份仍先落本地快照，再写入所选存储）
                  <Select value={String(settings.backupStorageId || '')} onChange={(e) => saveSetting('backupStorageId', e.target.value)}>
                    <option value="">仅写本地目录</option>
                    {(storages || []).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.driver})</option>)}
                  </Select>
                </label>
              </div>
              <div className="hero-actions">
                <Button variant="default" onClick={async () => { try { await api('/api/backups', { method: 'POST', body: JSON.stringify({ type: 'light' }) }); qc.invalidateQueries({ queryKey: ['backups'] }); toast.success('轻量备份已创建'); } catch (e) { toast.error((e as Error).message); } }}>创建轻量备份</Button>
                <Button variant="outline" onClick={async () => { try { await api('/api/backups', { method: 'POST', body: JSON.stringify({ type: 'full' }) }); qc.invalidateQueries({ queryKey: ['backups'] }); toast.success('完整本地备份已创建'); } catch (e) { toast.error((e as Error).message); } }}>创建完整本地备份</Button>
              </div>
              <table className="table">
                <thead><tr><th>时间 / 文件</th><th>范围与位置</th><th>大小</th><th>操作</th></tr></thead>
                <tbody>
                  {(backups || []).map((b: any) => (
                    <tr key={b.id}>
                      <td><div>{new Date(b.created_at).toLocaleString()} {b.origin === 'auto' && <span className="badge ml-1">自动</span>}</div><code className="small">{b.name}</code></td>
                      <td>{b.type === 'full' ? '完整（含本地安装包）' : '轻量（不含安装包）'}<div className="small text-[var(--muted)]">{b.hasRemote ? '含远程副本' : '仅本地'}</div></td>
                      <td>{formatBytes(b.size)}</td>
                      <td>
                        <Button size="sm" variant="ghost" onClick={async () => {
                          try {
                            const blob = await fetchFileBlob(`/api/backups/${b.id}/download`);
                            const u = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = u; a.download = b.name; a.click(); URL.revokeObjectURL(u);
                          } catch (e) { toast.error((e as Error).message); }
                        }}>下载</Button>
                        <Button size="sm" variant="ghost" className="danger-text" onClick={async () => {
                          const summary = `备份时间：${new Date(b.created_at).toLocaleString()}\n范围：${b.type === 'full' ? '完整（含本地包）' : '轻量'}\n应用 ${b.manifest_json ? JSON.parse(b.manifest_json).counts?.apps : '-'} 个。\n\n恢复前自动备份当前数据库并进入维护模式，将覆盖应用/构建/源/Token/设置记录。确认继续？`;
                          if (!confirm(summary)) return;
                          try { const r = await api<any>(`/api/backups/${b.id}/restore`, { method: 'POST' }); toast.success(`恢复完成：缺失物理文件 ${r.missingFiles.length} 个，安全快照 ${r.safetyBackup}`); qc.invalidateQueries(); } catch (e) { toast.error((e as Error).message); }
                        }}>恢复</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {tab === 'about' && (
            <div className="form-body">
              <p>服务状态：{health?.ok ? '正常' : '未知'} · 名称：{health?.name || 'Distly'} · 版本：{about?.version || health?.version || '0.1.0'}</p>
              {about && (
                <div className="grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
                  <div className="rounded bg-[var(--surface-2)] p-2">应用数<strong className="block text-lg">{about.apps}</strong></div>
                  <div className="rounded bg-[var(--surface-2)] p-2">版本数<strong className="block text-lg">{about.versions}</strong></div>
                  <div className="rounded bg-[var(--surface-2)] p-2">构建数<strong className="block text-lg">{about.builds}</strong></div>
                  <div className="rounded bg-[var(--surface-2)] p-2">存储占用<strong className="block text-lg">{formatBytes(about.storageBytes)}</strong></div>
                </div>
              )}
              {about && <p className="text-xs text-[var(--muted)]">运行时间 {Math.floor(about.uptimeSeconds / 60)} 分钟 · {about.runtime} · 仓库：<a className="link-btn" href={about.repository} target="_blank" rel="noreferrer">{about.repository}</a></p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
