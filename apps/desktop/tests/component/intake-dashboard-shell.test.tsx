import { readFileSync } from 'node:fs';
import { StrictMode } from 'react';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { DashboardApp } from '../../src/renderer/DashboardApp';
import { readIntakePreviewPage } from '../../src/renderer/features/dashboard/intake-destinations';
import { ContentIntakePermissions } from '../../src/main/content-intake-permissions';
import { intakePermissionsData } from '../fixtures/intake-permissions-data';
import { DASHBOARD_WINDOW_TITLE } from '../../src/shared/dashboard-window';
import type { PageUseSnapshot } from '../../src/shared/page-use';
import { observeSessionJob } from '../../src/shared/product-session';
import type { SeatSelfPasswordApi, SeatSelfPasswordReply } from '../../src/shared/seat-self-password';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The workbench surface is Radix mauve-1 in each theme (styles/radix-palette.css). jsdom does
// not resolve custom properties: a computed background reads the token itself, or transparent
// where the rule sits behind a selector jsdom cannot match (`:has`), letting the surface behind
// show through. A real engine resolves mauve-1; the e2e specs cover that.
const SURFACE_LIGHT = ['var(--wb-surface)', 'rgba(0, 0, 0, 0)', 'rgb(253, 252, 253)'];
const SURFACE_DARK = ['var(--wb-surface)', 'rgba(0, 0, 0, 0)', 'rgb(18, 17, 19)'];
function expectSurface(element: Element, theme: 'light' | 'dark') {
  expect(theme === 'light' ? SURFACE_LIGHT : SURFACE_DARK).toContain(getComputedStyle(element).backgroundColor);
}

function allowGrant() {
  window.dashboardContent = {
    session: async () => ({
      ok: true,
      enabled: true,
      signedIn: true,
      role: 'owner',
      displayName: '合成管理员',
      job: observeSessionJob({
        title: '客服总监',
        directory: [{ name: '客服总监', enabled: true }],
        actions: { query: true, import: true, publish: true, rollback: true },
      }),
    }),
    parseUpload: async () => ({ ok: false as const, code: 'UNAVAILABLE', message: '服务暂不可用，请重试' }),
    publishDraft: async () => ({ ok: false as const, code: 'UNAVAILABLE', message: '服务暂不可用，请重试' }),
    rollbackPrevious: async () => ({ ok: false as const, code: 'UNAVAILABLE', message: '服务暂不可用，请重试' }),
    cancelInFlight: async () => ({ ok: true as const }),
  };
}

function installShippedDashboardCss() {
  if (document.getElementById('shipped-dashboard.css')) return;
  for (const file of [
    'src/renderer/features/dashboard/intake-management.css',
    'src/renderer/styles/dashboard.css',
    'src/renderer/features/dashboard/workbench-v9.css',
    'src/renderer/features/dashboard/desk-chrome.css',
    'src/renderer/styles/radix-palette.css',
    'src/renderer/styles/workbench-tokens.css',
    'src/renderer/styles/workbench-shell.css',
  ]) {
    const node = document.createElement('style');
    node.id = `shipped-${file.split('/').pop()}`;
    node.textContent = readFileSync(resolve(desktopRoot, file), 'utf8');
    document.head.appendChild(node);
  }
}

function cleanupDashboardWithWindowBridges() {
  cleanup();
  delete window.dashboardIntake;
  delete window.dashboardIntakeCatalog;
  delete window.dashboardContent;
  delete window.dashboardSeatSelfPassword;
  delete window.dashboardPermissions;
  delete window.dashboardPageUse;
  vi.unstubAllGlobals();
}

function showPermissionsNav() {
  window.dashboardPageUse = {
    current: async () => ({
      phase: 'ready' as const,
      epoch: 1,
      settings: {
        accessRevision: 1,
        expiresAt: '2026-11-05T11:00:00Z',
        grants: { state: 'open' as const, body: null },
        accounts: 'open' as const,
      },
      sop: { state: 'closed' as const },
    }),
    onChanged: () => () => undefined,
  };
}

