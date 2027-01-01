import React, { useEffect, useRef, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Boxes, Layers, Menu, Package, Settings as SettingsIcon, Upload, KeyRound, LogOut } from 'lucide-react';
import { Toaster } from 'sonner';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { AppProvider, useApp } from './contexts';
import { UploadPanel } from './components';
import { AppDetailPage, LibraryPage } from './pages-apps';
import { SettingsPage, SourceDetailPage, SourcesPage } from './pages-admin';
import { Button, Dialog, Input } from './components/ui/primitives';

const loginSchema = z.object({
  token: z.string().min(1, '请输入 Token'),
  remember: z.boolean(),
});
type LoginValues = z.infer<typeof loginSchema>;

function Shell() {
  const { auth, health, login, logout, enqueueFiles } = useApp();
  const loc = useLocation();
  const [drawer, setDrawer] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [err, setErr] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const pendingFilesRef = useRef<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { register, handleSubmit, reset } = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { token: '', remember: true },
  });

  const canUpload = auth.role !== 'guest';

  useEffect(() => {
    if (!canUpload) {
      setDragOver(false);
      pendingFilesRef.current = [];
    }
  }, [canUpload]);

  const handleIncomingFiles = (files: File[]) => {
    if (!canUpload || !files.length) return;
    enqueueFiles(files);
  };

  const navItems = [
    { to: '/', label: '全部应用', icon: <Boxes size={17} /> },
    { to: '/sources', label: '软件源', icon: <Layers size={17} /> },
  ];

  return (
    <div
      className="layout"
      onDragOver={(e) => { e.preventDefault(); if (canUpload) setDragOver(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (canUpload) handleIncomingFiles(Array.from(e.dataTransfer.files || []));
      }}
    >
      {canUpload && dragOver && (
        <div className="pointer-events-none fixed inset-4 z-[60] flex items-center justify-center rounded-2xl border-2 border-dashed border-blue-500 bg-blue-500/10 text-base font-semibold text-blue-600 backdrop-blur-sm">
          释放鼠标上传安装包（IPA / APK / DMG / PKG / ZIP）
        </div>
      )}
      <aside className={`sidebar ${drawer ? 'open' : ''}`}>
        <div className="brand"><Package size={22} color="#2563eb" /><span>{health?.name || 'Distly'}</span></div>
        <nav className="nav-list overflow-y-auto" onClick={() => setDrawer(false)}>
          {navItems.map((n) => (
            <Link key={n.to} to={n.to} className={`nav-item ${(n.to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(n.to)) ? 'active' : ''}`}>
              {n.icon}<span>{n.label}</span>
            </Link>
          ))}
        </nav>
        <div className="sidebar-foot">
          <Link to="/settings" className={`nav-item ${loc.pathname.startsWith('/settings') ? 'active' : ''}`} onClick={() => setDrawer(false)}>
            <SettingsIcon size={17} /><span>设置</span>
          </Link>
          <div className="auth-status small">
            {auth.role === 'uploader' ? (
              <span>上传授权: {auth.tokenName || '已授权'}</span>
            ) : auth.role === 'guest' ? (
              <span className="muted">访客模式</span>
            ) : null}
            <div className="health-line muted small">服务端{health?.ok ? '正常' : '未连接'} · v{health?.version || '-'}</div>
          </div>
        </div>
      </aside>
      {drawer && <div className="drawer-mask" onClick={() => setDrawer(false)} />}

      <div className="main-wrap">
        <header className="topbar">
          <button className="icon-btn menu-btn" onClick={() => setDrawer(!drawer)} aria-label="菜单"><Menu size={20} /></button>
          <div className="topbar-crumb">{loc.pathname.startsWith('/settings') ? '设置' : loc.pathname.startsWith('/sources') ? '软件源' : loc.pathname.startsWith('/apps') ? '应用详情' : '应用库'}</div>
          <div className="topbar-actions">
            {canUpload && loc.pathname !== '/' && !loc.pathname.startsWith('/sources') && !loc.pathname.startsWith('/settings') && (
              <>
                <input ref={fileInputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files) handleIncomingFiles(Array.from(e.target.files)); e.target.value = ''; }} />
                <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}><Upload size={14} /> 上传</Button>
              </>
            )}
            {auth.role === 'guest' ? (
              <Button variant="default" size="sm" onClick={() => setAuthOpen(true)}><KeyRound size={14} /> 授权入口</Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={logout}><LogOut size={14} /> 退出登录</Button>
            )}
          </div>
        </header>
        <main className="content">
          <Routes>
            <Route path="/" element={<LibraryPage />} />
            <Route path="/apps/:id" element={<AppDetailPage />} />
            <Route path="/sources" element={<SourcesPage />} />
            <Route path="/sources/:slug" element={<SourceDetailPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </main>
      </div>
      {canUpload && <UploadPanel />}
      <Toaster position="top-right" richColors closeButton />

      <Dialog
        open={authOpen}
        onOpenChange={setAuthOpen}
        title="输入访问 / 上传 / 管理 Token"
        footer={
          <>
            <Button variant="outline" onClick={() => setAuthOpen(false)}>取消</Button>
            <Button
              variant="default"
              onClick={handleSubmit(async (v) => {
                try {
                  await login(v.token, v.remember);
                  setAuthOpen(false);
                  reset();
                  setErr('');
                  if (pendingFilesRef.current.length) {
                    enqueueFiles(pendingFilesRef.current);
                    pendingFilesRef.current = [];
                  }
                } catch (e) {
                  setErr((e as Error).message);
                }
              })}
            >
              确认授权
            </Button>
          </>
        }
      >
        <form className="form-body" onSubmit={handleSubmit(async () => {})}>
          <p className="muted small">登录后浏览器仅持有 HttpOnly 会话 Cookie，不会将原始 Token 写入 localStorage。关闭浏览器标签后是否保留登录取决于下方选项。</p>
          <Input type="password" placeholder="dst_up_… 或管理 Token" autoComplete="off" {...register('token')} />
          <label className="row-label">
            <input type="checkbox" {...register('remember')} /> 记住登录（7 天内跨浏览器重启保留会话 Cookie）
          </label>
          {err && <div className="error-text small">{err}</div>}
        </form>
      </Dialog>
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </AppProvider>
  );
}
