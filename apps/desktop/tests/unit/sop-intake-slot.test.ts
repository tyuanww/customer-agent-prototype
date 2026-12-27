import { createElement } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DashboardSopNode } from '../../src/shared/dashboard-ops-loop';
import { DashboardApp } from '../../src/renderer/DashboardApp';
import type { PageUseSnapshot } from '../../src/shared/page-use';
import type { WorkbenchMode } from '../../src/shared/workbench-mode';

const snapshot: PageUseSnapshot = {
  phase: 'ready',
  epoch: 1,
  settings: {
    accessRevision: 1,
    expiresAt: null,
    grants: { state: 'closed', recovery: null },
    accounts: 'closed',
  },
  sop: {
    state: 'open',
    nodes: [{
      nodeId: 'synthetic-step',
      parentNodeId: null,
      title: '合成售后步骤',
      body: '核对合成请求。',
      sortKey: 0,
      version: 1,
      lifecycle: 'active',
    }],
  },
};

afterEach(() => {
  delete window.dashboardWorkbench;
  delete window.dashboardPageUse;
  delete window.dashboardOps;
});

it('keeps a write receipt if reloading SOP fails and clears it on session replacement', async () => {
  window.dashboardWorkbench = { mode: async () => ({ ok: true, kind: 'legacy' }) };
  let changed!: (next: PageUseSnapshot) => void;
  window.dashboardPageUse = {
    current: async () => snapshot,
    onChanged: listener => { changed = listener; return () => undefined; },
  };
  let finish!: (node: DashboardSopNode) => void;
  window.dashboardOps = {
    sopPatch: () => new Promise(resolve => { finish = resolve; }),
    retrieval: vi.fn(), sopCatalog: vi.fn(), sopImport: vi.fn(), sopDelete: vi.fn(),
    scriptDelete: vi.fn(), softwareCatalog: vi.fn(), softwareOpenDownload: vi.fn(),
  };
  render(createElement(DashboardApp));
  await act(async () => {});
  fireEvent.click(screen.getByRole('tab', { name: 'SOP' }));
  fireEvent.click(screen.getByTestId('sop-update'));
  if (snapshot.phase !== 'ready' || snapshot.sop.state !== 'open') throw new Error('expected an open catalog');
  const updated = snapshot.sop.nodes[0]!;
  const unavailable = { ...snapshot, sop: { state: 'unavailable' as const } };
  act(() => changed(unavailable));
  await act(async () => finish(updated));
  expect(screen.getByText('已更新「合成售后步骤」。')).toBeVisible();
  expect(screen.queryByTestId('sop-library-list')).toBeNull();
  act(() => changed({ ...unavailable, epoch: snapshot.epoch + 1 }));
  expect(screen.queryByText('已更新「合成售后步骤」。')).toBeNull();
});

const modes: WorkbenchMode[] = [
  { kind: 'legacy' },
  { kind: 'faq-v2', manualSopEntry: false },
  { kind: 'product-remote', manualSopEntry: false },
];

it.each(modes)('keeps the legacy SOP catalog isolated in $kind mode', async (mode) => {
  window.dashboardWorkbench = { mode: async () => ({ ok: true, ...mode }) };
  window.dashboardPageUse = { current: async () => snapshot, onChanged: () => () => undefined };
  render(createElement(DashboardApp));
  await act(async () => {});

  fireEvent.click(screen.getByRole('tab', { name: 'SOP' }));
  if (mode.kind === 'legacy') {
    expect(screen.getByText('合成售后步骤')).toBeVisible();
    expect(screen.getByRole('button', { name: '上传' })).toBeEnabled();
  } else {
    expect(screen.getByText('工作台尚未开放 SOP 学习与执行。')).toBeVisible();
    expect(screen.queryByText('合成售后步骤')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上传' })).not.toBeInTheDocument();
  }
});