afterEach(cleanupDashboardWithWindowBridges);

it('reads startup access, session and mode once in StrictMode', async () => {
  allowGrant();
  showPermissionsNav();
  const read = vi.spyOn(window.dashboardPageUse!, 'current');
  const session = vi.spyOn(window.dashboardContent!, 'session');
  const mode = vi.fn(async () => ({ ok: true, kind: 'faq-v2', manualSopEntry: false } as const));
  window.dashboardWorkbench = { mode };
  try {
    render(<StrictMode><DashboardApp /></StrictMode>);
    await screen.findByTestId('nav-settings');
    expect([read.mock.calls.length, session.mock.calls.length, mode.mock.calls.length]).toEqual([1, 1, 1]);
  } finally {
    delete window.dashboardWorkbench;
  }
});

it('never reopens account settings from an initial read that finishes after revocation', async () => {
  allowGrant();
  showPermissionsNav();
  const initial = await window.dashboardPageUse!.current();
  let finish!: (value: PageUseSnapshot) => void;
  const pending = new Promise<PageUseSnapshot>(resolve => { finish = resolve; });
  let change: (snapshot: PageUseSnapshot) => void = () => undefined;
  window.dashboardPageUse = {
    current: () => pending,
    onChanged: listener => { change = listener; return () => undefined; },
  };
  render(<DashboardApp />);
  await screen.findByTestId('nav-overview');
  act(() => change({ phase: 'signed-out' }));
  await act(async () => { finish(initial); });
  expect(screen.queryByTestId('nav-settings')).not.toBeInTheDocument();
});

it('reuses workspace chrome and theme without mounting legacy modules or calling their session API', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const legacySession = vi.fn(async () => ({
    ok: true as const,
    enabled: true,
    signedIn: true,
    role: 'owner' as const,
    displayName: '合成管理员',
    job: observeSessionJob({
      title: '客服总监',
      directory: [{ name: '客服总监', enabled: true }],
      actions: { query: true, import: true, publish: true, rollback: true },
    }),
  }));
  window.dashboardContent = { session: legacySession } as unknown as typeof window.dashboardContent;
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }),
    current: async () => ({ ok: false, code: 'UNAVAILABLE', message: '合成管理会话暂不可用', view: null }),
    command: async () => ({ ok: false, code: 'UNAVAILABLE', message: '合成管理会话暂不可用', view: null }), onInvalidated: () => () => undefined };
  render(<DashboardApp />);
  const shell = await screen.findByTestId('dashboard-shell');
  await waitFor(() => expect(document.title).toBe(DASHBOARD_WINDOW_TITLE));
  await waitFor(() => expect(within(shell).getAllByRole('tab').filter((tab) => tab.getAttribute('data-testid')?.startsWith('nav-'))).toHaveLength(4));
  expect(screen.queryByRole('tab', { name: '设置' })).not.toBeInTheDocument();
  expect(screen.queryByRole('group', { name: '内容管理工作区' })).not.toBeInTheDocument();
  expect(screen.getByTestId('nav-overview')).toHaveAttribute('aria-selected', 'true');
  await user.click(screen.getByTestId('nav-wording'));
  const tab = screen.getByTestId('nav-wording');
  expect(tab).toHaveAttribute('aria-selected', 'true');
  for (const [key,module] of [['ArrowDown','sop'],['ArrowUp','wording'],['Home','overview'],['End','materials']]) {
    fireEvent.keyDown(screen.getByTestId('nav-wording'), { key });
    expect(screen.getByTestId('dashboard-content')).toHaveAttribute('data-active-module', module);
  }
  for (const id of ['overview','wording','sop']) await user.click(screen.getByTestId(`nav-${id}`));
  await user.click(screen.getByTestId('dashboard-theme-trigger'));
  await user.click(screen.getByTestId('dashboard-theme-dark'));
  expect(shell).toHaveAttribute('data-theme', 'dark');
  expect(document.documentElement.style.colorScheme).toBe('dark');
  fireEvent.focus(window);
  expect(legacySession).toHaveBeenCalled();
  expect(screen.queryByTestId('overview-kpi-source')).not.toBeInTheDocument();
  expect(screen.getByTestId('module-sop')).toBeInTheDocument();
});

