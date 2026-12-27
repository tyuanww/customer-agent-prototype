import { lazy, Suspense, useEffect, useState } from 'react';
import { FoxApp } from './FoxApp';
import { QueryApp } from './QueryApp';
import { isIntakePreview } from './lib/window-role';
import type { RendererRole } from '@shared/overlay-events';

const DashboardApp = lazy(async () => {
  const module = await import('./DashboardApp');
  if (isIntakePreview(window.location)) {
    try {
      const preview = await import('./intake-review-bridge');
      preview.installIntakeReviewBridge();
    } catch {
      console.warn('工作台预览资料加载失败。');
    }
  }
  return { default: module.DashboardApp };
});

const LoginApp = lazy(async () => {
  const module = await import('./LoginApp');
  return { default: module.LoginApp };
});

const SopApp = lazy(async () => {
  const module = await import('./SopApp');
  return { default: module.SopApp };
});

export function App({ role }: { role: RendererRole }) {
  if (role === 'fox') return <FoxApp />;
  if (role === 'query') return <QueryEntry />;
  const WindowApp = role === 'dashboard' ? DashboardApp : role === 'sop' ? SopApp : LoginApp;
  return <Suspense fallback={null}><WindowApp /></Suspense>;
}

/** Resolve Main's profile before mounting query effects; a failed handshake must
 * never fall back to fixture search or activate the legacy network path. */
function QueryEntry() {
  const [mode, setMode] = useState<boolean | null>(null);
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let alive = true;
    const api = window.customerAgent?.intakeQuery;
    if (!api) { setMode(false); return; }
    setError(false);
    void Promise.resolve().then(() => alive ? api.mode() : undefined).then(result => {
      if (!alive) return;
      if (result?.ok) setMode(result.enabled); else setError(true);
    }).catch(() => { if (alive) setError(true); });
    return () => { alive = false; };
  }, [attempt]);
  if (mode !== null) return <QueryApp intake={mode} />;
  return <div role="status">{error ? <>查询入口暂不可用 <button onClick={() => retry(x => x + 1)}>重试</button></> : '正在准备查询…'}</div>;
}