it('opens the five-page shell without waiting on the intake mode lookup', async () => {
  window.dashboardIntake = { mode: async () => ({ ok: false, code: 'UNAVAILABLE' }),
    current: vi.fn(), command: vi.fn(async () => ({ ok:false,code:'UNAVAILABLE',message:'无法读取资料',view:null })), onInvalidated: () => () => undefined } as unknown as typeof window.dashboardIntake;
  render(<DashboardApp />);
  expect(await screen.findByTestId('dashboard-shell')).toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(window.dashboardIntake!.command).toHaveBeenCalledWith({ action:'list', next:false });
});

it('preserves an unsaved permission preview across outer navigation',async()=>{
  const fixture=intakePermissionsData(),owner=new ContentIntakePermissions(fixture.session),user=userEvent.setup();
  window.dashboardPermissions={current:async()=>({ok:true,view:owner.view()}),command:async c=>({ok:true,view:await owner.command(c)}),onInvalidated:fn=>owner.subscribe(fn)};
  showPermissionsNav();
  window.dashboardIntake={mode:async()=>({ok:true,enabled:true}),current:async()=>({ok:false,code:'UNAVAILABLE',message:'未读取资料',view:null}),command:async()=>({ok:false,code:'UNAVAILABLE',message:'未读取资料',view:null}),onInvalidated:()=>()=>undefined};
  try{installShippedDashboardCss();allowGrant();render(<DashboardApp/>);
    expect(await screen.findByTestId('nav-settings')).toHaveAttribute('data-nav-group','治理与架构');
    expect(screen.getAllByRole('tab').filter((tab) => tab.getAttribute('data-testid')?.startsWith('nav-'))).toHaveLength(5);
    await user.click(screen.getByTestId('nav-wording'));
    fireEvent.keyDown(screen.getByTestId('nav-wording'), { key: 'ArrowDown' });
    expect(screen.getByTestId('dashboard-content')).toHaveAttribute('data-active-module', 'sop');
    expect(screen.queryByRole('group',{name:'内容管理工作区'})).not.toBeInTheDocument();
    await user.click(screen.getByTestId('nav-settings'));
    const permissionsPage = document.querySelector('.desk-permissions-page');
    const permissionsColumn = document.querySelector('.desk-permissions');
    if (!(permissionsPage instanceof HTMLElement) || !(permissionsColumn instanceof HTMLElement)) throw new Error('missing permissions page');
    const content = screen.getByTestId('dashboard-content');
    expectSurface(content, 'light');
    expectSurface(permissionsPage, 'light');
    expect(getComputedStyle(permissionsPage).minHeight).toBe('100%');
    expect(getComputedStyle(permissionsPage).maxWidth).not.toBe('1000px');
    expect(getComputedStyle(permissionsColumn).maxWidth).toBe('1000px');
    expectSurface(permissionsColumn, 'light');
    await screen.findAllByRole('row',{name:/合成坐席/});
    await user.click(screen.getByRole('button',{name:'新增授权'}));
    const person = owner.view().people[0]!;
    await user.click(screen.getByRole('combobox',{name:'成员'}));
    await user.click(await screen.findByRole('option', { name: person.label }));
    await user.click(screen.getByLabelText('生效时间'));
    await user.type(screen.getByLabelText('生效时间'), '2026-10-08 18:00{Enter}');
    await user.click(screen.getByLabelText('失效时间'));
    await user.type(screen.getByLabelText('失效时间'), '2026-10-09 18:00{Enter}');
    await user.type(screen.getByRole('textbox',{name:'授权原因'}),'合成导航保留');await user.click(screen.getByRole('button',{name:'预览权限'}));await screen.findByText('预览，尚未保存');
    await user.click(screen.getByTestId('nav-overview'));await user.click(screen.getByTestId('nav-settings'));
    expect(screen.getByText('预览，尚未保存')).toBeVisible();expect(fixture.grants).toHaveLength(0);
    await user.click(screen.getByRole('button',{name:'返回修改'}));expect(screen.getByRole('textbox',{name:'授权原因'})).toHaveValue('合成导航保留');
  }finally{cleanup();owner.dispose();}
}, 20000);

it('keeps the intake pages inside 980 by 680 in light and dark', async () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  window.dashboardIntake = {
    mode: async () => ({ ok: true, enabled: true }),
    current: async () => ({ ok: false, code: 'UNAVAILABLE', message: '未读取资料', view: null }),
    command: async () => ({ ok: false, code: 'UNAVAILABLE', message: '未读取资料', view: null }),
    onInvalidated: () => () => undefined,
  };
  const owner = new ContentIntakePermissions(intakePermissionsData().session);
  window.dashboardPermissions = { current: async () => ({ ok: true, view: owner.view() }), command: async (command) => ({ ok: true, view: await owner.command(command) }), onInvalidated: (fn) => owner.subscribe(fn) };
  showPermissionsNav();
  window.dashboardSeats = { command: async (intent) => (intent.action === 'list' ? { ok: true, action: 'list' as const, seats: [] } : { ok: false, message: '未保存' }) };
  installShippedDashboardCss();
  document.documentElement.style.width = '980px';
  document.body.style.cssText = 'width:980px;height:680px;margin:0';
  const user = userEvent.setup();
  try {
    render(<DashboardApp />);
    const shell = await screen.findByTestId('dashboard-shell');
    shell.style.width = '980px';
    shell.style.height = '680px';
    const content = screen.getByTestId('dashboard-content');
    const pages = ['overview', 'wording', 'sop', 'materials', 'settings'] as const;
    for (const theme of ['light', 'dark'] as const) {
      await user.click(screen.getByTestId('dashboard-theme-trigger'));
      await user.click(screen.getByTestId(`dashboard-theme-${theme}`));
      expect(shell).toHaveAttribute('data-theme', theme);
      if (theme === 'dark') {
        await waitFor(() => expectSurface(content, 'dark'));
      }
      for (const page of pages) {
        await user.click(screen.getByTestId(`nav-${page}`));
        expect(content).toHaveAttribute('data-active-module', page);
        expect(content.scrollWidth).toBeLessThanOrEqual(Math.max(content.clientWidth, 980));
        expect(shell.scrollWidth).toBeLessThanOrEqual(Math.max(shell.clientWidth, 980));
      }
    }
    expect(getComputedStyle(content).overflowX).toBe('hidden');
    await user.click(screen.getByTestId('nav-sop'));
    expect(screen.getByTestId('module-sop')).toHaveTextContent('工作台尚未开放 SOP 学习与执行。');
    await user.click(screen.getByTestId('nav-wording'));
    expect(screen.getByRole('region', { name: '可用话术目录' })).toBeInTheDocument();
    await user.click(screen.getByTestId('nav-settings'));
    expect(content).toHaveAttribute('data-active-module', 'settings');
  } finally {
    owner.dispose();
    delete window.dashboardSeats;
    document.documentElement.style.width = '';
    document.body.style.cssText = '';
  }
});

function expectVisibleFocus(element: HTMLElement) {
  expect(element).toHaveFocus();
  const style = getComputedStyle(element);
  expect(style.outlineStyle === 'none' && style.outlineWidth === '0px').toBe(false);
}

async function tabUntil(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  (document.activeElement as HTMLElement | null)?.blur?.();
  for (let step = 0; step < 60 && document.activeElement !== target; step += 1) await user.tab();
  expectVisibleFocus(target);
}

it.each(['light', 'dark'] as const)('keeps add, grant and seat dialog keyboard flows usable at 980 by 680 in %s mode', async (theme) => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  window.dashboardIntake = {
    mode: async () => ({ ok: true, enabled: true }),
    current: async () => ({ ok: false, code: 'UNAVAILABLE', message: '未读取资料', view: null }),
    command: async () => ({ ok: false, code: 'UNAVAILABLE', message: '未读取资料', view: null }),
    onInvalidated: () => () => undefined,
  };
  const owner = new ContentIntakePermissions(intakePermissionsData().session);
  window.dashboardPermissions = { current: async () => ({ ok: true, view: owner.view() }), command: async (command) => ({ ok: true, view: await owner.command(command) }), onInvalidated: (fn) => owner.subscribe(fn) };
  showPermissionsNav();
  window.dashboardSeats = { command: async (intent) => (intent.action === 'list' ? { ok: true, action: 'list' as const, seats: [] } : { ok: false, message: '未保存' }) };
  installShippedDashboardCss();
  allowGrant();
  document.documentElement.style.width = '980px';
  document.body.style.cssText = 'width:980px;height:680px;margin:0';
  const user = userEvent.setup();
  try {
    render(<DashboardApp />);
    const shell = await screen.findByTestId('dashboard-shell');
    shell.style.width = '980px';
    shell.style.height = '680px';
    const content = screen.getByTestId('dashboard-content');
    await user.click(screen.getByTestId('dashboard-theme-trigger'));
    await user.click(screen.getByTestId(`dashboard-theme-${theme}`));
    expect(shell).toHaveAttribute('data-theme', theme);
    if (theme === 'dark') await waitFor(() => expectSurface(content, 'dark'));

    await user.click(screen.getByTestId('nav-settings'));
    const businessTab = screen.queryByRole('tab', { name: '权限' });
    if (businessTab && businessTab.getAttribute('aria-selected') !== 'true') await user.click(businessTab);
    await screen.findByRole('row', { name: /合成坐席/ });
    expect(screen.queryByRole('button', { name: '停止等待' })).not.toBeInTheDocument();
    expect(screen.queryByText(/读取资格已到期/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '新增授权' }));
    const grant = screen.getByRole('dialog', { name: '新增授权' });
    await tabUntil(user, within(grant).getByRole('button', { name: '关闭' }));
    await tabUntil(user, within(grant).getByRole('combobox', { name: '成员' }));
    await user.click(within(grant).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '账号' }));
    await user.click(screen.getByRole('button', { name: '新建账号' }));
    const seat = screen.getByRole('dialog', { name: '新建账号' });
    await tabUntil(user, within(seat).getByRole('button', { name: '关闭' }));
    await tabUntil(user, within(seat).getByLabelText('姓名'));
    await user.click(within(seat).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(content.scrollWidth).toBeLessThanOrEqual(Math.max(content.clientWidth, 980));

    await user.click(screen.getByTestId('nav-wording'));
    const retry = await screen.findByRole('button', { name: '重试' });
    await tabUntil(user, retry);
    expect(screen.getByRole('region', { name: '可用话术目录' })).toBeInTheDocument();
    expect(content.scrollWidth).toBeLessThanOrEqual(Math.max(content.clientWidth, 980));
    await user.click(screen.getByTestId('nav-settings'));
    await user.click(screen.getByRole('tab', { name: '权限' }));
    await user.click(screen.getByRole('button', { name: '新增授权' }));
    const person = owner.view().people[0]!;
    await user.click(screen.getByRole('combobox', { name: '成员' }));
    await user.click(await screen.findByRole('option', { name: person.label }));
    await user.click(screen.getByLabelText('生效时间'));
    await user.type(screen.getByLabelText('生效时间'), '2026-10-08 10:00{Enter}');
    await user.click(screen.getByLabelText('失效时间'));
    await user.type(screen.getByLabelText('失效时间'), '2026-10-09 10:00{Enter}');
    await user.type(screen.getByRole('textbox', { name: '授权原因' }), '焦点撤销');
    await user.click(screen.getByRole('button', { name: '预览权限' }));
    await screen.findByText('预览，尚未保存');
    expect(owner.view().grants).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '确认保存权限' }));
    await screen.findByText(/本次操作已保存/);
    await user.click(screen.getByRole('button', { name: '刷新权限列表' }));
    await user.click(await screen.findByRole('button', { name: '查看权限' }));
    const revoke = await screen.findByRole('button', { name: '撤销该权限' });
    expect(revoke).toHaveClass('ant-btn-dangerous');
    await tabUntil(user, revoke);
    await user.click(revoke);
    await tabUntil(user, screen.getByRole('textbox', { name: '撤销原因' }));
    await user.type(screen.getByRole('textbox', { name: '撤销原因' }), '合成撤销');
    const confirm = screen.getByRole('button', { name: '确认撤销' });
    expect(confirm).toHaveClass('ant-btn-dangerous');
    await tabUntil(user, confirm);
    expect(screen.queryByText(/读取资格已到期/)).not.toBeInTheDocument();
  } finally {
    owner.dispose();
    delete window.dashboardSeats;
    delete window.dashboardUsageLog;
    document.documentElement.style.width = '';
    document.body.style.cssText = '';
  }
}, 60000);

it('opens 话术库 for page=announce and leaves that URL alone', () => {
  const location = { hostname: '127.0.0.1', search: '?preview=intake&page=announce' };
  expect(readIntakePreviewPage(location, true)).toBe('wording');
  expect(readIntakePreviewPage(location, false)).toBe('wording');
  expect(location.search).toBe('?preview=intake&page=announce');
  expect(readIntakePreviewPage({ hostname: '127.0.0.1', search: '?preview=intake&page=permissions' }, false)).toBe('overview');
  expect(readIntakePreviewPage({ hostname: '127.0.0.1', search: '?preview=intake&page=permissions' }, true)).toBe('settings');
  expect(readIntakePreviewPage({ hostname: '127.0.0.1', search: '?preview=intake&page=settings' }, true)).toBe('settings');
  expect(readIntakePreviewPage({ hostname: '127.0.0.1', search: '?preview=intake&page=materials' }, false)).toBe('materials');
  expect(readIntakePreviewPage({ hostname: 'example.test', search: '?preview=intake&page=wording' }, true)).toBe('overview');
  expect(readIntakePreviewPage({ hostname: '127.0.0.1', search: '?page=announce' }, true)).toBe('overview');
  expect(readIntakePreviewPage({ hostname: 'localhost', search: '?preview=intake&page=nope' }, true)).toBe('overview');
  window.history.replaceState({}, '', '/?preview=intake&page=announce');
  try {
    render(<DashboardApp />);
    expect(screen.getByTestId('dashboard-content')).toHaveAttribute('data-active-module', 'wording');
    expect(screen.getByRole('region', { name: '可用话术目录' })).toBeInTheDocument();
    expect(window.location.search).toBe('?preview=intake&page=announce');
  } finally {
    window.history.replaceState({}, '', '/');
  }
});

it('does not jump to a preview page on a normal settings update', async () => {
  allowGrant();
  window.dashboardPageUse = {
    current: async () => ({
      phase: 'ready', epoch: 1, sop: { state: 'closed' },
      settings: { accessRevision: 1, expiresAt: null, grants: { state: 'open', body: null }, accounts: 'closed' },
    }),
    onChanged: () => () => undefined,
  };
  window.history.replaceState({}, '', '/?page=settings');
  try {
    render(<DashboardApp />);
    expect(await screen.findByRole('tab', { name: '设置' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tabpanel', { name: '工作台' })).toBeVisible();
  } finally {
    window.history.replaceState({}, '', '/');
  }
});

it('removes the selected settings page on revocation and opens only the account tab when authorized', async () => {
  type Ready = Extract<PageUseSnapshot, { phase: 'ready' }>;
  const initial: Ready = {
    phase: 'ready', epoch: 1, sop: { state: 'closed' },
    settings: {
      accessRevision: 1, expiresAt: null, grants: { state: 'open', body: null }, accounts: 'closed',
    },
  };
  let changed: (snapshot: PageUseSnapshot) => void = () => undefined;
  allowGrant();
  window.dashboardPageUse = {
    current: async () => initial,
    onChanged: listener => { changed = listener; return () => undefined; },
  };
  window.history.replaceState({}, '', '/?preview=intake&page=permissions');
  try {
    render(<DashboardApp />);
    expect(await screen.findByRole('tab', { name: '权限' })).toBeVisible();
    expect(screen.queryByRole('tab', { name: '账号' })).not.toBeInTheDocument();

    const closed = { ...initial.settings, grants: { state: 'closed', recovery: '联系管理员。' } } as const;
    act(() => changed({ ...initial, settings: closed }));
    expect(screen.queryByRole('tab', { name: '设置' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('设置分类')).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: '工作台' })).toBeVisible();

    act(() => changed({ ...initial, settings: { ...closed, accounts: 'open' } }));
    expect(await screen.findByRole('tab', { name: '账号' })).toBeVisible();
    expect(screen.queryByRole('tab', { name: '权限' })).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: '设置' })).toBeVisible();
  } finally {
    window.history.replaceState({}, '', '/');
  }
});

it('shows the signed-in account at the bottom of the sidebar and logs out through the dashboard bridge', async () => {
  const user = userEvent.setup();
  allowGrant();
  showPermissionsNav();
  let signedIn = true;
  const changed: { notify: (() => void) | null } = { notify: null };
  const base = window.dashboardContent!;
  const logout = vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE' as const, message: '已退出本机，服务端退出未确认。' }));
  window.dashboardContent = {
    ...base,
    session: async () => signedIn ? base.session() : { ok: true, enabled: true, signedIn: false, role: null, displayName: null, job: null },
    logout,
    onSessionChanged: (listener: () => void) => { changed.notify = listener; return () => { changed.notify = null; }; },
  } as typeof window.dashboardContent;
  render(<DashboardApp />);
  const account = await screen.findByRole('button', { name: '账号信息' });
  await waitFor(() => expect(account).toHaveTextContent('合成管理员'));
  expect(account).toHaveTextContent('客服总监');
  await user.click(await screen.findByTestId('nav-wording'));
  expect(await screen.findByRole('region', { name: '可用话术目录' })).toBeVisible();
  expect(screen.getByTestId('nav-settings')).toBeVisible();
  await user.click(account);
  await user.click(await screen.findByRole('menuitem', { name: /退出登录/ }));
  expect(logout).toHaveBeenCalledWith();
  expect(await screen.findByText('已退出本机，服务端退出未确认。')).toHaveAttribute('role','alert');
  signedIn = false;
  changed.notify?.();
  expect(await screen.findByText('未登录')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '账号信息' })).not.toBeInTheDocument();
  expect(screen.queryByTestId('nav-settings')).not.toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '可用话术目录' })).not.toBeInTheDocument();
  expect(screen.getByTestId('module-signed-out')).toBeVisible();
});


function pendingPasswordReply() {
  let resolve!: (reply: SeatSelfPasswordReply) => void;
  const promise = new Promise<SeatSelfPasswordReply>(complete => { resolve = complete; });
  return { promise, resolve };
}

it('rediscovers the password entry, preserves it on a job update, and discards a late result after session replacement', async () => {
  const user = userEvent.setup();
  allowGrant();
  const base = window.dashboardContent!;
  const events: { notify?: (epoch: number) => void } = {};
  let epoch = 3;
  let job = observeSessionJob(null);
  window.dashboardContent = {
    ...base,
    session: async () => {
      const state = await base.session();
      return state.ok ? { ...state, sessionEpoch: epoch, job } : state;
    },
    onSessionChanged: listener => { events.notify = listener; return () => { delete events.notify; }; },
  };
  const status = pendingPasswordReply();
  let response: Promise<SeatSelfPasswordReply> = Promise.resolve({ phase: 'unavailable' });
  const command = vi.fn<SeatSelfPasswordApi['command']>(() => response);
  window.dashboardSeatSelfPassword = { command };
  render(<DashboardApp />);
  const account = await screen.findByRole('button', { name: '账号信息' });
  await waitFor(() => expect(command).toHaveBeenCalled());
  expect(screen.queryByRole('menuitem', { name: /修改密码/ })).not.toBeInTheDocument();
  response = Promise.resolve({ phase: 'ready' });
  await user.click(account);
  const password = await screen.findByRole('menuitem', { name: /修改密码/ });
  response = status.promise;
  await user.click(password);
  const dialog = await screen.findByRole('dialog', { name: '修改密码' });
  expect(within(dialog).getByRole('status')).toHaveTextContent('正在读取密码状态');
  job = observeSessionJob({ title: '普通客服', directory: [{ name: '普通客服', enabled: true }] });
  await act(async () => { events.notify?.(epoch); });
  expect(account).toHaveTextContent('普通客服');
  expect(dialog).toBeInTheDocument();

  response = Promise.resolve({ phase: 'ineligible' });
  epoch++;
  await act(async () => { events.notify?.(epoch); });
  expect(screen.queryByRole('dialog', { name: '修改密码' })).not.toBeInTheDocument();
  await act(async () => { status.resolve({ phase: 'ready' }); });
  expect(screen.queryByRole('dialog', { name: '修改密码' })).not.toBeInTheDocument();
  await user.click(account);
  expect(screen.queryByRole('menuitem', { name: /修改密码/ })).not.toBeInTheDocument();
});

it('keeps receipt controls through verification and shows its result after closing and reopening', async () => {
  const user = userEvent.setup();
  allowGrant();
  const receipt = pendingPasswordReply();
  let phase: 'unknown' | 'busy' = 'unknown';
  const command = vi.fn<SeatSelfPasswordApi['command']>(async intent => {
    if (intent.action === 'status') return { phase };
    if (intent.action === 'recover') {
      phase = 'busy';
      return receipt.promise;
    }
    throw new Error('unexpected password write');
  });
  window.dashboardSeatSelfPassword = { command };
  render(<DashboardApp />);
  const account = await screen.findByRole('button', { name: '账号信息' });
  const open = async () => {
    await user.click(account);
    await user.click(await screen.findByRole('menuitem', { name: /修改密码/ }));
    return screen.findByRole('dialog', { name: '修改密码' });
  };
  const first = await open();
  await user.click(await within(first).findByRole('button', { name: '核对上次修改' }));
  expect(within(first).queryByRole('button', { name: '保存密码' })).not.toBeInTheDocument();
  expect(within(first).getByRole('status')).toHaveTextContent('正在核对上次修改');
  await user.click(within(first).getByText('关闭', { selector: 'button span' }));
  expect(first).not.toBeInTheDocument();
  const reopened = await open();
  expect(await within(reopened).findByText(/正在确认修改结果/)).toBeInTheDocument();
  await act(async () => { receipt.resolve({ phase: 'changed' }); });
  expect(within(reopened).getByRole('status')).toHaveTextContent('密码已修改。下次登录请使用新密码。');
  expect(within(reopened).queryByRole('button', { name: '保存密码' })).not.toBeInTheDocument();
});
