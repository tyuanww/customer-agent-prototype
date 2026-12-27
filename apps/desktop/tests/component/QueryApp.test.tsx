import type { ProductAnnounceContentUpdate, ProductAnnounceInvalidation } from '../../src/shared/product-announce';
import {
  emptyIntakeQueryContext,
  intakeQueryFailure,
  type IntakeQueryApi,
  type IntakeQueryContext,
  type IntakeQueryInvalidationEvent,
  type IntakeQueryResult,
  type IntakeQueryRow,
  type IntakeSopCandidatesEvent,
} from '../../src/shared/content-intake-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryApp } from '../../src/renderer/QueryApp';
import { SYNTHETIC_SCRIPTS } from '../../src/renderer/data/synthetic-scripts';
import {
  COPY_SUCCESS_MESSAGE,
  EMPTY_QUERY_MESSAGE,
  MAX_QUERY_CHARS,
  QUERY_TOO_LONG_MESSAGE,
} from '../../src/shared/contracts';
import {
  FORBIDDEN_INACCURACY_STATUS_PHRASES,
  SCRIPT_INACCURACY_ACTION_LABEL,
  SCRIPT_INACCURACY_RECORDED_STATUS,
} from '../../src/renderer/features/search/query-view';
import type { QueryLayoutAck, QueryLayoutRequest } from '../../src/shared/query-layout';
import type { ProductCopyRequest, ProductInaccuracyRequest, ProductInaccuracyResult, ProductSearchRequest, ProductSearchResult } from '../../src/shared/product-search';
import { productCatalogEntries } from '../../src/shared/product-catalog';
import { observeSessionJob, type ProductSessionApi, type ProductSessionResult } from '../../src/shared/product-session';
import {
  IDENTITY_FOX_VISUAL_TRANSFORM,
  type OverlayCommand,
  type WindowContext,
} from '../../src/shared/overlay-events';
import { applyOverlayEvent, createInitialOverlayState, overlaySnapshot, type OverlayState } from '../../src/shared/overlay-machine';

const copyText = vi.fn();
const getWindowContext = vi.fn();
const openSearch = vi.fn();
const openDashboard = vi.fn();
const dismiss = vi.fn();
const reportUiPhase = vi.fn();
const reportHandoffMilestone = vi.fn();
const reportOverlayEvent = vi.fn();
const reportQueryLayout = vi.fn<(request: QueryLayoutRequest) => Promise<QueryLayoutAck>>();
const resizeQuery = vi.fn();
const moveFoxBy = vi.fn();
const setFoxPeek = vi.fn();
const sopOpen = vi.fn();
const sopEntryAvailable = vi.fn();
const sopResumeAvailable = vi.fn();
const commandListeners = new Set<(command: OverlayCommand) => void>();
const queryWindow = { role: 'query', phase: 'SEARCH_INPUT', platform: 'darwin', testHarness: false } as const;
const queryShortcut = { registered: true, accelerator: 'CommandOrControl+Shift+Space', message: '' };

function dispatchAnimationEnd(target: Element, animationName: string): void {
  const event = new Event('animationend', { bubbles: true });
  Object.defineProperty(event, 'animationName', { value: animationName });
  fireEvent(target, event);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function dispatchOverlay(...commands: (() => OverlayCommand)[]) {
  act(() => {
    for (const listener of commandListeners) {
      for (const create of commands) listener(create());
    }
  });
}

function lastLayoutRequest() {
  const request = reportQueryLayout.mock.lastCall?.[0];
  if (!request) throw new Error('Expected a query layout request');
  return request;
}

function dispatchLayoutAck(
  sessionId: number, sequence: number, height: number,
  phase: 'EMPTY' | 'RESULTS' = 'RESULTS', resizeEdge: 'bottom' | 'top' = 'bottom',
) {
  dispatchOverlay(() => ({
    type: 'query-layout-ack', sessionId, sequence, height, width: 600, resizeEdge,
    phase, resultCount: phase === 'EMPTY' ? 0 : 3,
  }));
}

function layoutReply(
  { sessionId, sequence, phase, resultCount }: Pick<QueryLayoutRequest, 'sessionId' | 'sequence' | 'phase' | 'resultCount'>,
  height: number,
) {
  return { ok: true, sessionId, sequence, phase, resultCount, height, width: 600, resizeEdge: 'bottom' as const };
}

function collapseCommand(anchor: 'left' | 'right' = 'left', animate = false): OverlayCommand {
  return {
    type: 'collapse', anchor, dockEdge: 'none', animate,
    handoffCenterX: anchor === 'left' ? 44 : 556, handoffCenterY: 44, viewport: { width: 600, height: 88 },
  };
}

function activateQuery(anchor: 'left' | 'right' = 'left') {
  dispatchOverlay(() => ({ type: 'activate-search', anchor, animate: false }));
}

function activateQueryIfParked() {
  if (queryShell().getAttribute('data-parked') === 'true') {
    activateQuery();
  }
}

async function waitForInitialSnapshot() {
  await waitFor(() => {
    expect(queryShell()).not.toHaveAttribute(
      'data-window-generation',
      '0',
    );
  });
}

function activeQuerySnapshot(handoffId = 1) {
  const initial = createInitialOverlayState({
    sessionEpoch: 1,
    generation: 2,
    windowGeneration: 1,
    releaseId: 'rel_synthetic',
  });
  return overlaySnapshot({
    ...initial,
    phase: 'active',
    activeSurface: 'query',
    focusIntent: 'query',
    handoff: { ...initial.handoff, id: handoffId, sequence: handoffId, mode: 'none' },
  });
}

const { click, change, keyDown } = fireEvent;
const { getByTestId, findByTestId, findByRole, getByRole, findByText, getByText } = screen;
const sampleId = '11111111-1111-4111-8111-111111111111';
const sampleQuery = '合成客户问题';
const reportError = '话术反馈未记录，请联系话术师。';
const scopeLoading = '正在更新查询范围，请稍后查询。';
const serviceError = '服务暂不可用，请重试';
const updateBanner = 'announce-content-updated-banner';
const sessionReady = 'session-notice-success';
const firstCopyId = 'copy-button-1';
const cleanserQuery = '澄芽氨基酸洁面怎么用';
const staleNotice = '当前版本已失效，请重新核验';
const lunchQuery = '今天中午虚构星球食堂有没有排骨汤';
const expiryNotice = '资料资格过期了，请稍后重试。';
const renderQuery = () => render(<QueryApp />);
function expectFocus(node: HTMLElement) {
  expect(node).toHaveFocus();
}
function expectValue(node: HTMLElement, value: string) {
  expect(node).toHaveValue(value);
}
function expectVisible(element: HTMLElement) {
  expect(element).toBeVisible();
}
function expectText(node: Element | null, text: string | RegExp) {
  expect(node).toHaveTextContent(text);
}
function expectPresent(element: HTMLElement) {
  expect(element).toBeInTheDocument();
}
function expectAbsent(testId: string) {
  expect(screen.queryByTestId(testId), testId).not.toBeInTheDocument();
}
function expectTextAbsent(text: string | RegExp) {
  expect(screen.queryByText(text), String(text)).not.toBeInTheDocument();
}
const buttonNamed = (name: string | RegExp) => getByRole('button', { name });
const findFirstCopy = () => findByTestId(firstCopyId);
const scopeButton = () => buttonNamed('查询范围');
const loginButton = () => buttonNamed('登录');
const firstCopyButton = () => getByTestId(firstCopyId);
const findLogout = () => findByRole('button', { name: /· 退出$/ });
const resizeGrip = () => getByTestId('query-resize-grip');
const queryShell = () => getByTestId('query-shell');
const firstReportButton = () => getByTestId('report-inaccuracy-button-1');
const questionInput = () => getByTestId('question-input');
const searchButton = () => getByTestId('search-button');

function renderWithUser() {
  const user = userEvent.setup();
  renderQuery();
  return user;
}
function changeQuestion(value: string) {
  change(questionInput(), { target: { value } });
}
function expectShellData(name: string, value: string, shell = queryShell()) {
  expect(shell).toHaveAttribute(`data-${name}`, value);
}
function expectContent(testId: string, content: string) {
  expect(getByTestId(testId), testId).toHaveTextContent(content);
}
function expectNoCalls(mock: unknown) {
  expect(mock).not.toHaveBeenCalled();
}
function expectCalls(mock: unknown, count: number) {
  expect(mock).toHaveBeenCalledTimes(count);
}
function expectOneCall(mock: unknown) {
  expect(mock).toHaveBeenCalledOnce();
}
function expectReportRecorded() {
  expect(getByTestId('report-status-1')).toHaveTextContent(SCRIPT_INACCURACY_RECORDED_STATUS);
}

async function renderAndSearch(question: string) {
  const user = renderWithUser();
  activateQueryIfParked();
  await user.type(questionInput(), question);
  await user.click(searchButton());
  return user;
}

async function renderCleanserResults() {
  const user = renderWithUser();
  await searchCleanser(user);
  return user;
}

async function searchCleanser(
  user: ReturnType<typeof userEvent.setup>,
  requireSnapshot = true,
) {
  if (requireSnapshot) {
    await waitForInitialSnapshot();
  }
  activateQueryIfParked();
  await user.type(questionInput(), cleanserQuery);
  await user.click(searchButton());
  await findFirstCopy();
}

function productSearchReply(
  request: ProductSearchRequest,
  { noHit = false, queryId = sampleId, telemetryStatus = 'recorded' }: {
    noHit?: boolean;
    queryId?: string;
    telemetryStatus?: 'recorded' | 'collection_disabled';
  } = {},
): Extract<ProductSearchResult, { ok: true }> {
  return {
    ok: true, sessionEpoch: request.sessionEpoch, generation: request.generation, queryId,
    hitStatus: noHit ? 'no_hit' : 'hit', releaseId: 'rel-synthetic', telemetryStatus,
    candidates: noHit ? [] : [{
      rank: 1, release_id: 'rel-synthetic', script_id: 'script-synthetic', script_version: 1,
      content_hash: 'a'.repeat(64), title: '合成发货', category: 'presale', answer_text: '合成订单 {订单号}',
      platform_scope: request.platform === 'douyin' ? ['douyin'] : request.platform === 'qianniu' ? ['qianniu'] : ['qianniu', 'douyin'],
      product_scope_type: 'storewide', product_scope_refs: [], effective_from: '2026-01-01T00:00:00Z', effective_to: null,
      intent_taxonomy_version: 'itax_synthetic_v1', intent_id: 'intent_synthetic_shipping', risk_level: 'low',
      risk_categories: [], has_conflict: false, placeholder_keys: ['order_id'],
    }],
  };
}

function unsignedProductSession() {
  return {
    ok: true as const, enabled: true, signedIn: false, sessionEpoch: 1,
    userId: null, role: null, authMode: null, expiresAt: null, displayName: null,
  };
}

function mockProductSession(
  session: ProductSessionResult | ReturnType<typeof unsignedProductSession>,
  overrides: Partial<ProductSessionApi> = {},
) {
  window.customerAgent!.product = {
    sessionStatus: vi.fn().mockResolvedValue(session),
    login: vi.fn(),
    logout: vi.fn(),
    onSessionChanged: () => () => {},
    ...overrides,
  };
}

function signedInProductAgent(sessionEpoch: number) {
  return {
    ...unsignedProductSession(), signedIn: true, sessionEpoch, userId: 'usr_synthetic_agent',
    role: 'agent' as const, authMode: 'mock' as const, expiresAt: new Date(Date.now() + 900_000).toISOString(),
    displayName: 'synthetic_agent',
  };
}

describe('QueryApp', () => {
  beforeEach(() => {
    copyText.mockReset();
    getWindowContext.mockReset();
    openSearch.mockReset();
    openDashboard.mockReset();
    dismiss.mockReset();
    reportUiPhase.mockReset();
    reportHandoffMilestone.mockReset();
    reportOverlayEvent.mockReset();
    reportQueryLayout.mockReset();
    resizeQuery.mockReset();
    moveFoxBy.mockReset();
    setFoxPeek.mockReset();
    sopOpen.mockReset();
    sopEntryAvailable.mockReset();
    sopResumeAvailable.mockReset();
    sopOpen.mockResolvedValue({ ok: true });
    sopEntryAvailable.mockResolvedValue(true);
    sopResumeAvailable.mockResolvedValue(false);
    reportHandoffMilestone.mockResolvedValue(undefined);
    reportOverlayEvent.mockResolvedValue(null);
    reportQueryLayout.mockImplementation(async request => layoutReply(request, 312));
    resizeQuery.mockImplementation(async request => layoutReply({ ...request, phase: 'RESULTS', resultCount: 3 }, 360));
    commandListeners.clear();
    copyText.mockResolvedValue({ ok: true });
    openDashboard.mockResolvedValue({ ok: true });
    getWindowContext.mockResolvedValue({
      ...queryWindow,
      shortcut: { ...queryShortcut },
      snapshot: activeQuerySnapshot(),
    });
    window.customerAgent = {
      copyText,
      getWindowContext,
      openSearch,
      openDashboard,
      dismiss,
      reportUiPhase,
      reportHandoffMilestone,
      reportOverlayEvent,
      reportQueryLayout,
      resizeQuery,
      moveFoxBy,
      commitFoxDragSettle: vi.fn(),
      setFoxPeek,
      sopWindow: {
        open: sopOpen,
        entryAvailable: sopEntryAvailable,
        resumeAvailable: sopResumeAvailable,
      },
      onOverlayCommand(handler) {
        commandListeners.add(handler);
        return () => {
          commandListeners.delete(handler);
        };
      },
    } as typeof window.customerAgent;
  });

  function sendProductReleaseUpdate(
    listeners: Array<(value: ProductAnnounceContentUpdate) => void>,
    summary: string | null = null,
  ) {
    act(() => {
      listeners.forEach(listener => listener({
        sessionEpoch: 10, releaseId: 'rel_25', releaseSeq: 25, summary,
        domainHashes: { product: 'p', campaign: 'c', presale: 's2', aftersale: 'a' },
        unreadDomains: ['presale'],
      }));
    });
  }

  function connectProduct(options: { noHit?: boolean; searchAllowed?: boolean } = {}) {
    const view = { ok: true as const, enabled: true, signedIn: true, sessionEpoch: 10, userId: 'usr_synthetic', role: 'agent' as const, authMode: 'mock' as const, expiresAt: new Date(Date.now() + 800_000).toISOString(), displayName: 'synthetic',
      // The search entry reads this bit, which the server derives from the query source set.
      // Omitting it would leave the default job unresolved and exercise a different branch.
      job: observeSessionJob({ title: '客服坐席', directory: [{ name: '客服坐席', enabled: true }],
        actions: { query: options.searchAllowed !== false, import: false, publish: false, rollback: false } }) };
    window.customerAgent!.product = {
      sessionStatus: vi.fn().mockResolvedValue(view),
      login: vi.fn().mockResolvedValue(view),
      logout: vi.fn(),
      currentNotice: vi.fn().mockResolvedValue({
        ok: false as const,
        code: 'GONE' as const,
        sessionEpoch: view.sessionEpoch,
        message: '登录请求已过期，请重试',
      }),
      decideNotice: vi.fn(),
      onSessionChanged: () => () => {},
    };
    const search = vi.fn(async (request: ProductSearchRequest) => productSearchReply(request, options));
    const copyAdopt = vi.fn(async (r: ProductCopyRequest) => ({ ok: true as const, sessionEpoch: r.sessionEpoch, generation: r.generation, copied: true as const, eventStatus: 'recorded' as const }));
    window.customerAgent!.productSearch = {
      search, copyAdopt, cancelSearch: vi.fn(async r => ({ ok: true, ...r, cancelled: true })),
      retrievalPreference: vi.fn(async () => ({ smartEnabled: true })),
      setRetrievalPreference: vi.fn(async (next) => next),
    };
    const invalidate: Array<(value: ProductAnnounceInvalidation) => void> = [];
    const contentUpdated: Array<(value: ProductAnnounceContentUpdate) => void> = [];
    window.customerAgent!.productAnnounce = {
      refresh: vi.fn(async r => ({ ok: true as const, sessionEpoch: r.sessionEpoch, generation: r.generation, releaseId: 'rel-synthetic', releaseSeq: 13,
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), announcement: { title: '合成公告', summary: '只读', createdAt: '2026-09-09T00:00:00.000Z' } })),
      onInvalidated(listener) { invalidate.push(listener); return () => {}; },
      onContentUpdated(listener) { contentUpdated.push(listener); return () => {}; },
      unread: vi.fn(async () => ({ ok: true as const, signedIn: true as const, unread: false, domains: [] as const })),
      markRead: vi.fn(async () => {}),
    };
    const escalate = vi.fn(async (r: import('../../src/shared/product-help').ProductEscalateRequest) => ({
      ok: true as const, sessionEpoch: r.sessionEpoch, generation: r.generation, escalateId: 'esc_synthetic',
      action: r.action, opened: true, eventStatus: 'recorded' as const,
    }));
    const recordTerminal = vi.fn(async (r: import('../../src/shared/product-help').ProductTerminalRequest) => ({
      ok: true as const, sessionEpoch: r.sessionEpoch, generation: r.generation, recorded: true,
    }));
    window.customerAgent!.productHelp = { escalate, recordTerminal };
    window.customerAgent!.productCatalog = {
      list: vi.fn().mockResolvedValue({ ok: true as const, entries: productCatalogEntries() }),
    };
    const invalidateSession = (reason: ProductAnnounceInvalidation['reason']) =>
      act(async () => { invalidate.forEach(listener => listener({ sessionEpoch: 10, reason })); });
    return { search, copyAdopt, invalidateSession, contentUpdated, escalate, recordTerminal };
  }
  async function renderSignedInQuery() {
    renderQuery();
    await findLogout();
  }

  function submitProductShippingQuestion() {
    changeQuestion('合成发货问题');
    click(searchButton());
  }

  async function prepareProductQuery() {
    await renderSignedInQuery();
    submitProductShippingQuestion();
    await waitFor(() => expect(window.customerAgent!.productSearch!.search).toHaveBeenCalled());
  }
  it('refreshes the announcement before every product search', async () => {
    connectProduct();
    await prepareProductQuery();
    const refresh = window.customerAgent!.productAnnounce!.refresh as ReturnType<typeof vi.fn>;
    const before = refresh.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    click(searchButton());
    await waitFor(() => expect(refresh.mock.calls.length).toBeGreaterThan(before));
  });

  it('projects authoritative snapshots and ignores an older one', async () => {
    renderQuery();
    const base = createInitialOverlayState({
      sessionEpoch: 3,
      generation: 8,
      windowGeneration: 2,
      releaseId: 'rel_synthetic',
    });
    const newer = overlaySnapshot({
      ...base,
      phase: 'active',
      activeSurface: 'query',
      contentPhase: 'RESULTS',
      resultCount: 3,
      generation: 9,
      handoff: { ...base.handoff, id: 2, sequence: 2, mode: 'none' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: newer }));
    expectShellData('phase', 'RESULTS');

    const stale = overlaySnapshot({
      ...base,
      phase: 'active',
      activeSurface: 'query',
      contentPhase: 'ERROR',
      generation: 8,
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: stale }));
    expectShellData('phase', 'RESULTS');
  });

  it('consumes the initial parked snapshot even when its handoff id is zero', async () => {
    const parked = createInitialOverlayState({
      sessionEpoch: 9,
      generation: 10,
      windowGeneration: 2,
      releaseId: 'rel_synthetic',
    });
    getWindowContext.mockResolvedValue({
      ...queryWindow,
      phase: 'EMPTY',
      shortcut: { ...queryShortcut },
      snapshot: overlaySnapshot({ ...parked, contentPhase: 'EMPTY' }),
    });

    renderQuery();
    await waitFor(() => {
      expectShellData('window-generation', '2');
    });
    expectShellData('handoff-id', '0');
    expectShellData('phase', 'EMPTY');
  });

  it('clears stale height and layout readiness when a new opening has no applied layout', () => {
    renderQuery();
    const base = createInitialOverlayState({
      sessionEpoch: 3,
      generation: 8,
      windowGeneration: 2,
      releaseId: 'rel_synthetic',
    });
    const activeWithHeight = overlaySnapshot({
      ...base,
      phase: 'active',
      activeSurface: 'query',
      contentPhase: 'RESULTS',
      resultCount: 3,
      contentRevision: 1,
      generation: 9,
      handoff: { ...base.handoff, id: 2, sequence: 2, mode: 'none' },
      layout: {
        ...base.layout,
        sequence: 1,
        ackSequence: 1,
        handoffId: 2,
        desiredHeight: 420,
        appliedSize: { width: 600, height: 420 },
      },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: activeWithHeight }));
    expectShellData('query-height', '420');

    const reopened = overlaySnapshot({
      ...base,
      phase: 'opening',
      activeSurface: 'fox',
      contentPhase: 'SEARCH_INPUT',
      resultCount: 0,
      contentRevision: 0,
      generation: 10,
      handoff: { ...base.handoff, id: 3, sequence: 3, mode: 'preparing-open' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: reopened }));
    expectShellData('query-height', '88');
    expectShellData('layout-ready', 'false');
  });

  it('applies Main cancellation commands instead of treating session invalidation as display-only', () => {
    connectProduct();
    renderQuery();
    const cancelSearch = window.customerAgent!.productSearch!.cancelSearch;
    dispatchOverlay(
      () => ({ type: 'cancel-query', sessionEpoch: 1, generation: 2 }),
      () => ({ type: 'cancel-copy', sessionEpoch: 1, generation: 2 }),
      () => ({ type: 'clear-content' }),
    );

    expect(cancelSearch).toHaveBeenCalledWith({ sessionEpoch: 1, generation: 2 });
    expectAbsent('result-list');
    expectShellData('phase', 'SEARCH_INPUT');
  });

  it('reports clear-content through the authoritative overlay revision before the next result report', async () => {
    const f = connectProduct();
    let authoritative: OverlayState = {
      ...createInitialOverlayState({ sessionEpoch: 1, generation: 2, windowGeneration: 1, releaseId: 'rel_synthetic' }),
      phase: 'active' as const,
      activeSurface: 'query' as const,
      focusIntent: 'query' as const,
      contentPhase: 'RESULTS' as const,
      resultCount: 1 as const,
      contentRevision: 1,
      handoff: { ...createInitialOverlayState({ sessionEpoch: 1, generation: 2, windowGeneration: 1, releaseId: 'rel_synthetic' }).handoff, id: 1, sequence: 1, mode: 'none' as const },
    };
    reportUiPhase.mockImplementation((
      phase: 'SEARCH_INPUT' | 'RESULTS' | 'EMPTY' | 'ERROR' | 'COPIED',
      resultCount: 0 | 1 | 2 | 3,
      identity: { sessionEpoch: number; generation: number; windowGeneration: number; contentRevision: number },
    ) => {
      const transition = applyOverlayEvent(authoritative, {
        type: 'CONTENT_CHANGED',
        ...identity,
        contentPhase: phase,
        resultCount,
      });
      if (transition.decision === 'applied') authoritative = transition.state;
    });
    renderQuery();
    const snapshot = activeQuerySnapshot();
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: { ...snapshot, contentPhase: 'RESULTS', resultCount: 1, contentRevision: 1 } }));
    dispatchOverlay(() => ({ type: 'clear-content' }));

    expect(authoritative).toMatchObject({ contentPhase: 'SEARCH_INPUT', resultCount: 0, contentRevision: 2 });
    expect(reportUiPhase).toHaveBeenCalledWith('SEARCH_INPUT', 0, expect.objectContaining({ contentRevision: 2 }));

    await searchCleanser(userEvent.setup(), false);
    expect(authoritative).toMatchObject({ contentPhase: 'RESULTS', resultCount: 1 });
    expect(authoritative.contentRevision).toBeGreaterThan(2);
    expect(reportUiPhase.mock.calls.some((call) => (
      call[2]?.contentRevision === 3
    ))).toBe(true);
    expect(f.search).toHaveBeenCalled();
  });

  it('searches storewide after login without platform or product pickers', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    expectAbsent('announce-banner');
    submitProductShippingQuestion();
    await findFirstCopy();
    expect(f.search).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'all', productUnscoped: false, productContextType: null, productContextRef: null, platformSource: 'manual',
    }));
    expect(screen.queryByLabelText('查询平台')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('商品范围')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('查询品类')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('查询具体款')).not.toBeInTheDocument();
  });
  it('ignores a late product search after the question changes, without fixture fallback', async () => {
    const f = connectProduct(); await prepareProductQuery();
    f.search.mockClear();
    const pending = deferred<Awaited<ReturnType<typeof f.search>>>(); const response = f.search.getMockImplementation()!;
    f.search.mockImplementationOnce(() => pending.promise); click(searchButton());
    await waitFor(() => expect(f.search).toHaveBeenCalled());
    const request = f.search.mock.calls[0][0];
    changeQuestion('另一个问题');
    await act(async () => pending.resolve(await response(request)));
    expectAbsent(firstCopyId);
    expectValue(questionInput(), '另一个问题');
  });
  it.each(['unrecorded', 'disabled'] as const)('shows copy as copy when the product event is %s', async eventStatus => {
    const f = connectProduct();
    if (eventStatus === 'disabled') { const response = f.search.getMockImplementation()!; f.search.mockImplementation(async r => ({ ...await response(r), telemetryStatus: 'collection_disabled' })); }
    window.customerAgent!.productSearch!.copyAdopt = vi.fn(async (r: ProductCopyRequest) => ({ ok: true as const, sessionEpoch: r.sessionEpoch, generation: r.generation, copied: true as const, eventStatus }));
    await prepareProductQuery(); await findFirstCopy();
    change(screen.getByLabelText('订单号'), { target: { value: 'SYNTHETIC-A' } });
    click(firstCopyButton()); await findByTestId('toast');
    expectContent('toast', '已复制');
    if (eventStatus === 'unrecorded') expectContent('toast', '事件未记录');
    if (eventStatus === 'disabled') expectContent('match-reason-1', '不记录事件');
    expectNoCalls(copyText); expectCalls(f.search, 1);
  });
  it('does not treat source_gate as an expired announcement during search', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    const input = questionInput();
    change(input, { target: { value: '什么时候发货' } });
    click(buttonNamed('查询'));
    await f.invalidateSession('source_gate');
    expectTextAbsent(staleNotice);
    expectPresent(getByText('内容暂不可用，请联系话术师核实'));
  });

  it('shows unavailable copy instead of a blank overlay when announce drops during search', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    changeQuestion('什么时候发货');
    click(buttonNamed('查询'));
    await f.invalidateSession('unavailable');
    expectTextAbsent(staleNotice);
    expectPresent(getByText(serviceError));
  });

  it('does not treat a replaced session epoch as an expired announcement', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    await f.invalidateSession('replaced');
    expectTextAbsent(staleNotice);
    expectAbsent('announce-banner');
  });
  it('clears candidates when the current announcement is invalidated', async () => {
    const f = connectProduct(); await prepareProductQuery(); click(searchButton());
    await findFirstCopy();
    expectAbsent('announce-banner');
    await f.invalidateSession('expired');
    expectAbsent(firstCopyId);
    expectPresent(getByText(staleNotice));
    expectTextAbsent('已读');
    const refresh = window.customerAgent!.productAnnounce!.refresh as ReturnType<typeof vi.fn>;
    refresh.mockClear();
    click(getByTestId('retry-button'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expectTextAbsent('ACK 不是已读');
  });
  it('keeps an idle signed-in overlay on the announce slot when the lease expires', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    expectTextAbsent('ACK 不是已读');
    expectAbsent('announce-banner');
    await f.invalidateSession('expired');
    expectContent('announce-banner', staleNotice);
    expect(getByTestId('announce-banner')).toHaveClass('is-invalid');
    expectTextAbsent('查询未完成');
    expectAbsent('retry-button');
  });
  it('keeps Top 3 and shows a muted banner when the release changes mid-conversation', async () => {
    const f = connectProduct();
    await prepareProductQuery();
    click(searchButton());
    await findFirstCopy();
    const before = getByTestId('answer-text-1').textContent;
    sendProductReleaseUpdate(f.contentUpdated, '售前已更新（75 条）· 活动沿用 · 产品沿用 · 售后沿用');
    // 软更新不得抽空 Top 3。
    expectPresent(firstCopyButton());
    expect(getByTestId('answer-text-1').textContent).toBe(before);
    const banner = getByTestId(updateBanner);
    expectText(banner, '售前话术已更新');
    expect(banner).toHaveClass('is-muted');
    expect(banner).not.toHaveClass('is-invalid');
    expectAbsent('announce-banner');
    expect(reportOverlayEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'release-changed',
      releaseId: 'rel_25',
      releaseSequence: 25,
    }));
    // 横幅可关：点「知道了」即已读并清掉。
    const markRead = window.customerAgent!.productAnnounce!.markRead as ReturnType<typeof vi.fn>;
    markRead.mockClear();
    click(getByTestId('announce-content-updated-dismiss'));
    expect(markRead).toHaveBeenCalledWith(['presale']);
    expectAbsent(updateBanner);
    // 关掉后 Top 3 仍在。
    expectPresent(firstCopyButton());
  });

  it('does not mark read while the window is hidden, then marks read after it becomes visible', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    const markRead = window.customerAgent!.productAnnounce!.markRead as ReturnType<typeof vi.fn>;
    vi.useFakeTimers();
    markRead.mockClear();
    // 收起（隐藏）状态下到达：横幅被记住，但不排已读计时。
    dispatchOverlay(collapseCommand);
    sendProductReleaseUpdate(f.contentUpdated);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expectNoCalls(markRead);

    // 展开后 1s 内自动清点（补排计时器，不卡住）。
    vi.useRealTimers();
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: false }));
    await waitFor(() => expect(markRead).toHaveBeenCalledWith(['presale']), { timeout: 2_000 });
    expectAbsent(updateBanner);
  });

  it('does not mark read while document.hidden, then arms the 1s timer after visibilitychange', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: false }));
    const markRead = window.customerAgent!.productAnnounce!.markRead as ReturnType<typeof vi.fn>;
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      vi.useFakeTimers();
      markRead.mockClear();
      sendProductReleaseUpdate(f.contentUpdated);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
      expectNoCalls(markRead);
      hidden = false;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
      expect(markRead).toHaveBeenCalledWith(['presale']);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });

  it('still clears results and shows is-invalid on an expired announcement, never on content-updated', async () => {
    const f = connectProduct();
    await renderSignedInQuery();
    sendProductReleaseUpdate(f.contentUpdated);
    // content-updated 是软信号：不抽空、以 muted 展示。
    expect(getByTestId(updateBanner)).toHaveClass('is-muted');
    expectAbsent('announce-banner');
    await f.invalidateSession('expired');
    expectContent('announce-banner', staleNotice);
    expect(getByTestId('announce-banner')).toHaveClass('is-invalid');
    expectAbsent(updateBanner);
  });

  it('reports a product network failure without using a matching S0 fixture', async () => {
    const f = connectProduct(); await prepareProductQuery();
    changeQuestion(cleanserQuery);
    f.search.mockRejectedValueOnce(new Error('synthetic network failure')); click(searchButton());
    await findByText('查询服务暂不可用，请重试'); expectAbsent(firstCopyId);
  });
  it('clears old order values on new queries and locks placeholders during copying', async () => {
    const f = connectProduct(); await prepareProductQuery(); click(searchButton()); await screen.findByLabelText('订单号');
    change(screen.getByLabelText('订单号'), { target: { value: 'SYNTHETIC-A' } });
    changeQuestion('第二个订单'); click(searchButton());
    expectValue(await screen.findByLabelText('订单号'), '');
    change(screen.getByLabelText('订单号'), { target: { value: 'SYNTHETIC-B' } });
    const pending = deferred<Awaited<ReturnType<typeof f.copyAdopt>>>(); const response = f.copyAdopt.getMockImplementation()!;
    f.copyAdopt.mockImplementationOnce(() => pending.promise); click(firstCopyButton());
    expect(screen.getByLabelText('订单号')).toBeDisabled();
    expect(f.copyAdopt).toHaveBeenCalledWith(expect.objectContaining({ placeholderValues: { order_id: 'SYNTHETIC-B' } }));
    await act(async () => pending.resolve(await response(f.copyAdopt.mock.calls[0][0])));
  });

  it('shows the denial sentence and no results when the query bit is false', async () => {
    // The plan's fourth button is search. A closed query source set must not run a search at
    // all, and it must say why instead of showing the ordinary no-hit sentence.
    // prepareProductQuery waits for a search call, so this drives the two steps itself.
    const f = connectProduct({ searchAllowed: false });
    await renderSignedInQuery();
    submitProductShippingQuestion();
    expectPresent(await findByText('没有权限，请找人开通。'));
    // The IPC search never ran, so nothing could leak from an unfiltered read.
    expectNoCalls(f.search);
    expectAbsent('no-hit');
    expectAbsent(firstCopyId);
  });

  it('offers synthetic help on no-hit without claiming a transfer', async () => {
    const f = connectProduct({ noHit: true });
    await prepareProductQuery();
    click(searchButton());
    expectText(await findByTestId('no-hit'), '没找到可用话术');
    expectContent('help-status', '待核实');
    expectAbsent('report-inaccuracy-button-1');
    expectTextAbsent('已转交成功');
    click(getByTestId('copy-contact-button'));
    await waitFor(() => expectContent('help-status', '已复制联系方式'));
    expect(f.escalate).toHaveBeenCalledWith(expect.objectContaining({
      action: 'copy_contact', queryId: sampleId,
    }));
    click(getByTestId('open-help-button'));
    await waitFor(() => expectContent('help-status', '已打开入口'));
    expect(f.escalate).toHaveBeenCalledWith(expect.objectContaining({ action: 'open_feishu' }));
    expectNoCalls(f.recordTerminal);
    expectTextAbsent('已转交成功');
  });

  it('records no_hit_exit when leaving empty results and surfaces an open failure', async () => {
    const f = connectProduct({ noHit: true });
    await prepareProductQuery();
    click(searchButton());
    await findByTestId('no-hit-help');
    f.escalate.mockResolvedValueOnce({
      ok: true as const, sessionEpoch: 10, generation: 1, escalateId: 'esc_synthetic',
      action: 'open_feishu' as const, opened: false, eventStatus: 'recorded' as const,
    });
    click(getByTestId('open-help-button'));
    await findByText('入口未打开');
    expectContent('help-status', '待核实');
    click(getByTestId('no-hit-exit-button'));
    expect(f.recordTerminal).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'no_hit_exit' }));
    expect(dismiss).toHaveBeenCalled();
    dispatchOverlay(collapseCommand);
    expectCalls(f.recordTerminal, 1);
  });

  it('blocks fixture search in product mode and exposes login/logout without credentials', async () => {
    const signedOut = { ...unsignedProductSession(), job: null };
    const signedIn = { ...signedInProductAgent(1), job: null };
    mockProductSession(signedOut, {
      login: vi.fn()
        .mockResolvedValueOnce({ ...signedIn, sessionEpoch: 3 })
        .mockResolvedValueOnce({ ...signedIn, sessionEpoch: 5 }),
      logout: vi.fn().mockResolvedValue({ ...signedOut, sessionEpoch: 4 }),
    });
    renderQuery();
    expect(questionInput()).toHaveAttribute('placeholder', '登录后查询话术');
    expectAbsent('session-notice-unsigned');
    expectAbsent('validation-error');
    changeQuestion(cleanserQuery);
    click(searchButton());
    expectAbsent(firstCopyId);
    click(loginButton());
    await findLogout();
    expect(questionInput()).toHaveAttribute('placeholder', '输入或粘贴客户问题，回车查询');
    expectAbsent(sessionReady);
    expectAbsent('validation-error');
    expect(questionInput()).not.toHaveAttribute('aria-invalid');
    expect(document.body.textContent).not.toContain('access_token');
    click(buttonNamed(/· 退出$/));
    expectPresent(await findByRole('button', { name: '登录' }));
    expect(questionInput()).toHaveAttribute('placeholder', '登录后查询话术');
    expectAbsent(sessionReady);
    click(loginButton());
    expectPresent(await findLogout());
    expect(questionInput()).toHaveAttribute('placeholder', '输入或粘贴客户问题，回车查询');
    expectAbsent('validation-error');
  });

  it('shows the release banner after login instead of a failed query', async () => {
    const signedOut = { ...unsignedProductSession(), job: null };
    const signedIn = { ...signedInProductAgent(3), job: null };
    let sessionListener: (value: ProductSessionResult) => void = () => {};
    const invalidate: Array<(value: ProductAnnounceInvalidation) => void> = [];
    mockProductSession(signedOut, {
      login: vi.fn().mockImplementation(async () => {
        sessionListener({ ...signedOut, sessionEpoch: 2 });
        invalidate.forEach((listener) => listener({ sessionEpoch: 2, reason: 'signed_out' }));
        sessionListener(signedIn);
        return signedIn;
      }),
      onSessionChanged: (handler) => {
        sessionListener = handler;
        return () => {};
      },
    });
    window.customerAgent!.productAnnounce = {
      refresh: vi.fn(async (r) => ({
        ok: true as const,
        sessionEpoch: r.sessionEpoch,
        generation: r.generation,
        releaseId: 'rel_18',
        releaseSeq: 18,
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        announcement: { title: '合成栈种子发布', summary: 'synthetic stack seed', createdAt: '2026-09-09T00:00:00.000Z' },
      })),
      onInvalidated(listener) {
        invalidate.push(listener);
        return () => {};
      },
      onContentUpdated() { return () => {}; },
      unread: vi.fn(async () => ({ ok: true as const, signedIn: true as const, unread: false, domains: [] as const })),
      markRead: vi.fn(async () => {}),
    };
    renderQuery();
    click(loginButton());
    await findLogout();
    expectAbsent('announce-banner');
    expectTextAbsent('ACK 不是已读');
    expectTextAbsent('查询未完成');
    expectTextAbsent(staleNotice);
  });

  it('restores a signed-in session without a residual invalid banner', async () => {
    connectProduct();
    await renderSignedInQuery();
    expectAbsent('validation-error');
    expectAbsent(sessionReady);
    expectAbsent('session-notice-unsigned');
    expectTextAbsent('合成登录成功，可以直接查询');
    expect(questionInput()).not.toHaveAttribute('aria-invalid');
  });

  it('does not show the collection notice dialog and does not require a decision before search', async () => {
    const f = connectProduct();
    window.customerAgent!.product!.currentNotice = vi.fn().mockResolvedValue({
      ok: true as const,
      sessionEpoch: 10,
      notice: {
        version: 'pilot-notice-v1',
        content: '服务器下发的正式告知正文',
        content_hash: 'a'.repeat(64),
        published_at: '2026-09-30T00:00:00.000Z',
      },
      decision: null,
      decided_at: null,
    });
    window.customerAgent!.product!.decideNotice = vi.fn();
    await renderSignedInQuery();
    expectAbsent('notice-backdrop');
    submitProductShippingQuestion();
    await waitFor(() => expect(f.search).toHaveBeenCalled());
    expectNoCalls(window.customerAgent!.product!.decideNotice);
  });

  it('lets search run while the collection notice is still loading', async () => {
    const f = connectProduct();
    const pending = deferred<import('../../src/shared/product-notice').ProductNoticeResult>();
    window.customerAgent!.product!.currentNotice = vi.fn().mockReturnValue(pending.promise);
    await renderSignedInQuery();
    expectAbsent('notice-backdrop');
    submitProductShippingQuestion();
    await waitFor(() => expect(f.search).toHaveBeenCalled());
  });

  it('distinguishes expiry and login failure from unsigned guidance', async () => {
    const signedOut = { ...unsignedProductSession(), job: null };
    const signedIn = { ...signedInProductAgent(8), job: null };
    let listener: (value: ProductSessionResult) => void = () => {};
    mockProductSession(signedIn, {
      login: vi.fn().mockResolvedValue({
        ok: false as const,
        sessionEpoch: 10,
        code: 'UNAVAILABLE' as const,
        message: serviceError,
      }),
      onSessionChanged: handler => { listener = handler; return () => {}; },
    });
    await renderSignedInQuery();
    act(() => listener({ ...signedOut, sessionEpoch: 9 }));
    expectText(await findByTestId('session-notice-expired'), '登录已失效，请重新登录');
    expectAbsent('validation-error');
    expectPresent(loginButton());
    click(loginButton());
    expectText(await findByTestId('session-notice-failed'), serviceError);
    expectAbsent(sessionReady);
    expect(questionInput()).not.toHaveAttribute('aria-invalid');
  });

  it('treats a restored unauthorized session as expired rather than login success', async () => {
    mockProductSession({
      ok: false,
      sessionEpoch: 1,
      code: 'UNAUTHORIZED',
      message: '请先登录，或重新登录后继续',
    });
    renderQuery();
    expectText(await findByTestId('session-notice-expired'), '登录已失效，请重新登录');
    expectAbsent(sessionReady);
    expectAbsent('validation-error');
  });

  it('ignores delayed old session events without clearing current UI', async () => {
    const pending = deferred<ProductSessionResult>();
    const signedOut = { ...unsignedProductSession(), job: null };
    const signedIn = { ...signedInProductAgent(3), job: null };
    let listener: (value: ProductSessionResult) => void = () => {};
    window.customerAgent!.product = { sessionStatus: () => pending.promise, login: vi.fn().mockResolvedValue(signedIn), logout: vi.fn().mockResolvedValue(signedOut), onSessionChanged: handler => { listener = handler; return () => {}; } };
    renderQuery();
    click(loginButton());
    await findLogout();
    await act(async () => { pending.resolve(signedOut); });
    act(() => listener(signedOut));
    expectPresent(buttonNamed(/· 退出$/));
    expect(questionInput()).not.toHaveAttribute('placeholder', '登录后查询话术');
  });

  it('keeps login clickable and retries when the authorization page was missed', async () => {
    const signedOut = { ...unsignedProductSession(), job: null };
    const signedIn = { ...signedOut, signedIn: true, sessionEpoch: 4, userId: 'usr_synthetic_owner', role: 'owner' as const, authMode: 'mock' as const, expiresAt: new Date(Date.now() + 900_000).toISOString(), displayName: '管理员' };
    const first = deferred<ProductSessionResult>();
    const second = deferred<ProductSessionResult>();
    const login = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    mockProductSession(signedOut, { login });
    renderQuery();
    click(loginButton());
    expectText(await findByTestId('session-notice-waiting'), '请在登录页完成授权。如果没有点到授权，可以再次点击登录。');
    const again = loginButton();
    expect(again).toBeEnabled();
    click(again);
    await waitFor(() => expectCalls(login, 2));
    await act(async () => { second.resolve(signedIn); });
    expectPresent(await findLogout());
    await act(async () => { first.resolve({ ...signedOut, sessionEpoch: 2 }); });
    expectPresent(buttonNamed(/· 退出$/));
    expectAbsent('session-notice-waiting');
  });

  afterEach(() => {
    commandListeners.clear();
    delete window.customerAgent;
    vi.useRealTimers();
  });

  it('focuses and selects existing query text when the overlay expands', async () => {
    renderQuery();
    const input = questionInput() as HTMLInputElement;
    change(input, { target: { value: '澄芽洁面' } });
    for (const listener of commandListeners) {
      listener({ type: 'activate-search', anchor: 'left', animate: true });
    }
    await waitFor(() => {
      expectFocus(input);
    });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('澄芽洁面'.length);
  });

  it('reconciles passive focus when the normal opening animation finishes', () => {
    renderQuery();
    const input = questionInput() as HTMLInputElement;
    const fox = getByTestId('capsule-fox') as HTMLButtonElement;
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: true }));
    fox.focus();
    expectFocus(fox);
    dispatchAnimationEnd(document.querySelector('.glass-shell') as Element, 'query-shell-unfold');
    expectFocus(input);
  });

  it('does not steal focus after the user interacts during opening', () => {
    renderQuery();
    const fox = getByTestId('capsule-fox') as HTMLButtonElement;
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: true }));
    fireEvent.pointerDown(fox, { pointerId: 1, button: 0 });
    fox.focus();
    dispatchAnimationEnd(document.querySelector('.glass-shell') as Element, 'query-shell-unfold');
    expectFocus(fox);
  });

  it('reconciles passive focus through the opening watchdog fallback', () => {
    vi.useFakeTimers();
    renderQuery();
    const input = questionInput() as HTMLInputElement;
    const fox = getByTestId('capsule-fox') as HTMLButtonElement;
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: true }));
    fox.focus();
    expectFocus(fox);

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expectFocus(input);
  });

  it('restores native-window focus without selecting and overwriting an entered question', async () => {
    const user = renderWithUser();
    const input = questionInput() as HTMLInputElement;
    for (const listener of commandListeners) {
      listener({ type: 'activate-search', anchor: 'left', animate: false });
    }
    await waitFor(() => expect(input).toHaveFocus());
    change(input, { target: { value: '已有问题' } });
    input.setSelectionRange('已有问题'.length, '已有问题'.length);

    fireEvent(window, new Event('focus'));
    await user.keyboard('继续');

    expectValue(input, '已有问题继续');
  });

  it('synchronizes a display-driven anchor change without restarting the query session', async () => {
    renderQuery();
    const shell = queryShell();
    const input = questionInput() as HTMLInputElement;
    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'left', animate: false }));
    change(input, { target: { value: '保留中的问题' } });

    dispatchOverlay(() => ({ type: 'sync-query-anchor', anchor: 'right' }));

    expectShellData('anchor', 'right', shell);
    expectValue(input, '保留中的问题');
  });

  it('arms the hidden shared-element frame before opening and accepts typing after a close/reopen', async () => {
    const user = renderWithUser();
    const base = createInitialOverlayState({
      sessionEpoch: 1,
      generation: 2,
      windowGeneration: 1,
      releaseId: 'rel_synthetic',
    });
    const beforeOpening = overlaySnapshot({
      ...base,
      phase: 'active',
      activeSurface: 'query',
      focusIntent: 'query',
      handoff: { ...base.handoff, id: 10, sequence: 10, mode: 'none' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: beforeOpening }));
    const shell = queryShell();
    const input = questionInput();
    const clickedTransform = { a: 1.04, b: 0.08, c: -0.08, d: 1.04, e: 3, f: -4 };

    act(() => {
      for (const listener of commandListeners) {
        listener({
          type: 'prepare-search',
          handoffId: 11,
          anchor: 'right',
          handoffCenterX: 600,
          handoffCenterY: 44,
          viewport: { width: 600, height: 88 },
          foxVisualTransform: clickedTransform,
        });
      }
    });
    const opening11 = overlaySnapshot({
      ...base,
      phase: 'opening',
      generation: 3,
      contentPhase: 'SEARCH_INPUT',
      handoff: { ...base.handoff, id: 11, sequence: 11, mode: 'preparing-open' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: opening11 }));
    expectShellData('parked', 'true', shell);
    expectShellData('opening', 'false', shell);
    expect(shell.style.getPropertyValue('--query-handoff-fox-a')).toBe('1.04');
    expect(shell.style.getPropertyValue('--query-handoff-fox-b')).toBe('0.08');
    expect(shell.style.getPropertyValue('--query-handoff-fox-e')).toBe('3');
    expect(shell.style.getPropertyValue('--query-handoff-fox-f')).toBe('-4');
    await waitFor(() =>
      expect(reportHandoffMilestone).toHaveBeenCalledWith(11, 'open-armed', expect.any(Object)),
    );

    dispatchOverlay(() => ({ type: 'activate-search', handoffId: 11, anchor: 'right', animate: true }));
    expectShellData('parked', 'false', shell);
    expectShellData('opening', 'true', shell);
    await waitFor(() => expect(input).toHaveFocus());
    dispatchAnimationEnd(document.querySelector('.glass-shell') as Element, 'query-shell-unfold');
    expect(reportHandoffMilestone).toHaveBeenCalledWith(11, 'open-finished', expect.any(Object));

    act(() => {
      for (const listener of commandListeners) {
        listener({
          type: 'collapse',
          handoffId: 12,
          anchor: 'right',
          dockEdge: 'right',
          animate: true,
          handoffCenterX: 600,
          handoffCenterY: 44,
          viewport: { width: 600, height: 88 },
        });
      }
    });
    const closing12 = overlaySnapshot({
      ...base,
      phase: 'closing',
      generation: 4,
      activeSurface: 'query',
      contentPhase: 'SEARCH_INPUT',
      handoff: { ...base.handoff, id: 12, sequence: 12, mode: 'closing' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: closing12 }));
    expect(input).not.toHaveFocus();
    dispatchAnimationEnd(document.querySelector('.glass-shell') as Element, 'query-shell-fold');
    expectShellData('parked', 'true', shell);
    await waitFor(() =>
      expect(reportHandoffMilestone).toHaveBeenCalledWith(12, 'close-finished', expect.any(Object)),
    );

    act(() => {
      for (const listener of commandListeners) {
        listener({
          type: 'prepare-search',
          handoffId: 13,
          anchor: 'right',
          handoffCenterX: 600,
          handoffCenterY: 44,
          viewport: { width: 600, height: 88 },
          foxVisualTransform: IDENTITY_FOX_VISUAL_TRANSFORM,
        });
      }
    });
    const opening13 = overlaySnapshot({
      ...base,
      phase: 'opening',
      generation: 5,
      contentPhase: 'SEARCH_INPUT',
      handoff: { ...base.handoff, id: 13, sequence: 13, mode: 'preparing-open' },
    });
    dispatchOverlay(() => ({ type: 'overlay-snapshot', snapshot: opening13 }));
    await waitFor(() =>
      expect(reportHandoffMilestone).toHaveBeenCalledWith(13, 'open-armed', expect.any(Object)),
    );
    dispatchOverlay(() => ({ type: 'activate-search', handoffId: 13, anchor: 'right', animate: false }));
    await waitFor(() => expect(input).toHaveFocus());
    await user.keyboard('重开立即输入');
    expectValue(input, '重开立即输入');
  });

  it('reports a queued handoff frame with the identity that matches the handoff', async () => {
    renderQuery();
    await waitFor(() => expectOneCall(getWindowContext));

    const base = createInitialOverlayState({
      sessionEpoch: 1,
      generation: 2,
      windowGeneration: 1,
      releaseId: 'rel_synthetic',
    });
    const before = overlaySnapshot({
      ...base,
      phase: 'active',
      activeSurface: 'query',
      focusIntent: 'query',
      handoff: { ...base.handoff, id: 10, sequence: 10, mode: 'none' },
    });
    const after = overlaySnapshot({
      ...base,
      phase: 'opening',
      generation: 3,
      handoff: { ...base.handoff, id: 11, sequence: 11, mode: 'preparing-open' },
    });
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    try {
      act(() => {
        for (const listener of commandListeners) {
          listener({ type: 'overlay-snapshot', snapshot: before });
          listener({
            type: 'prepare-search',
            handoffId: 11,
            anchor: 'right',
            handoffCenterX: 600,
            handoffCenterY: 44,
            viewport: { width: 600, height: 88 },
            foxVisualTransform: IDENTITY_FOX_VISUAL_TRANSFORM,
          });
          listener({ type: 'overlay-snapshot', snapshot: after });
          listener({
            type: 'activate-search',
            handoffId: 11,
            anchor: 'right',
            animate: true,
          });
        }
      });

      act(() => {
        for (const frame of frames.splice(0)) frame(performance.now());
      });

      const observed = reportOverlayEvent.mock.calls
        .map(([event]) => event as { type: string; commandId?: number; generation?: number })
        .find((event) => event.type === 'frame-observed' && event.commandId === 11);
      expect(observed).toMatchObject({ generation: 3 });
      expect(reportHandoffMilestone).toHaveBeenCalledWith(11, 'open-armed', expect.objectContaining({
        generation: 3,
      }));
    } finally {
      raf.mockRestore();
    }
  });

  it('collapses when the capsule fox is clicked, but keeps drag as movement only', async () => {
    const user = renderWithUser();
    const fox = getByTestId('capsule-fox');

    expect(fox).toHaveAccessibleName('点击收起查询，拖拽移动查询窗');
    expectPresent(getByTestId('query-fox-focus-ring'));
    await user.click(fox);
    expectCalls(dismiss, 1);
    expect(dismiss).toHaveBeenCalledWith(true);

    dismiss.mockClear();
    fireEvent.pointerDown(fox, {
      button: 0,
      buttons: 1,
      pointerId: 7,
      screenX: 20,
      screenY: 20,
    });
    fireEvent.pointerMove(fox, {
      buttons: 1,
      pointerId: 7,
      screenX: 42,
      screenY: 36,
    });
    fireEvent.pointerUp(fox, {
      button: 0,
      buttons: 0,
      pointerId: 7,
      screenX: 42,
      screenY: 36,
    });
    expect(moveFoxBy).toHaveBeenCalled();
    expectNoCalls(dismiss);
  });

  it('replays entry motion and exposes an explicit mirrored closing state', async () => {
    renderQuery();
    const shell = queryShell();

    dispatchOverlay(() => ({ type: 'activate-search', anchor: 'right', animate: true }));
    await waitFor(() => expectShellData('opening', 'true', shell));
    expectShellData('anchor', 'right', shell);
    expectShellData('open-duration-ms', '260', shell);

    dispatchOverlay(() => ({ type: 'collapse', anchor: 'right', dockEdge: 'right', animate: true, handoffCenterX: 600, handoffCenterY: 44, viewport: { width: 600, height: 88 } }));
    expectShellData('opening', 'false', shell);
    expectShellData('closing', 'true', shell);
    expectShellData('close-duration-ms', '200', shell);
  });

  it('shows an explicit empty-query hint and does not invent results', async () => {
    const user = renderWithUser();
    await user.click(searchButton());
    expectText(await findByTestId('validation-error'), EMPTY_QUERY_MESSAGE);
    expectAbsent('result-list');
    expect(reportUiPhase).toHaveBeenCalledWith('SEARCH_INPUT', 0, expect.any(Object));
  });

  it('defaults smart retrieval ON and can turn it off without hiding the input', async () => {
    const user = userEvent.setup();
    connectProduct();
    renderQuery();
    const toggle = await findByTestId('deep-thinking-toggle');
    reportUiPhase.mockClear();

    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(toggle).not.toHaveAttribute('aria-pressed');
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).not.toHaveTextContent('ON');
    expect(toggle).not.toHaveTextContent('OFF');
    expect(toggle.querySelector('.smart-toggle-thumb')).not.toBeNull();
    expectPresent(getByText('智能检索'));
    expectPresent(questionInput());

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).not.toHaveTextContent('OFF');
    expectPresent(questionInput());
    expect(window.customerAgent?.productSearch?.setRetrievalPreference).toHaveBeenCalledWith({ smartEnabled: false });
    expectNoCalls(reportUiPhase);
    expectNoCalls(copyText);
    expectNoCalls(openDashboard);
  });

  it('does not show DEMO · 合成数据 on live script cards', async () => {
    const f = connectProduct();
    await prepareProductQuery();
    click(searchButton());
    await findFirstCopy();
    expectTextAbsent('DEMO · 合成数据');
    expectAbsent('env-badges');
    expect(f.search).toHaveBeenCalled();
  });

  it('loads persisted smart retrieval OFF and reverts if the write fails', async () => {
    connectProduct();
    window.customerAgent!.productSearch!.retrievalPreference = vi.fn(async () => ({ smartEnabled: false }));
    window.customerAgent!.productSearch!.setRetrievalPreference = vi.fn(async () => {
      throw new Error('preference write failed');
    });
    renderQuery();
    const toggle = await findByTestId('deep-thinking-toggle');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(toggle).not.toHaveTextContent('OFF');
    click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
  });

  it('cancels an in-flight search when smart retrieval is toggled', async () => {
    const f = connectProduct();
    const pending = deferred<Awaited<ReturnType<typeof f.search>>>();
    f.search.mockImplementationOnce(() => pending.promise);
    await renderSignedInQuery();
    submitProductShippingQuestion();
    await waitFor(() => expect(f.search).toHaveBeenCalled());
    const cancelSearch = window.customerAgent!.productSearch!.cancelSearch as ReturnType<typeof vi.fn>;
    cancelSearch.mockClear();
    click(getByTestId('deep-thinking-toggle'));
    expect(cancelSearch).toHaveBeenCalled();
    pending.resolve({
      ok: true, sessionEpoch: 10, generation: 1, queryId: sampleId,
      hitStatus: 'hit', releaseId: 'rel-synthetic', telemetryStatus: 'recorded', candidates: [],
    });
  });

  it('waits for the retrieval preference write before searching', async () => {
    const f = connectProduct();
    const pending = deferred<{ smartEnabled: boolean }>();
    window.customerAgent!.productSearch!.setRetrievalPreference = vi.fn(() => pending.promise);
    await renderSignedInQuery();
    click(getByTestId('deep-thinking-toggle'));
    submitProductShippingQuestion();
    expectNoCalls(f.search);
    await act(async () => pending.resolve({ smartEnabled: false }));
    await waitFor(() => expect(f.search).toHaveBeenCalled());
  });

  it('keeps the same fixture ranking after toggling smart retrieval', async () => {
    const user = renderWithUser();
    activateQueryIfParked();
    await user.type(questionInput(), cleanserQuery);
    await user.click(getByTestId('deep-thinking-toggle'));
    await user.click(getByTestId('deep-thinking-toggle'));
    await user.click(searchButton());

    const cards = await screen.findAllByTestId(/script-card-[123]/);
    expect(cards).toHaveLength(3);
    const expectedLead = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-prod-001');
    expect(expectedLead).toBeDefined();
    expect(within(cards[0]).getByTestId('answer-text-1')).toHaveTextContent(
      expectedLead?.answerText ?? '',
    );
  });

  it('exposes distinct SEARCHING, RESULTS, COPIED and EMPTY fox states', async () => {
    const user = renderWithUser();
    const fox = getByTestId('capsule-fox');

    activateQueryIfParked();
    await user.type(questionInput(), cleanserQuery);
    await user.click(searchButton());
    expect(fox).toHaveAttribute('data-fox-state', 'SEARCHING');
    await findFirstCopy();
    expect(fox).toHaveAttribute('data-fox-state', 'RESULTS');
    await user.click(firstCopyButton());
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);
    expect(fox).toHaveAttribute('data-fox-state', 'COPIED');

    dispatchOverlay(
      collapseCommand,
      () => ({ type: 'activate-search', anchor: 'left', animate: true }),
    );
    activateQueryIfParked();
    await user.type(questionInput(), lunchQuery);
    await user.click(searchButton());
    await findByTestId('no-hit');
    expect(fox).toHaveAttribute('data-fox-state', 'EMPTY');
  });

  it('does not submit while a Chinese IME composition is active', async () => {
    renderQuery();
    activateQueryIfParked();
    const input = questionInput();
    change(input, { target: { value: '澄' } });
    fireEvent.compositionStart(input);
    keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expectAbsent('result-list');
    fireEvent.compositionEnd(input);
    change(input, { target: { value: cleanserQuery } });
    keyDown(input, { key: 'Enter', isComposing: false, keyCode: 13 });
    expectPresent(await findByTestId('script-card-1'));
  });

  it('reports RESULTS with 1, 2, and 3 candidates for the demo queries', async () => {
    const user = renderWithUser();
    openQuerySession(4);

    changeQuestion('面膜过敏怎么办');
    await user.click(searchButton());
    expectVisible(await findByTestId('script-card-1'));
    expectAbsent('script-card-2');
    expect(reportUiPhase).toHaveBeenCalledWith('RESULTS', 1, expect.any(Object));

    change(questionInput(), {
      target: { value: '澄芽洁面和雾屿精华能一起用吗' },
    });
    await user.click(searchButton());
    expectVisible(await findByTestId('script-card-2'));
    expectAbsent('script-card-3');
    expect(reportUiPhase).toHaveBeenCalledWith('RESULTS', 2, expect.any(Object));

    change(questionInput(), {
      target: { value: cleanserQuery },
    });
    await user.click(searchButton());
    expectVisible(await findByTestId('script-card-3'));
    expect(reportUiPhase).toHaveBeenCalledWith('RESULTS', 3, expect.any(Object));
    await waitFor(() => expect(reportQueryLayout).toHaveBeenCalled());
    const layoutRequest = lastLayoutRequest();
    expect(layoutRequest.phase).toBe('RESULTS');
    expect(layoutRequest.resultCount).toBe(3);
    expect(Number.isFinite(layoutRequest.desiredHeight)).toBe(true);
    expect(layoutRequest.desiredHeight).toBeGreaterThan(0);
    expect(resizeGrip()).toHaveAttribute('role', 'separator');
    expect(resizeGrip()).toHaveAttribute('aria-orientation', 'horizontal');
    expect(resizeGrip()).toHaveAttribute('aria-valuenow', '312');
    expect(resizeGrip()).toHaveAttribute('data-edge', 'bottom');
    expectPresent(getByTestId('result-content'));
  });

  it('shows a stable Top 3 without numeric match scores', async () => {
    await renderCleanserResults();

    const list = getByTestId('result-list');
    const cards = within(list).getAllByTestId(/script-card-/);
    expect(cards).toHaveLength(3);
    expect(getByTestId('script-card-1')).toHaveClass('is-lead');
    expectContent('match-reason-1', '精确问法');
    expect(list.textContent).not.toContain('匹配分');
    expect(list.textContent).not.toMatch(/匹配分\s*\d+/);
    expectNoCalls(copyText);
  });

  it('shows the allergy SOP banner between the heading and cards for the gold query', async () => {
    const user = await renderAndSearch('过敏了怎么办');
    expectVisible(await findByTestId('script-card-1'));
    const heading = getByText('候选话术');
    const banner = await findByTestId('sop-entry-banner');
    const firstCard = getByTestId('script-card-1');
    expect(heading.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expectText(banner, '过敏可走售后流程 · 建议先要凭证');
    expectContent('open-allergy-sop', '打开过敏售后流程');
    await user.click(getByTestId('open-allergy-sop'));
    expect(sopOpen).toHaveBeenCalledWith('allergy-aftersale-demo');
    expectText(await findByTestId('open-allergy-sop'), '继续过敏售后流程');
  });

  it('does not show the SOP button for usage-plus-allergy or empty results', async () => {
    const user = await renderAndSearch('怎么用过敏');
    await waitFor(() => {
      expectAbsent('open-allergy-sop');
    });

    changeQuestion(lunchQuery);
    await user.click(searchButton());
    await findByTestId('no-hit');
    expectAbsent('open-allergy-sop');
  });

  it('keeps 少发/长痘 on aftersale Top 3 without a SOP button', async () => {
    await renderAndSearch('月白防晒长痘了');
    expectVisible(await findByTestId('script-card-1'));
    expectAbsent('open-allergy-sop');
  });

  it('renders the original synthetic aftersales wording for a natural category question', async () => {
    await renderAndSearch('面膜过敏怎么办');

    const lead = await findByTestId('script-card-1');
    const expected = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-after-002');
    expect(expected).toBeDefined();
    expect(within(lead).getByTestId('answer-text-1')).toHaveTextContent(
      expected?.answerText ?? '',
    );
    expectText(within(lead).getByTestId('match-reason-1'), '品类问题');
    expectAbsent('no-hit');
    expect(lead.textContent).not.toContain('匹配分');
  });

  it('keeps result cards mounted long enough to play the closing fade', async () => {
    await renderCleanserResults();

    dispatchOverlay(() => collapseCommand('left', true));

    expectValue(questionInput(), '');
    expectPresent(getByTestId('result-list'));
    await waitFor(() => expect(screen.queryByTestId('result-list')).not.toBeInTheDocument());
  });

  it('shows searching feedback before revealing results', async () => {
    await renderAndSearch(cleanserQuery);

    expectContent('searching-indicator', '检索中');
    expect(queryShell()).toHaveAttribute('aria-busy', 'true');
    expectAbsent('result-list');
    expectVisible(await findByTestId('script-card-3'));
  });

  it('uses a synchronous single-flight guard for same-tick duplicate search submissions', async () => {
    renderQuery();
    await waitForInitialSnapshot();
    const input = questionInput();
    change(input, { target: { value: cleanserQuery } });

    click(searchButton());
    keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });

    expectPresent(getByTestId('searching-indicator'));
    expectVisible(await findByTestId('script-card-3'));
    expect(
      reportUiPhase.mock.calls.filter(([nextPhase]) => nextPhase === 'SEARCH_INPUT'),
    ).toHaveLength(1);
    expect(reportUiPhase.mock.calls.filter(([nextPhase]) => nextPhase === 'RESULTS')).toHaveLength(1);
  });

  it('cancels a pending search when the question changes so old results cannot mismatch the input', async () => {
    vi.useFakeTimers();
    renderQuery();
    const input = questionInput();
    change(input, { target: { value: cleanserQuery } });
    click(searchButton());
    expectPresent(getByTestId('searching-indicator'));

    change(input, { target: { value: lunchQuery } });
    expectAbsent('searching-indicator');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expectValue(input, lunchQuery);
    expectAbsent('result-list');
    expectAbsent('no-hit');
    expectShellData('phase', 'SEARCH_INPUT');
  });

  it('uses number keys to copy the matching result but never hijacks input typing', async () => {
    await renderCleanserResults();
    const second = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-prod-001-care');
    expect(second).toBeDefined();

    keyDown(window, { key: '2', code: 'Digit2' });
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(second?.answerText));

    dispatchOverlay(collapseCommand);
    copyText.mockClear();
    const input = questionInput();
    keyDown(input, { key: '1', code: 'Digit1' });
    expectNoCalls(copyText);
  });

  it('does not hijack numeric typing when the user returns to the input from RESULTS', async () => {
    const user = await renderCleanserResults();
    const input = questionInput();

    fireEvent.pointerDown(input);
    await user.click(input);
    await user.type(input, '1');

    expectNoCalls(copyText);
    expectValue(input, '澄芽氨基酸洁面怎么用1');
    expectAbsent('result-list');
    expectShellData('phase', 'SEARCH_INPUT');
    expect(reportUiPhase).toHaveBeenLastCalledWith(
      'SEARCH_INPUT',
      0,
      expect.any(Object),
    );
  });

  it('supports Numpad selection while blocking repeat, modifiers, and IME key events', async () => {
    await renderCleanserResults();
    const second = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-prod-001-care');
    expect(second).toBeDefined();

    keyDown(window, { key: '1', code: 'Digit1', repeat: true });
    keyDown(window, { key: '1', code: 'Digit1', ctrlKey: true });
    keyDown(window, { key: '1', code: 'Digit1', metaKey: true });
    keyDown(window, { key: '1', code: 'Digit1', altKey: true });
    keyDown(window, { key: '1', code: 'Digit1', shiftKey: true });
    keyDown(window, {
      key: '1',
      code: 'Digit1',
      isComposing: true,
      keyCode: 229,
    });
    expectNoCalls(copyText);

    keyDown(window, { key: '2', code: 'Numpad2' });
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(second?.answerText));
  });

  it('ignores a number shortcut when that result rank does not exist', async () => {
    await renderAndSearch('月白防晒闷痘吗');
    expectVisible(await findByTestId('script-card-2'));
    expectAbsent('script-card-3');

    keyDown(window, { key: '3', code: 'Numpad3' });
    expectNoCalls(copyText);
  });

  it('auto-dismisses only after successful copy feedback', async () => {
    const user = await renderCleanserResults();
    await user.click(firstCopyButton());
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);
    expectNoCalls(dismiss);
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith(true), { timeout: 1_500 });
  });

  it('locks every copy entry point during COPIED feedback', async () => {
    const user = await renderCleanserResults();
    await user.click(firstCopyButton());
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);

    expect(getByTestId('copy-button-2')).toBeDisabled();
    click(getByTestId('copy-button-2'));
    keyDown(window, { key: '2', code: 'Digit2' });
    expectCalls(copyText, 1);
  });

  it('never surfaces expired campaign copy in the result list', async () => {
    await renderAndSearch('青禾会员日积分怎么兑');
    expectText(await findByTestId('no-hit'), '没找到可用话术');
    expectAbsent('no-hit-help');
    expectTextAbsent(/QINGHE_EXPIRED_DEMO_BODY/);
    expectAbsent('result-list');
  });

  it('copies original answer text and only says 已复制', async () => {
    const user = userEvent.setup();
    const cleanser = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-prod-001');
    expect(cleanser).toBeDefined();

    renderQuery();
    await searchCleanser(user);
    await user.click(firstCopyButton());

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(cleanser?.answerText);
    });
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);
    expectTextAbsent('已发送');
    expectTextAbsent('已采纳');
    expect(reportUiPhase).toHaveBeenCalledWith('COPIED', 3, expect.any(Object));
  });

  it('shows a hairline 话术不准 control on query results', async () => {
    await renderCleanserResults();

    const report = firstReportButton();
    expectText(report, SCRIPT_INACCURACY_ACTION_LABEL);
    expect(report).toHaveClass('retry-btn');
    expect(report).not.toHaveClass('copy-btn');
    expect(getByTestId('report-inaccuracy-button-2')).toHaveClass('retry-btn');
    expect(getByTestId('report-inaccuracy-button-3')).toHaveClass('retry-btn');
    expectText(firstCopyButton(), '复制话术');
    expectAbsent('report-status-1');
  });

  it('records a local inaccuracy report for high-risk scripts without claiming it was processed', async () => {
    const user = await renderAndSearch('面膜过敏怎么办');

    const lead = await findByTestId('script-card-1');
    expectText(within(lead).getByTestId('risk-1'), '高风险');
    await user.click(within(lead).getByTestId('report-inaccuracy-button-1'));

    expectText(within(lead).getByTestId('report-status-1'), SCRIPT_INACCURACY_RECORDED_STATUS);
    expect(within(lead).getByTestId('report-inaccuracy-button-1')).toBeDisabled();
    expect(getByTestId('capsule-fox')).toHaveAttribute('data-fox-state', 'RESULTS');
    expectAbsent('toast');
    expectNoCalls(copyText);
    expectNoCalls(dismiss);
    expect(reportUiPhase).not.toHaveBeenCalledWith(
      'COPIED',
      expect.anything(),
      expect.anything(),
    );
    for (const phrase of FORBIDDEN_INACCURACY_STATUS_PHRASES) {
      expect(lead.textContent).not.toContain(phrase);
    }
  });

  it('keeps the copy path as 已复制 after a local inaccuracy report', async () => {
    const user = userEvent.setup();
    const cleanser = SYNTHETIC_SCRIPTS.find((item) => item.scriptId === 'syn-prod-001');
    expect(cleanser).toBeDefined();

    renderQuery();
    await searchCleanser(user);
    await user.click(firstReportButton());
    expectReportRecorded();

    await user.click(firstCopyButton());
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(cleanser?.answerText);
    });
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);
    expectText(firstCopyButton(), COPY_SUCCESS_MESSAGE);
    expectReportRecorded();
    expectTextAbsent('已发送');
    expectTextAbsent('已采纳');
    expectTextAbsent('已处理');
    expect(reportUiPhase).toHaveBeenCalledWith('COPIED', 3, expect.any(Object));
  });

  it('does not call copyAdopt when recording a local inaccuracy report', async () => {
    const f = connectProduct();
    window.customerAgent!.productSearch!.reportInaccuracy = vi.fn(async request => ({
      ok: true as const, sessionEpoch: request.sessionEpoch, generation: request.generation, recorded: true,
    }));
    await prepareProductQuery();
    await findFirstCopy();

    click(firstReportButton());
    await waitFor(() => {
      expectReportRecorded();
    });
    expectNoCalls(f.copyAdopt);
    expectNoCalls(f.escalate);
    expectNoCalls(f.recordTerminal);
    expectNoCalls(copyText);
    expectAbsent('toast');
  });

  it('scopes a local inaccuracy record to the current query session', async () => {
    const user = await renderCleanserResults();
    await user.click(firstReportButton());
    expectReportRecorded();
    await user.click(firstReportButton());
    expect(firstReportButton()).toBeDisabled();

    await searchCleanser(user);
    expectAbsent('report-status-1');
    expect(firstReportButton()).not.toBeDisabled();
  });

  it('calls reportInaccuracy only for live UUID query ids', async () => {
    const f = connectProduct();
    const reportInaccuracy = vi.fn(async (
      request: ProductInaccuracyRequest,
    ) => ({
      ok: true as const,
      sessionEpoch: request.sessionEpoch,
      generation: request.generation,
      recorded: true,
    }));
    window.customerAgent!.productSearch!.reportInaccuracy = reportInaccuracy;
    await prepareProductQuery();
    click(firstReportButton());
    await waitFor(() => expect(reportInaccuracy).toHaveBeenCalledWith(expect.objectContaining({
      queryId: sampleId,
      scriptId: 'script-synthetic',
    })));
    expectReportRecorded();

    reportInaccuracy.mockClear();
    f.search.mockImplementation(async request =>
      productSearchReply({ ...request, platform: 'all' }, { queryId: 'local-not-a-uuid' }));
    changeQuestion('另一发货问题');
    click(searchButton());
    await findByTestId('report-inaccuracy-button-1');
    click(firstReportButton());
    expectPresent(await findByText(reportError));
    expectAbsent('report-status-1');
    expectNoCalls(reportInaccuracy);
  });

  it('still invokes reportInaccuracy for collection_disabled UUID queries', async () => {
    const f = connectProduct();
    f.search.mockImplementation(async request =>
      productSearchReply({ ...request, platform: 'all' }, { telemetryStatus: 'collection_disabled' }));
    const reportInaccuracy = vi.fn(async (
      request: ProductInaccuracyRequest,
    ) => ({
      ok: true as const,
      sessionEpoch: request.sessionEpoch,
      generation: request.generation,
      recorded: false,
    }));
    window.customerAgent!.productSearch!.reportInaccuracy = reportInaccuracy;
    await prepareProductQuery();
    click(firstReportButton());
    await waitFor(() => expect(reportInaccuracy).toHaveBeenCalledWith(expect.objectContaining({
      queryId: sampleId,
      scriptId: 'script-synthetic',
    })));
    expectPresent(await findByText(reportError));
    expectAbsent('report-status-1');
  });

  it.each(['failure', 'rejection'] as const)('explains when an inaccuracy report has a %s', async failure => {
    connectProduct();
    const reportInaccuracy = vi.fn(async (
      request: ProductInaccuracyRequest,
    ) => {
      if (failure === 'rejection') throw new Error('synthetic unavailable');
      return {
        ok: false as const,
        sessionEpoch: request.sessionEpoch,
        generation: request.generation,
        code: 'RATE_LIMITED' as const,
        message: '操作过于频繁，请稍后重试',
      };
    });
    window.customerAgent!.productSearch!.reportInaccuracy = reportInaccuracy;
    await prepareProductQuery();
    click(firstReportButton());
    await waitFor(() => expect(reportInaccuracy).toHaveBeenCalled());
    expectPresent(await findByText('话术反馈结果未确认，请联系话术师。'));
    expectAbsent('report-status-1');
    expect(firstReportButton()).not.toBeDisabled();
  });

  it('does not claim a product report was recorded when the reporting capability is missing', async () => {
    connectProduct();
    await prepareProductQuery();
    click(firstReportButton());
    expectPresent(await findByText(reportError));
    expectAbsent('report-status-1');
  });

  it('does not attach a late report failure to a newer query', async () => {
    const f = connectProduct();
    const pending = deferred<ProductInaccuracyResult>();
    window.customerAgent!.productSearch!.reportInaccuracy = vi.fn(() => pending.promise);
    await prepareProductQuery();
    click(firstReportButton());
    changeQuestion('另一发货问题');
    click(searchButton());
    await waitFor(() => expectCalls(f.search, 2));
    await act(async () => pending.resolve({ ok: false, sessionEpoch: 10, generation: 1,
      code: 'UNAVAILABLE', message: '服务暂不可用' }));
    expectTextAbsent('话术反馈结果未确认，请联系话术师。');
    expectAbsent('report-status-1');
  });

  it('dismisses with Esc after copy without implying the reply was sent', async () => {
    const user = await renderCleanserResults();
    await user.click(firstCopyButton());
    await findByTestId('toast');
    keyDown(window, { key: 'Escape' });
    expect(dismiss).toHaveBeenCalledWith(true);
    expectTextAbsent('已发送');
  });

  it('does not accept typed digits after collapse until search is activated again', async () => {
    const user = renderWithUser();
    activateQuery();
    await user.type(questionInput(), '123');
    expectValue(questionInput(), '123');

    dispatchOverlay(collapseCommand);

    const input = questionInput();
    expectShellData('parked', 'true');
    expectValue(input, '');
    expect(input).toHaveAttribute('readonly');
    keyDown(window, { key: '4', code: 'Digit4' });
    keyDown(input, { key: '5', code: 'Digit5' });
    keyDown(input, { key: '6', code: 'Digit6' });
    expectValue(input, '');
    expectShellData('parked', 'true');
  });

  it('clears customer text and transient results when the overlay collapses', async () => {
    const user = await renderCleanserResults();
    await user.click(firstCopyButton());
    await findByTestId('toast');

    dispatchOverlay(collapseCommand);

    expectValue(questionInput(), '');
    expectAbsent('result-pane');
    expectAbsent('toast');
  });

  it('shows a recoverable copy error with retry', async () => {
    const user = userEvent.setup();
    copyText.mockResolvedValue({ ok: false, message: '复制失败，请重试' });
    renderQuery();
    await searchCleanser(user);
    await user.click(firstCopyButton());
    expectText(await findByTestId('error-state'), '复制失败，请重试');
    expectPresent(getByTestId('retry-button'));
  });

  it('never auto-dismisses after a failed copy', async () => {
    const user = userEvent.setup();
    copyText.mockResolvedValue({ ok: false, message: '复制失败，请重试' });
    renderQuery();
    await searchCleanser(user);
    vi.useFakeTimers();

    await act(async () => {
      click(firstCopyButton());
      await Promise.resolve();
    });
    expectContent('error-state', '复制失败，请重试');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expectNoCalls(dismiss);
    expectPresent(getByTestId('error-state'));
  });

  it('cancels an old success-dismiss timer when a new session opens', async () => {
    await renderCleanserResults();
    vi.useFakeTimers();

    await act(async () => {
      click(firstCopyButton());
      await Promise.resolve();
    });
    expectContent('toast', COPY_SUCCESS_MESSAGE);
    dispatchOverlay(
      collapseCommand,
      () => ({ type: 'activate-search', anchor: 'left', animate: true }),
    );
    change(questionInput(), {
      target: { value: '新会话问题' },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expectNoCalls(dismiss);
    expectValue(questionInput(), '新会话问题');
    expectAbsent('toast');
  });

  it('ignores a late copy promise after collapse and reopen', async () => {
    const user = userEvent.setup();
    const lateCopy = deferred<{ ok: true } | { ok: false; message: string }>();
    copyText.mockReturnValueOnce(lateCopy.promise);
    renderQuery();
    await searchCleanser(user);
    click(firstCopyButton());

    dispatchOverlay(
      () => collapseCommand('right'),
      () => ({ type: 'activate-search', anchor: 'right', animate: true }),
    );
    change(questionInput(), {
      target: { value: '重开后的问题' },
    });
    await act(async () => {
      lateCopy.resolve({ ok: true });
      await lateCopy.promise;
      await Promise.resolve();
    });

    expectValue(questionInput(), '重开后的问题');
    expectAbsent('toast');
    expectShellData('phase', 'SEARCH_INPUT');
    expectNoCalls(dismiss);
  });

  it('rejects a 2001-character query without searching the fixture', async () => {
    renderQuery();
    change(questionInput(), {
      target: { value: '啊'.repeat(MAX_QUERY_CHARS + 1) },
    });
    click(searchButton());
    expectText(await findByTestId('validation-error'), QUERY_TOO_LONG_MESSAGE);
    expectAbsent('result-list');
  });

  it('shows the shortcut fallback when registration failed', async () => {
    getWindowContext.mockResolvedValue({
      ...queryWindow,
      shortcut: {
        ...queryShortcut,
        registered: false,
        message: '全局快捷键 ⌘⇧空格 注册失败，可能被系统或其他软件占用。请点击狐狸头打开查询窗。',
      },
    });
    renderQuery();
    expectText(await findByTestId('shortcut-fallback'), '注册失败');
  });

  it('clears the shortcut fallback when Main reports successful registration', async () => {
    const { accelerator } = queryShortcut;
    getWindowContext.mockResolvedValue({
      ...queryWindow,
      shortcut: { registered: false, accelerator, message: '快捷键注册失败' },
      snapshot: activeQuerySnapshot(),
    });
    renderQuery();
    expectText(await findByTestId('shortcut-fallback'), '快捷键注册失败');
    dispatchOverlay(() => ({ type: 'shortcut-status', registered: true, accelerator, message: '' }));
    expectAbsent('shortcut-fallback');
    expect(questionInput()).toBeEnabled();
    expect(searchButton()).toBeEnabled();
  });

  it.each([true, false])('keeps live shortcut registered=%s when the older context arrives', async (registered) => {
    const context = deferred<WindowContext>();
    getWindowContext.mockReturnValue(context.promise);
    renderQuery();
    const shortcut = {
      registered,
      accelerator: queryShortcut.accelerator,
      message: registered ? '' : '快捷键不可用，请点击打开',
    };
    dispatchOverlay(() => ({ type: 'shortcut-status', ...shortcut }));
    await act(async () => {
      context.resolve({
        ...queryWindow,
        shortcut: { ...shortcut, registered: !registered, message: '旧状态' },
        snapshot: activeQuerySnapshot(),
      });
    });
    if (registered) {
      expectAbsent('shortcut-fallback');
    } else {
      expectContent('shortcut-fallback', shortcut.message);
    }
  });

  it.each([
    ['darwin', '⌘⇧空格'],
    ['win32', 'Ctrl+Shift+Space'],
  ] as const)(
    'renders the %s shortcut label from the window context platform',
    async (platform, shortcutLabel) => {
      getWindowContext.mockResolvedValue({
        ...queryWindow,
        platform,
        shortcut: { ...queryShortcut },
      });

      renderQuery();

      await waitFor(() => expectCalls(getWindowContext, 1));
      expect(document.getElementById('query-guidance')).toBeNull();
      expectTextAbsent(shortcutLabel);
    },
  );

  it.each(['EMPTY', 'ERROR'])('measures shortcut and %s banners as independent layout owners', async (phase) => {
    getWindowContext.mockResolvedValue({
      ...queryWindow,
      shortcut: { ...queryShortcut, registered: false, message: '全局快捷键注册失败' },
      snapshot: activeQuerySnapshot(),
    });
    if (phase === 'ERROR') copyText.mockResolvedValue({ ok: false, message: '复制失败，请重试' });
    const offsetHeight = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function measuredHeight(this: HTMLElement) {
        if (this.classList.contains('query-capsule')) return 88;
        if (this.classList.contains('shortcut-banner')) return 24;
        if (this.classList.contains('status-banner')) return 80;
        return 0;
      });
    const domRect = (top: number, bottom: number) => ({
      x: 0,
      y: top,
      top,
      bottom,
      left: 0,
      right: 0,
      width: 0,
      height: Math.max(0, bottom - top),
      toJSON: () => ({}),
    }) as DOMRect;
    const boundingClientRect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function measuredRect(this: HTMLElement) {
        if (this.classList.contains('query-shell')) return domRect(40, 40);
        if (this.classList.contains('shortcut-banner')) return domRect(208, 232);
        if (this.classList.contains('status-banner')) return domRect(204, 284);
        return domRect(200, 248);
      });

    try {
      const user = renderWithUser();
      expectVisible(await findByTestId('shortcut-fallback'));
      if (phase === 'ERROR') {
        await searchCleanser(user);
        await user.click(firstCopyButton());
      } else {
        activateQueryIfParked();
        await user.type(questionInput(), lunchQuery);
        await user.click(searchButton());
      }
      expectVisible(await findByTestId(phase === 'ERROR' ? 'error-state' : 'no-hit'));
      expectVisible(getByTestId('shortcut-fallback'));
      await waitFor(() => {
        const layoutRequest = reportQueryLayout.mock.calls
          .map(([request]) => request)
          .reverse()
          .find((request) => request.phase === phase);
        // Intrinsic is 88 + 24 + 80 + 12 = 204. The DOM branch must instead
        // use the lower status-banner edge: 284 - shellTop 40 + 12 = 256.
        expect(layoutRequest?.desiredHeight).toBe(256);
      });
    } finally {
      boundingClientRect.mockRestore();
      offsetHeight.mockRestore();
    }
  });

  it('keeps manual search usable when getWindowContext rejects', async () => {
    getWindowContext.mockRejectedValueOnce(new Error('window context unavailable'));
    const user = renderWithUser();
    await waitFor(() => expectCalls(getWindowContext, 1));
    expectAbsent('shortcut-fallback');
    await searchCleanser(user, false);
    expectPresent(firstCopyButton());
    expect(questionInput()).toBeEnabled();
    expectNoCalls(reportUiPhase);
  });

  it('starts login from the dashboard entry when unsigned, then opens the dashboard', async () => {
    const user = userEvent.setup();
    const signedOut = unsignedProductSession();
    const signedIn = signedInProductAgent(2);
    const pending = deferred<typeof signedIn>();
    const login = vi.fn().mockReturnValue(pending.promise);
    mockProductSession(signedOut, { login });
    renderQuery();
    await findByRole('button', { name: '登录' });

    await user.click(getByTestId('open-dashboard'));
    expectOneCall(login);
    expectNoCalls(openDashboard);
    await act(async () => pending.resolve(signedIn));
    await findLogout();
    await waitFor(() => expectCalls(openDashboard, 1));
  });

  it('opens the dashboard after an in-flight login when the dashboard entry is clicked second', async () => {
    const user = userEvent.setup();
    const signedOut = unsignedProductSession();
    const signedIn = signedInProductAgent(2);
    const pending = deferred<typeof signedIn>();
    const login = vi.fn().mockReturnValue(pending.promise);
    mockProductSession(signedOut, { login });
    renderQuery();
    await findByRole('button', { name: '登录' });

    await user.click(loginButton());
    expectOneCall(login);
    await user.click(getByTestId('open-dashboard'));
    expectOneCall(login);
    expectNoCalls(openDashboard);
    await act(async () => pending.resolve(signedIn));
    await waitFor(() => expectCalls(openDashboard, 1));
  });

  it('does not open the dashboard when login from the dashboard entry fails', async () => {
    const user = userEvent.setup();
    const signedOut = unsignedProductSession();
    mockProductSession(signedOut, {
      login: vi.fn().mockRejectedValue(new Error('login window failed')),
    });
    renderQuery();
    await findByRole('button', { name: '登录' });

    await user.click(getByTestId('open-dashboard'));
    await waitFor(() => expect(window.customerAgent?.product?.login).toHaveBeenCalledOnce());
    expectNoCalls(openDashboard);
    expectPresent(loginButton());
  });

  it('opens the dashboard without logging in again when already signed in', async () => {
    const user = userEvent.setup();
    connectProduct();
    await renderSignedInQuery();
    const login = window.customerAgent?.product?.login as ReturnType<typeof vi.fn>;
    login.mockClear();

    await user.click(getByTestId('open-dashboard'));
    expectNoCalls(login);
    expectCalls(openDashboard, 1);
  });

  it('offers a secondary dashboard entry that does not search', async () => {
    const user = renderWithUser();
    const dashboardEntry = getByTestId('open-dashboard');
    expect(dashboardEntry).toHaveAccessibleName('打开运营工作台');
    expect(dashboardEntry).toHaveAttribute('title', '打开运营工作台');
    expect(dashboardEntry).not.toHaveTextContent('工作台');
    expect(dashboardEntry.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    await user.click(dashboardEntry);
    expectCalls(openDashboard, 1);
    expectNoCalls(copyText);
    expectAbsent('result-list');
  });

  it('keeps query usable and offers retry feedback when dashboard opening fails', async () => {
    const user = userEvent.setup();
    openDashboard
      .mockResolvedValueOnce({ ok: false, message: '工作台未打开，请重试。查询窗口仍保持可用。' })
      .mockResolvedValueOnce({ ok: true });
    renderQuery();

    await user.click(getByTestId('open-dashboard'));
    expectText(await findByTestId('error-state'), '工作台未打开，请重试');
    expectVisible(questionInput());
    expectAbsent('result-list');

    await user.click(getByTestId('retry-button'));
    expectCalls(openDashboard, 2);
    await waitFor(() => {
      expectAbsent('error-state');
    });
  });

  it('does not pretend success when dashboard opening rejects', async () => {
    const user = userEvent.setup();
    openDashboard.mockRejectedValueOnce(new Error('dashboard failed'));
    renderQuery();

    await user.click(getByTestId('open-dashboard'));
    expectText(await findByTestId('error-state'), '工作台未打开，请重试');
    expectVisible(questionInput());
  });

  function openQuerySession(handoffId: number) {
    dispatchOverlay(
      () => ({ type: 'overlay-snapshot', snapshot: activeQuerySnapshot(handoffId) }),
      () => ({
        type: 'prepare-search',
        handoffId,
        anchor: 'left',
        handoffCenterX: 44,
        handoffCenterY: 44,
        viewport: { width: 600, height: 88 },
        foxVisualTransform: IDENTITY_FOX_VISUAL_TRANSFORM,
      }),
    );
    dispatchOverlay(() => ({ type: 'activate-search', handoffId, anchor: 'left', animate: false }));
  }

  it('ignores stale layout ACKs from another session and keeps the new session waiting', async () => {
    reportQueryLayout.mockReturnValue(new Promise(() => {}));
    const user = renderWithUser();
    openQuerySession(4);
    activateQueryIfParked();
    await user.type(questionInput(), cleanserQuery);
    await user.click(searchButton());
    await findByTestId('script-card-1');
    await waitFor(() =>
      expectShellData('layout-ready', 'false'),
    );

    dispatchLayoutAck(1, 1, 620);
    expectShellData('layout-ready', 'false');
    expect(resizeGrip()).not.toHaveAttribute('aria-valuenow', '620');

    openQuerySession(9);
    activateQueryIfParked();
    await user.type(questionInput(), cleanserQuery);
    await user.click(searchButton());
    await findByTestId('script-card-1');
    await waitFor(() =>
      expectShellData('layout-ready', 'false'),
    );
    dispatchLayoutAck(4, 2, 620);
    expectShellData('layout-ready', 'false');

    dispatchLayoutAck(9, 3, 430, 'RESULTS', 'top');
    await waitFor(() =>
      expectShellData('layout-ready', 'true'),
    );
    expect(resizeGrip()).toHaveAttribute('aria-valuenow', '430');
    expect(resizeGrip()).toHaveAttribute('data-edge', 'top');
  });

  function mockPointerResize() {
    let height = 312;
    resizeQuery.mockImplementation(async request => {
      if (request.type === 'update') height = 400;
      if (request.type === 'cancel') height = 312;
      return layoutReply({ ...request, phase: 'RESULTS', resultCount: 3 }, height);
    });
  }

  function captureResizePointers(grip: HTMLElement) {
    const captured = new Set<number>();
    Object.assign(grip, {
      setPointerCapture(id: number) { captured.add(id); },
      hasPointerCapture(id: number) { return captured.has(id); },
      releasePointerCapture(id: number) { captured.delete(id); },
    });
    return captured;
  }

  it('rejects a second resize pointer, rolls back cancel after height changes, then allows another drag', async () => {
    mockPointerResize();
    const user = renderWithUser();
    openQuerySession(4);
    await searchCleanser(user);
    await waitFor(() =>
      expectShellData('layout-ready', 'true'),
    );
    const grip = resizeGrip();
    const captured = captureResizePointers(grip);
    let pendingFrame: FrameRequestCallback | null = null;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 17;
    });

    fireEvent.pointerDown(grip, { button: 0, buttons: 1, pointerId: 3, screenY: 400 });
    expect(resizeQuery.mock.calls.filter((call) => call[0].type === 'begin')).toHaveLength(1);
    fireEvent.pointerDown(grip, { button: 0, buttons: 1, pointerId: 4, screenY: 410 });
    expect(resizeQuery.mock.calls.filter((call) => call[0].type === 'begin')).toHaveLength(1);

    fireEvent.pointerMove(grip, { buttons: 1, pointerId: 3, screenY: 460, clientY: 460 });
    expect(pendingFrame).not.toBeNull();
    act(() => pendingFrame?.(performance.now()));
    await waitFor(() => expect(resizeQuery).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'update' }),
    ));
    await waitFor(() => expect(grip).toHaveAttribute('aria-valuenow', '400'));

    fireEvent.pointerCancel(grip, { pointerId: 3 });
    await waitFor(() => expect(grip).toHaveAttribute('aria-valuenow', '312'));
    expect(captured.has(3)).toBe(false);

    fireEvent.blur(window);
    fireEvent.pointerDown(grip, { button: 0, buttons: 1, pointerId: 5, screenY: 400 });
    expect(resizeQuery.mock.calls.filter((call) => call[0].type === 'begin')).toHaveLength(2);
    raf.mockRestore();
  });

  it('includes the final two-axis pointer movement even when the resize frame has not run', async () => {
    const user = renderWithUser();
    openQuerySession(4);
    await searchCleanser(user);
    const corner = getByTestId('query-resize-bottom-right');
    function firePointer(type: string, x: number, y: number, buttons: number) {
      const event = new MouseEvent(type, { bubbles: true, screenX: x, screenY: y, buttons });
      Object.defineProperty(event, 'pointerId', { value: 8 });
      fireEvent(corner, event);
    }
    firePointer('pointerdown', 630, 410, 1);
    firePointer('pointermove', 670, 440, 1);
    firePointer('pointerup', 675, 446, 0);
    expect(resizeQuery).toHaveBeenCalledWith(expect.objectContaining({ type: 'begin', direction: 'bottom-right' }));
    expect(resizeQuery).toHaveBeenCalledWith(expect.objectContaining({ type: 'end', deltaX: 45, deltaY: 36 }));
    expect(resizeQuery.mock.calls.filter((call) => call[0].type === 'end')).toHaveLength(1);
  });

  it('requests result bounds without a frame and reveals results after a matching ACK', async () => {
    reportQueryLayout.mockReturnValue(new Promise(() => {}));
    const user = renderWithUser();
    openQuerySession(4);
    activateQueryIfParked();
    await user.type(questionInput(), cleanserQuery);
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    try {
      await user.click(searchButton());
      await findByTestId('script-card-3');
      expectShellData('layout-ready', 'false');
      expect(queryShell()).toHaveClass('is-awaiting-layout');
      expect(reportQueryLayout).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: 4, sequence: 1, phase: 'RESULTS', resultCount: 3 }),
      );
      const request = lastLayoutRequest();
      expect(reportUiPhase).toHaveBeenLastCalledWith('RESULTS', 3, request.identity);
    } finally {
      raf.mockRestore();
    }
    dispatchLayoutAck(4, 2, 240, 'EMPTY');
    expectShellData('layout-ready', 'false');

    dispatchLayoutAck(4, 2, 430);
    expectShellData('layout-ready', 'true');
    expect(queryShell()).not.toHaveClass('is-awaiting-layout');
    expect(resizeGrip()).toHaveAttribute('aria-valuenow', '430');

    dispatchLayoutAck(4, 2, 620);
    expect(resizeGrip()).toHaveAttribute('aria-valuenow', '430');

    dispatchLayoutAck(4, 1, 340);
    expect(resizeGrip()).toHaveAttribute('aria-valuenow', '430');

    reportQueryLayout.mockImplementation(async request => layoutReply(request, 480));
    await user.click(searchButton());
    await waitFor(() => expect(resizeGrip()).toHaveAttribute('aria-valuenow', '480'));
    expect(reportQueryLayout).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 4, sequence: 3, phase: 'RESULTS', resultCount: 3 }),
    );
  });

  it.each([
    { buttons: 1, operation: 'cancel', height: 312 },
    { buttons: 0, operation: 'end', height: 400 },
  ] as const)('finishes a resize with $operation when capture is lost with buttons=$buttons', async ({ buttons, operation, height }) => {
    mockPointerResize();
    const user = renderWithUser();
    openQuerySession(4);
    await searchCleanser(user);
    const grip = resizeGrip();
    const captured = captureResizePointers(grip);
    let pendingFrame: FrameRequestCallback | null = null;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      pendingFrame = callback;
      return 21;
    });

    function firePointer(type: string, pointerId: number, pressed: number, screenY: number) {
      const event = new MouseEvent(type, { bubbles: true, buttons: pressed, screenY });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(grip, event);
    }
    firePointer('pointerdown', 8, 1, 400);
    firePointer('pointermove', 8, 1, 460);
    act(() => pendingFrame?.(performance.now()));
    await waitFor(() => expect(grip).toHaveAttribute('aria-valuenow', '400'));

    captured.delete(8);
    firePointer('lostpointercapture', 8, buttons, 100);
    await waitFor(() => expect(grip).toHaveAttribute('aria-valuenow', String(height)));
    firePointer('pointerup', 8, 0, 460);
    fireEvent.blur(window);
    const finishes = resizeQuery.mock.calls.map(([request]) => request)
      .filter(request => request.type === 'cancel' || request.type === 'end');
    expect(finishes).toEqual([expect.objectContaining({ type: operation })]);
    if (operation === 'end') expect(finishes[0]).toMatchObject({ deltaX: 0, deltaY: 60 });
    expect(captured.has(8)).toBe(false);

    firePointer('pointerdown', 9, 1, 400);
    expect(resizeQuery.mock.calls.filter((call) => call[0].type === 'begin')).toHaveLength(2);
    raf.mockRestore();
  });
  function faqContext(overrides: Partial<IntakeQueryContext> = {}) {
    return { ok: true as const, ...emptyIntakeQueryContext(), shops: ['shop-a'], shopId: 'shop-a', ...overrides };
  }

  function mockFaqQuery(mode = vi.fn<IntakeQueryApi['mode']>().mockResolvedValue({ ok: true, enabled: true })) {
    const mocks = {
      mode,
      access: vi.fn<IntakeQueryApi['access']>().mockResolvedValue(faqContext()),
      selectConditions: vi.fn(),
      selectShop: vi.fn<IntakeQueryApi['selectShop']>(),
      search: vi.fn<IntakeQueryApi['search']>(),
      copy: vi.fn<IntakeQueryApi['copy']>(),
      cancel: vi.fn<IntakeQueryApi['cancel']>().mockResolvedValue({ ok: true, cancelled: true }),
    };
    const api: IntakeQueryApi & typeof mocks = { ...mocks, onInvalidated: () => () => {} };
    window.customerAgent!.intakeQuery = api;
    return api;
  }

  function connectFaqQuery() {
    connectProduct();
    const api = mockFaqQuery(vi.fn());
    api.search.mockResolvedValue(faqSearchReply());
    api.copy.mockResolvedValue({ ok: true, copied: true });
    return api;
  }

  function faqSignedIn() {
    return {
      ok: true, enabled: true, signedIn: true, sessionEpoch: 1, userId: 'synthetic', role: 'agent',
      authMode: 'mock', expiresAt: '2099-01-01T00:00:00Z', displayName: '合成坐席',
    } as const;
  }

  function mockFaqProduct(session = faqSignedIn()) {
    const onSessionChanged: ProductSessionApi['onSessionChanged'] = () => () => {};
    const product = {
      sessionStatus: vi.fn().mockResolvedValue(session),
      login: vi.fn(),
      logout: vi.fn(),
      currentNotice: vi.fn(),
      decideNotice: vi.fn(),
      onSessionChanged,
    };
    window.customerAgent!.product = product;
    return product;
  }

  const faqNoticeDecidedAt = '2026-01-01T00:00:00Z';

  function acceptedFaqNotice() {
    return { ok: true, sessionEpoch: 1, version: 'v1', decision: 'accepted', decided_at: faqNoticeDecidedAt } as const;
  }

  function faqNotice(decision: 'accepted' | null) {
    return {
      ok: true, sessionEpoch: 1, decision, decided_at: decision ? faqNoticeDecidedAt : null,
      notice: { version: 'v1', content: '合成告知', content_hash: 'a'.repeat(64), published_at: '2026-01-01T00:00:00Z' },
    };
  }

  function mockFaqProductWithNotice(decision: 'accepted' | null, session = faqSignedIn()) {
    const product = mockFaqProduct(session);
    product.currentNotice.mockResolvedValue(faqNotice(decision));
    if (decision === null) product.decideNotice.mockResolvedValue(acceptedFaqNotice());
    return product;
  }

  function captureFaqInvalidation(api: IntakeQueryApi) {
    let invalidate: (event: IntakeQueryInvalidationEvent) => void = () => {};
    api.onInvalidated = listener => { invalidate = listener; return () => {}; };
    return (event: IntakeQueryInvalidationEvent) => invalidate(event);
  }

  function captureFaqSopCandidates(api: IntakeQueryApi) {
    let receive: (event: IntakeSopCandidatesEvent) => void = () => {};
    api.onSopCandidates = listener => { receive = listener; return () => {}; };
    return (event: IntakeSopCandidatesEvent) => act(() => receive(event));
  }

  function renderFaqQuery() {
    render(<QueryApp intake />);
    activateQuery();
  }

  async function renderFaqQueryWithAccess(access: IntakeQueryApi['access']) {
    renderFaqQuery();
    await waitFor(() => expectOneCall(access));
  }

  async function renderReadyFaqQuery() {
    renderFaqQuery();
    await waitForFaqSearchEnabled();
  }

  function waitForFaqSearchEnabled() {
    return waitFor(() => expect(searchButton()).toBeEnabled());
  }

  function customerQuestion() {
    return screen.getByRole<HTMLInputElement>('textbox', { name: '客户问题' });
  }

  async function submitFaqQuestion(user: ReturnType<typeof userEvent.setup>, question = sampleQuery) {
    const input = customerQuestion();
    await user.type(input, `${question}{Enter}`);
    return input;
  }

  function clickFaqSearch(user: ReturnType<typeof userEvent.setup>, question: string) {
    changeQuestion(question);
    return user.click(searchButton());
  }

  function faqSearchContextId(search: ReturnType<typeof mockFaqQuery>['search'], index = 0) {
    return search.mock.calls[index][0].contextId;
  }

  function faqSearchReply(...rows: IntakeQueryRow[]) {
    return { ok: true as const, rows };
  }

  function faqRow(rank: IntakeQueryRow['rank'], overrides: Partial<Omit<IntakeQueryRow, 'kind' | 'rank'>> = {}): IntakeQueryRow {
    return {
      kind: 'intake', key: `faq-key-${rank}`, rank, title: `合成标题 ${rank}`,
      answerText: `合成正文 ${rank}\n保留换行`, applicabilityNote: '只用于合成演示', riskNote: '',
      releaseId: 'r1', validUntil: '2099-01-01T00:00:00Z', ...overrides,
    };
  }

  it.each(['applied', 'pending'])('keeps new FAQ cards waiting with a %s placeholder layout', async (placeholderState) => {
    const user = userEvent.setup();
    const { copy, search } = connectFaqQuery();
    const reply = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    search.mockReturnValue(reply.promise);
    reportQueryLayout.mockReturnValue(new Promise(() => {}));
    render(<QueryApp intake />);
    await waitForInitialSnapshot();
    await waitForFaqSearchEnabled();
    await clickFaqSearch(user, '合成问句');

    function projectLayout(request: QueryLayoutRequest, ackSequence: number, height: number, sequence = ackSequence) {
      const base = activeQuerySnapshot();
      dispatchOverlay(() => ({
        type: 'overlay-snapshot',
        snapshot: {
          ...base, contentPhase: 'RESULTS', resultCount: request.resultCount,
          contentRevision: request.identity.contentRevision,
          layout: { ...base.layout, handoffId: request.sessionId, sequence, ackSequence,
            desiredHeight: request.desiredHeight, appliedSize: height ? { width: 600, height } : null },
        },
      }));
    }
    await waitFor(() => expect(reportQueryLayout).toHaveBeenCalledWith(expect.objectContaining({ resultCount: 0 })));
    expect(screen.queryByTestId('query-resize-grip')).toBeNull();
    const placeholder = lastLayoutRequest();
    const shell = queryShell();
    if (placeholderState === 'applied') {
      projectLayout(placeholder, placeholder.sequence, 240);
      expectShellData('layout-ready', 'true', shell);
      expectShellData('query-height', '240', shell);
    } else {
      projectLayout(placeholder, placeholder.sequence - 1, 0);
    }

    await act(async () => reply.resolve(faqSearchReply(faqRow(1), faqRow(2), faqRow(3))));
    expectPresent(getByTestId('script-card-3'));
    const result = lastLayoutRequest();
    expect(result).toMatchObject({ resultCount: 3, sequence: placeholder.sequence + 1 });
    if (placeholderState === 'pending') projectLayout(placeholder, placeholder.sequence, 240);
    projectLayout(result, placeholder.sequence, 240);
    expect(shell).toHaveClass('is-awaiting-layout');
    expectShellData('layout-ready', 'false', shell);
    projectLayout(result, placeholder.sequence, 240, result.sequence);
    await waitFor(() => expect(getByTestId('result-pane')).toHaveFocus());
    expectShellData('layout-ready', 'false', shell);
    await user.keyboard('1');
    expectNoCalls(copy);

    projectLayout(result, result.sequence, 620);
    expectShellData('query-height', '620', shell);
    expectShellData('layout-ready', 'true', shell);
    expect(shell).not.toHaveClass('is-awaiting-layout');
    expect(firstCopyButton()).toBeEnabled();
    expectPresent(resizeGrip());
    projectLayout(result, placeholder.sequence, 240);
    expectShellData('query-height', '620', shell);
    await user.keyboard('1');
    expect(copy).toHaveBeenCalledExactlyOnceWith({ key: 'faq-key-1' });
  });

  it.each([true, false])('shows the empty FAQ scope and clears only active FAQ filters (%s)', async filtered => {
    const user = userEvent.setup();
    const api = connectFaqQuery();
    const menu = { ...faqContext({ products: [{ id: 'p', label: '商品甲' }], productIds: filtered ? ['p'] : [] }),
      workflow: { faqAvailable: true, filters: { products: [], productIds: [],
        scenarios: [{ id: 's', label: '场景乙' }], scenarioIds: ['s'] } } };
    api.access.mockResolvedValue(menu);
    api.selectConditions.mockResolvedValue({ ...menu, productIds: [] });
    api.search.mockResolvedValueOnce({ ok: true, rows: [], emptyScope: true });
    const sendCandidates = captureFaqSopCandidates(api);
    await renderFaqQueryWithAccess(api.access);
    await clickFaqSearch(user, '原合成问题');
    const message = await findByTestId('no-hit');
    expectText(message, '当前查询范围内没有可用话术');
    expectText(message, '联系话术师');
    expect(within(message).queryByRole('button', { name: '修改问句' })).toBeNull();
    if (!filtered) {
      expect(within(message).queryByRole('button', { name: '清除话术筛选' })).toBeNull();
      expectNoCalls(api.selectConditions);
      return;
    }
    expect(api.search).toHaveBeenCalledExactlyOnceWith({ queryText: '原合成问题', contextId: expect.any(String) });
    const contextId = faqSearchContextId(api.search);
    sendCandidates({ contextId, candidates: [{ key: '29454f4e-75cf-4d3c-a64a-90e8d161806e', label: '合成换货流程' }] });
    expectVisible(await findByRole('button', { name: '合成换货流程' }));
    await user.click(buttonNamed('清除话术筛选'));
    expect(api.selectConditions).toHaveBeenCalledExactlyOnceWith({ productIds: [], scenarioIds: [] });
    expectOneCall(api.search);
    expectNoCalls(api.copy);
    expectFocus(questionInput());
    expectValue(questionInput(), '原合成问题');
    expectVisible(await findByTestId('intake-query-filters'));
    expect(screen.getByRole('combobox')).toHaveValue('shop-a');
    expectVisible(screen.getByText('SOP 场景 · 已选 1'));
    expect(screen.queryByRole('button', { name: '合成换货流程' })).toBeNull();
    expectAbsent('no-hit');
    await user.keyboard('{Enter}');
    expectText(await findByTestId('no-hit'), '没找到可用话术');
    expectVisible(buttonNamed('修改问句'));
    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it('selects the original FAQ question after no hit and awaits an explicit resubmission', async () => {
    const user = userEvent.setup();
    const { access, search } = connectFaqQuery();
    await renderFaqQueryWithAccess(access);
    const input = await submitFaqQuestion(user, '原合成问题');
    const noHit = await findByTestId('no-hit');
    expect(noHit).not.toHaveTextContent(/升级|转交/);
    await user.click(within(noHit).getByRole('button', { name: '修改问句' }));
    expectFocus(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('原合成问题'.length);
    expectOneCall(search);
    await user.keyboard('新合成问题');
    expectValue(input, '新合成问题');
    expectOneCall(search);
    await user.keyboard('{Enter}');
    expect(search.mock.calls.map(([request]) => request.queryText)).toEqual(['原合成问题', '新合成问题']);
  });

  it.each(['explicit button', 'numeric shortcut'] as const)('uses the %s for the appropriate FAQ row', async method => {
    const user = userEvent.setup();
    const { access, search, copy } = connectFaqQuery();
    search.mockResolvedValue(faqSearchReply(faqRow(1, { riskNote: '先停手并确认' }), faqRow(2)));
    await renderFaqQueryWithAccess(access);
    await submitFaqQuestion(user, '合成问题');
    const risky = await findByTestId('script-card-1');
    const safe = getByTestId('script-card-2');
    const riskButton = within(risky).getByRole('button', { name: '复制话术' });
    const warning = within(risky).getByText('风险提示：先停手并确认');
    const applicability = within(risky).getByText('适用说明：只用于合成演示');
    expect(warning.compareDocumentPosition(within(risky).getByTestId('answer-text-1')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(applicability.compareDocumentPosition(riskButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(riskButton).toHaveAccessibleDescription('风险提示：先停手并确认 适用说明：只用于合成演示');
    expect(risky.querySelector('kbd')).toBeNull();
    expect(riskButton).not.toHaveAttribute('aria-keyshortcuts');
    expectText(safe.querySelector('kbd'), '2');
    expect(within(safe).getByRole('button', { name: '复制话术' })).toHaveAttribute('aria-keyshortcuts', '2');
    expectVisible(getByText('2 条 · 按 2 复制'));
    const pane = getByTestId('result-pane');
    await waitFor(() => {
      expectFocus(pane);
      expect(queryShell().dataset.layoutReady).toBe('true');
    });
    keyDown(pane, { key: '1', code: 'Digit1' });
    expectNoCalls(copy);
    if (method === 'explicit button') {
      riskButton.focus();
      await user.keyboard('{Enter}');
    } else {
      keyDown(pane, { key: '2', code: 'Digit2' });
    }
    expectText(await findByTestId('toast'), /^已复制$/);
    expect(copy).toHaveBeenCalledExactlyOnceWith({ key: method === 'explicit button' ? 'faq-key-1' : 'faq-key-2' });
    expectNoCalls(copyText);
  });

  it.each(['CLIPBOARD_FAILED', 'STALE'] as const)('recovers a FAQ copy from %s using only its applicable action', async code => {
    const user = userEvent.setup();
    const { access, search, copy } = connectFaqQuery();
    search.mockResolvedValue(faqSearchReply(faqRow(1)));
    copy.mockResolvedValueOnce(intakeQueryFailure(code));
    await renderFaqQueryWithAccess(access);
    await submitFaqQuestion(user, '合成问题');
    await user.click(await findFirstCopy());
    const error = await findByTestId('error-state');
    expectAbsent('toast');
    if (code === 'STALE') {
      expectAbsent('answer-text-1');
    }
    await user.click(within(error).getByRole('button', { name: '重试' }));
    if (code === 'CLIPBOARD_FAILED') {
      await findByTestId('toast');
      expectOneCall(search);
      expect(copy.mock.calls).toEqual([[{ key: 'faq-key-1' }], [{ key: 'faq-key-1' }]]);
    } else {
      await findByTestId('answer-text-1');
      expectCalls(search, 2);
      expectOneCall(copy);
    }
    expectOneCall(access);
  });

  it('validates an editable FAQ question in place and submits exactly 500 Unicode characters', async () => {
    const user = userEvent.setup();
    const { access, search } = connectFaqQuery();
    renderFaqQuery();
    await waitFor(() => expect(access).toHaveBeenCalled());
    const input = customerQuestion();
    const submit = buttonNamed('查询');
    const scope = scopeButton();
    const spaces = '\u3000  ';
    await user.type(input, `${spaces}{Enter}`);
    expect(input).toHaveAccessibleDescription(EMPTY_QUERY_MESSAGE);
    expectFocus(input);
    expectValue(input, spaces);
    expectAbsent('retry-button');

    const valid = '𠮷'.repeat(500);
    const tooLong = `${valid}啊`;
    await user.paste(tooLong);
    await user.click(submit);
    expect(input).toHaveAccessibleDescription('请输入最多 500 字的客户问题。');
    expectValue(input, `${spaces}${tooLong}`);
    expectFocus(input);
    expectAbsent('retry-button');
    expectNoCalls(search);

    await user.keyboard('{End}{Backspace}');
    expect(input).not.toHaveAttribute('aria-invalid');
    fireEvent.compositionStart(input);
    await user.keyboard('{Enter}');
    expectNoCalls(search);
    fireEvent.compositionEnd(input);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(search).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ queryText: valid })));
    await findByTestId('no-hit');
    expectAbsent('intake-query-filters');
    expect(scopeButton()).toBe(scope);
    expectText(scope, 'shop-a');

    change(input, { target: { value: spaces } });
    await user.click(submit);
    expectShellData('phase', 'SEARCH_INPUT');
    expectAbsent('result-pane');
    await user.click(scope);
    await user.click(submit);
    expect(getByTestId('intake-query-filters')).toHaveAttribute('data-open', 'true');
    expect(input).toHaveAccessibleDescription(EMPTY_QUERY_MESSAGE);
    expectOneCall(search);

    dispatchOverlay(() => ({ type: 'clear-content' }));
    expect(scope).toHaveAttribute('aria-expanded', 'false');
    expectAbsent('intake-query-filters');
    await user.click(scope);
    expectFocus(scope);
    expectVisible(getByRole('combobox', { name: '当前店铺' }));
    expectValue(input, spaces);
    expectOneCall(search);
  });

  it.each(['UNAVAILABLE', 'EXPIRED'] as const)('offers the recovery for a FAQ search that returns %s', async code => {
    const user = userEvent.setup();
    const { access, search } = connectFaqQuery();
    search.mockResolvedValueOnce(intakeQueryFailure(code));
    await renderFaqQueryWithAccess(access);
    const input = await submitFaqQuestion(user);
    const warning = await findByTestId('error-state');
    if (code === 'EXPIRED') {
      await user.click(within(warning).getByRole('button', { name: '刷新店铺' }));
      await waitFor(() => expectCalls(access, 2));
      expectOneCall(search);
      expectFocus(input);
      await user.keyboard('{Enter}');
    } else {
      await user.click(within(warning).getByRole('button', { name: '重试' }));
      expectOneCall(access);
    }
    await findByTestId('no-hit');
    expectValue(input, sampleQuery);
    expect(search.mock.calls.map(([request]) => request.queryText)).toEqual([sampleQuery, sampleQuery]);
  });

  it('offers login when the FAQ search refusal arrives before the session event', async () => {
    const user = userEvent.setup();
    const { access, search } = connectFaqQuery();
    search.mockResolvedValueOnce(intakeQueryFailure('UNAUTHORIZED'));
    await renderFaqQueryWithAccess(access);
    const input = await submitFaqQuestion(user);
    const login = await findByRole('button', { name: '登录' });
    expect(input).toHaveAccessibleDescription('登录已失效，请重新登录');
    expectValue(input, sampleQuery);
    expectAbsent('retry-button');
    await user.click(login);
    expect(window.customerAgent?.product?.login).toHaveBeenCalledOnce();
  });

  it('withdraws FAQ results on session expiry, keeps the question and distinguishes re-login from logout', async () => {
    const user = userEvent.setup();
    const { access, search } = connectFaqQuery();
    const product = window.customerAgent?.product;
    if (!product) throw new Error('Missing synthetic session port');
    const signedIn = await product.sessionStatus();
    if (!signedIn.ok || !signedIn.signedIn) throw new Error('Missing signed-in fixture');
    type SessionResult = Awaited<ReturnType<typeof product.sessionStatus>>;
    const signedOut = { ok: true, enabled: true, signedIn: false, sessionEpoch: signedIn.sessionEpoch + 1,
      userId: null, role: null, authMode: null, expiresAt: null, displayName: null, job: null } satisfies SessionResult;
    const relogged = { ...signedIn, sessionEpoch: signedOut.sessionEpoch + 1, job: null };
    const logout = { ...signedOut, sessionEpoch: relogged.sessionEpoch + 1 };
    const pendingLogout = deferred<SessionResult>();
    const reloggedCapability = deferred<boolean>();
    sopEntryAvailable.mockResolvedValueOnce(true).mockReturnValueOnce(reloggedCapability.promise);
    const manual = { name: '手动找流程' };
    let changeSession: (state: SessionResult) => void = () => {};
    product.onSessionChanged = listener => { changeSession = listener; return () => {}; };
    product.login = vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE', message: serviceError, sessionEpoch: signedOut.sessionEpoch })
      .mockResolvedValueOnce(relogged);
    product.logout = vi.fn().mockReturnValue(pendingLogout.promise);
    search.mockResolvedValueOnce(faqSearchReply(faqRow(1, { key: 'first', title: '合成标题', answerText: '合成正文', applicabilityNote: '' })));
    await renderFaqQueryWithAccess(access);
    const input = await submitFaqQuestion(user);
    const copy = await findFirstCopy();
    expectVisible(getByRole('button', manual));
    copy.focus();
    act(() => changeSession(signedOut));
    expectTextAbsent('合成正文');
    expectAbsent(firstCopyId);
    expect(screen.queryByRole('button', manual)).not.toBeInTheDocument();
    expectShellData('phase', 'SEARCH_INPUT');
    expectAbsent('result-pane');
    expectFocus(input);
    expectValue(input, sampleQuery);
    act(() => changeSession(signedOut));
    expect(input).toHaveAccessibleDescription('登录已失效，请重新登录');

    await user.click(loginButton());
    expectText(await findByTestId('session-notice-failed'), serviceError);
    await user.click(loginButton());
    expectText(await findByTestId(sessionReady), '登录成功');
    expect(screen.queryByRole('button', manual)).not.toBeInTheDocument();
    await act(async () => reloggedCapability.resolve(true));
    expectVisible(getByRole('button', manual));
    expectFocus(input);
    expectValue(input, sampleQuery);
    expectOneCall(search);

    sopOpen.mockRejectedValueOnce(new Error('Synthetic window open failure'));
    await user.click(getByRole('button', manual));
    expectVisible(await findByText('流程没有打开，请重试。'));
    expectAbsent(sessionReady);

    await user.click(buttonNamed(/· 退出$/));
    act(() => changeSession(logout));
    expectAbsent('session-notice-expired');
    await act(async () => pendingLogout.resolve(logout));
    await waitFor(() => expect(loginButton()).toBeVisible());
    act(() => changeSession(logout));
    expectAbsent('session-notice-expired');
    expectValue(input, sampleQuery);
  });

  it('refreshes failed FAQ shop discovery without submitting the question again', async () => {
    const user = userEvent.setup();
    connectProduct();
    const { access, search } = mockFaqQuery(vi.fn());
    access.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', message: '店铺读取失败。' });
    search.mockResolvedValue(faqSearchReply());
    await renderFaqQueryWithAccess(access);
    const input = questionInput();
    await user.type(input, '合成客户问题{Enter}');
    const error = await findByTestId('error-state');
    expectText(error, '店铺读取失败。');
    await user.click(within(error).getByRole('button', { name: '刷新店铺' }));
    await waitFor(() => expectCalls(access, 2));
    expectNoCalls(search);
    await waitForFaqSearchEnabled();
    expectValue(input, sampleQuery);
    await user.click(searchButton());
    await waitFor(() => expectOneCall(search));
  });

  it('keeps a selected scope readable when folded and offers refresh when its qualification expires', async () => {
    vi.useFakeTimers();
    const { access, search, selectConditions } = connectFaqQuery();
    const context = faqContext({
      validUntil: new Date(Date.now() + 5_000).toISOString(), products: [{ id: 'product-a', label: '合成商品' }],
    });
    access.mockResolvedValueOnce(context);
    selectConditions.mockResolvedValue({ ...context, productIds: ['product-a'] });
    try {
      renderFaqQuery();
      await act(async () => {});
      const scope = scopeButton();
      const input = questionInput();
      change(input, { target: { value: '合成问句' } });
      expectText(scope, 'shop-a');
      expect(scope).not.toHaveTextContent('+');
      expect(scope).toHaveAccessibleDescription('shop-a · 商品全部 · 场景全部');
      fireEvent.pointerDown(scope);
      click(scope);
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(scopeButton()).toBe(scope);
      expectFocus(scope);
      expect(scope).toHaveAttribute('aria-expanded', 'true');
      expect(document.getElementById(scope.getAttribute('aria-controls') ?? '')).toContainElement(getByRole('combobox'));
      click(getByText('商品 · 全部'));
      await act(async () => { click(getByRole('checkbox', { name: '合成商品' })); });
      click(scope);
      expectAbsent('intake-query-filters');
      expect(scopeButton()).toBe(scope);
      expectFocus(scope);
      expect(scope).toHaveAttribute('aria-expanded', 'false');
      expect(scope).toHaveAttribute('data-selected', 'true');
      expectText(scope, 'shop-a+1');
      expect(scope).toHaveAccessibleDescription('shop-a · 商品 合成商品 · 场景全部');
      expectValue(input, '合成问句');
      expectNoCalls(search);

      await act(async () => { click(searchButton()); });
      expectOneCall(search);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
      const error = getByTestId('error-state');
      expectText(error, '查询范围资格已到期，请刷新店铺。');
      await act(async () => { click(within(error).getByRole('button', { name: '刷新店铺' })); });
      expectCalls(access, 2);
      expectOneCall(search);
      expectValue(input, '合成问句');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['success', 'rejected', 'thrown'] as const)('settles FAQ filter waits after %s and permits an explicit recovered query', async outcome => {
    const user = userEvent.setup();
    mockFaqProductWithNotice('accepted');
    const { access, search, selectConditions } = mockFaqQuery();
    const context = faqContext({ products: [{ id: 'product-a', label: '合成商品' }] });
    access.mockResolvedValue(context);
    const selection = deferred<typeof context | { ok: false; message: string }>();
    selectConditions.mockReturnValue(outcome === 'thrown'
      ? selection.promise.then(() => { throw new Error('synthetic transport failure'); })
      : selection.promise);
    search.mockResolvedValue(faqSearchReply());
    renderFaqQuery();
    await waitFor(() => expect(scopeButton()).toBeEnabled());
    await user.click(scopeButton());
    await user.click(await findByText('商品 · 全部'));
    changeQuestion(sampleQuery);
    await user.click(getByRole('checkbox', { name: '合成商品' }));
    expect(searchButton()).toBeDisabled();
    keyDown(questionInput(), { key: 'Enter', code: 'Enter' });
    expectVisible(await findByText(scopeLoading));
    expectAbsent('retry-button');
    expectTextAbsent('请输入最多 500 字的客户问题。');
    expectNoCalls(search);
    if (outcome === 'success') {
      await act(async () => selection.resolve({ ...context, productIds: ['product-a'] }));
    } else {
      await act(async () => {
        if (outcome === 'rejected') selection.resolve({ ok: false, message: '合成资格拒绝，请刷新店铺。' });
        else selection.resolve(context);
      });
      expectTextAbsent(scopeLoading);
      expectVisible(await findByText(outcome === 'rejected' ? '合成资格拒绝，请刷新店铺。' : '查询范围更新失败，请刷新店铺。'));
      expectNoCalls(search);
      await user.click(buttonNamed('刷新店铺'));
      await waitForFaqSearchEnabled();
    }
    expectTextAbsent(scopeLoading);
    expectValue(questionInput(), sampleQuery);
    expect(searchButton()).toBeEnabled();
    await user.click(searchButton());
    await waitFor(() => expect(search).toHaveBeenCalledWith(expect.objectContaining({ queryText: sampleQuery })));
  });


  it.each(['FAQ failed', 'FAQ empty'] as const)('keeps SOP actionable when %s', async outcome => {
    const user = userEvent.setup();
    mockFaqProduct();
    const api = mockFaqQuery();
    const faq = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    const { search } = api;
    search.mockReturnValue(faq.promise);
    const open = vi.fn().mockResolvedValue({ ok: true, opened: true });
    api.openSopCandidate = open;
    const sendCandidates = captureFaqSopCandidates(api);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '合成问句');
    const contextId = faqSearchContextId(search);
    const key = '29454f4e-75cf-4d3c-a64a-90e8d161806e';
    if (outcome === 'FAQ empty') {
      sendCandidates({ contextId, status: 'searching' });
      await act(async () => faq.resolve(faqSearchReply()));
      expectVisible(await findByText('正在查找 SOP 候选…'));
      expectAbsent('no-hit');
    }
    sendCandidates({ contextId, candidates: [{ key, label: '合成换货流程' }] });
    const candidate = await findByRole('button', { name: '合成换货流程' });
    expect(candidate).toBeEnabled();
    expectNoCalls(open);
    if (outcome === 'FAQ failed') {
      await act(async () => faq.resolve(intakeQueryFailure('UNAVAILABLE')));
      expectVisible(await findByText('查询未完成'));
    } else {
      expectVisible(await findByText('没有匹配的 FAQ 话术，可从上方选择流程办理。'));
      expectAbsent('no-hit');
      await user.click(buttonNamed('修改问句'));
      expectFocus(questionInput());
      expectOneCall(search);
      expectNoCalls(open);
    }
    expectVisible(candidate);
    await user.click(candidate);
    expect(open).toHaveBeenCalledExactlyOnceWith({ key });

    changeQuestion('下一问');
    sendCandidates({ contextId, candidates: [{ key, label: '旧问句的迟到结果' }] });
    expectAbsent('sop-candidates');
  });

  it('puts named SOPs above expanded filters, keeps one manual route and preserves three copyable FAQs after discovery fails', async () => {
    const user = userEvent.setup();
    mockFaqProduct();
    const api = mockFaqQuery();
    const { search, copy } = api;
    search.mockResolvedValue({ ok: true, rows: ([1, 2, 3] as const).map(rank => faqRow(rank, {
      title: `合成话术 ${rank}`, answerText: `合成话术正文 ${rank}`, applicabilityNote: '', riskNote: `合成风险提示 ${rank}`,
    })) });
    copy.mockResolvedValue({ ok: true, copied: true });
    sopEntryAvailable.mockResolvedValue(true);
    sopOpen.mockResolvedValue({ ok: true });
    const sendCandidates = captureFaqSopCandidates(api);
    await renderReadyFaqQuery();
    const manualName = { name: '手动找流程' };
    expectVisible(await findByRole('button', manualName));
    expectAbsent('result-pane');
    await user.click(scopeButton());
    expectFocus(scopeButton());
    const pane = getByTestId('result-pane');
    pane.scrollTop = 20;
    await clickFaqSearch(user, '合成问句');
    const copyButton = await findByTestId('copy-button-2');
    expectVisible(copyButton);
    expect(pane.scrollTop).toBe(0);
    const shell = queryShell();
    await waitFor(() => expectShellData('layout-ready', 'true', shell));
    const scope = scopeButton();
    await user.click(scope);
    expectAbsent('intake-query-filters');
    pane.scrollTop = 30;
    await user.click(scope);
    expect(pane.scrollTop).toBe(0);
    expectFocus(scope);
    await waitFor(() => expectShellData('layout-ready', 'true', shell));
    pane.scrollTop = 30;
    const contextId = faqSearchContextId(search);
    sendCandidates({ contextId, status: 'searching' });
    expectVisible(await findByText('正在查找 SOP 候选…'));
    expectShellData('layout-ready', 'true', shell);
    expect(copyButton).toBeEnabled();
    sendCandidates({ contextId, candidates: [{ key: 'sop-key', label: '合成售后流程' }] });
    expect(pane.scrollTop).toBe(30);
    const matched = getByRole('region', { name: '办理流程' });
    expect(pane.firstElementChild).toBe(matched);
    expect(getByTestId('intake-query-filters')).toHaveAttribute('data-open', 'true');
    expect(within(matched).getByRole('button', { name: '合成售后流程' })).toBeEnabled();
    expect(screen.getAllByRole('button', manualName)).toHaveLength(1);
    const cards = [1, 2, 3].map(rank => getByTestId(`script-card-${rank}`));
    expect(cards[0]?.nextElementSibling).toBe(cards[1]);
    expect(cards[1]?.nextElementSibling).toBe(cards[2]);
    expectVisible(within(cards[1]!).getByText('风险提示：合成风险提示 2'));

    sendCandidates({ contextId, candidates: [] });
    expect(pane.querySelector('[data-sop-candidates]')).toBeNull();
    expect(within(matched).getAllByRole('button')).toEqual([getByRole('button', manualName)]);
    await user.click(getByRole('button', manualName));
    expect(sopOpen).toHaveBeenCalledExactlyOnceWith('sop-query');
    expect(copyButton).toBeEnabled();
    sendCandidates({ contextId, status: 'unavailable' });
    expectVisible(await findByText('SOP 候选暂不可用，请重新查询。'));
    await user.click(copyButton);
    expect(copy).toHaveBeenCalledExactlyOnceWith({ key: 'faq-key-2' });
  });

  it('reveals the shop row inside a short pane after opening scope below five SOPs', async () => {
    const user = userEvent.setup();
    const api = connectFaqQuery();
    const { access, search } = api;
    search.mockResolvedValueOnce(faqSearchReply(faqRow(1, {
      key: 'first', title: '合成标题', answerText: '合成正文', applicabilityNote: '',
    })));
    const sendCandidates = captureFaqSopCandidates(api);
    await renderFaqQueryWithAccess(access);
    await submitFaqQuestion(user);
    expectVisible(await findByTestId('script-card-1'));
    const contextId = faqSearchContextId(search);
    sendCandidates({ contextId, candidates: Array.from({ length: 5 }, (_, index) => ({
      key: `sop-${index}`, label: `合成售后办理流程 ${index + 1}`,
    })) });
    const disclosure = getByText('选择办理流程（5）');
    const pane = getByTestId('result-pane');
    const scope = scopeButton();
    Object.defineProperties(pane, { clientHeight: { value: 151 }, clientTop: { value: 1 } });
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === pane) return new DOMRect(0, 88, 360, 152);
      if (this.classList.contains('intake-shop-control')) {
        const top = disclosure.parentElement?.hasAttribute('open') ? 600 : 140;
        return new DOMRect(12, top - pane.scrollTop, 324, 32);
      }
      return getRect.call(this);
    });
    try {
      scope.focus();
      await user.keyboard('{Enter}');
      expectVisible(await findByRole('combobox', { name: '当前店铺' }));
      expect(pane.scrollTop).toBe(0);
      await user.keyboard('{Enter}');
      expect(screen.queryByRole('combobox', { name: '当前店铺' })).not.toBeInTheDocument();

      await user.click(disclosure);
      expect(disclosure.parentElement).toHaveAttribute('open');
      scope.focus();
      await user.keyboard('{Enter}');
      expectVisible(await findByRole('combobox', { name: '当前店铺' }));
      await waitFor(() => expect(pane.scrollTop).toBe(392));
      expectFocus(scope);
      expect(pane.firstElementChild).toBe(getByRole('region', { name: '办理流程' }));
      expect(disclosure.parentElement).toHaveAttribute('open');
      expect(firstCopyButton()).toBeEnabled();
    } finally {
      rect.mockRestore();
    }
  });

  it.each([2, 3, 5])('keeps %s SOP candidates in order and opens only the selected flow', async count => {
    const user = userEvent.setup();
    connectProduct();
    const api = mockFaqQuery();
    const { access, search, copy, selectConditions } = api;
    const first = '29454f4e-75cf-4d3c-a64a-90e8d161806e';
    const second = 'b0238fcc-871d-41b9-934c-f9b153102c5b';
    const context = faqContext({ products: [{ id: 'product-a', label: '合成商品' }] });
    access.mockResolvedValue(context);
    selectConditions.mockResolvedValue({ ...context, productIds: ['product-a'] });
    const candidates = [
      { key: first, label: '合成核对候选' },
      { key: second, label: '合成退换候选' },
      ...Array.from({ length: count - 2 }, (_, index) => ({ key: `sop-${index}`, label: `合成候选 ${index}` })),
    ];
    search.mockResolvedValue(faqSearchReply(faqRow(1, {
      key: 'faq-key', title: '合成话术', answerText: '合成话术正文', applicabilityNote: '',
    })));
    copy.mockResolvedValue({ ok: true, copied: true });
    const openSopCandidate = vi.fn()
      .mockResolvedValueOnce(intakeQueryFailure('SOP_CANDIDATE_UNAVAILABLE'))
      .mockResolvedValueOnce({ ok: true, opened: true });
    api.openSopCandidate = openSopCandidate;
    const sendCandidates = captureFaqSopCandidates(api);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '合成问句');
    await findFirstCopy();
    const contextId = faqSearchContextId(search);
    sendCandidates({ contextId, candidates });
    const list = within(getByTestId('sop-candidates'));
    if (count > 2) {
      const disclosure = getByText(`选择办理流程（${count}）`, { exact: true });
      expect(disclosure.parentElement).not.toHaveAttribute('open');
      keyDown(disclosure, { key: '1', code: 'Digit1' });
      expectNoCalls(copy);
      await user.click(disclosure);
      expect(disclosure.parentElement).toHaveAttribute('open');
    } else {
      expectTextAbsent(/选择办理流程/);
    }
    expect(list.getAllByRole('button').map(button => button.textContent)).toEqual(candidates.map(candidate => candidate.label));
    expectNoCalls(openSopCandidate);
    const firstButton = buttonNamed('合成核对候选');
    const secondButton = buttonNamed('合成退换候选');

    await user.click(firstButton);
    expectVisible(await findByText('此流程暂不可用。'));
    expect(firstButton).toBeDisabled();
    expect(secondButton).toBeEnabled();
    expect(firstCopyButton()).toBeEnabled();
    await user.click(secondButton);
    expectVisible(await findByText('流程窗口已打开。'));
    expect(openSopCandidate.mock.calls).toEqual([[{ key: first }], [{ key: second }]]);
    const scope = scopeButton();
    await user.click(scope);
    await user.click(getByText('商品 · 全部'));
    await user.click(getByRole('checkbox', { name: '合成商品' }));
    expectAbsent('sop-candidates');
    expectAbsent(firstCopyId);
    expectValue(questionInput(), '合成问句');
    sendCandidates({ contextId, candidates });
    expectAbsent('sop-candidates');
    expectCalls(search, 1);
  });

  it('keeps FAQ notice visible, ignores stale results and lets a fresh query survive old expiry', async () => {
    const user = userEvent.setup();
    const signedIn = faqSignedIn();
    const product = mockFaqProductWithNotice(null, signedIn);
    product.login.mockResolvedValue(signedIn);
    const api = mockFaqQuery();
    const { access, selectShop, search, copy } = api;
    const menu = deferred<IntakeQueryResult<IntakeQueryContext>>();
    access.mockReturnValue(menu.promise);
    selectShop.mockResolvedValue(faqContext());
    search.mockResolvedValue(faqSearchReply());
    copy.mockResolvedValue({ ok: true, copied: true });
    const invalidate = captureFaqInvalidation(api);
    renderFaqQuery();
    expectTextAbsent(/MiniMax 只规划/);
    expectAbsent('notice-backdrop');
    await act(async () => menu.resolve(faqContext({ shopId: null })));
    await user.click(scopeButton());
    await user.selectOptions(getByRole('combobox', { name: '当前店铺' }), 'shop-a');
    await waitFor(() => expect(getByRole('combobox')).toHaveValue('shop-a'));
    const pending = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    search.mockReturnValueOnce(pending.promise);
    await clickFaqSearch(user, '洁面');
    await waitFor(() => expectCalls(search, 1));
    changeQuestion('已改变的问题');
    await act(async () => pending.resolve(faqSearchReply(faqRow(1, {
      key: 'old', title: '过期回调', answerText: '不应展示', applicabilityNote: '',
    }))));
    expectTextAbsent('不应展示');
    const fresh = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    search.mockReturnValueOnce(fresh.promise);
    await user.click(searchButton());
    act(() => invalidate({ reason: 'expired', contextId: faqSearchContextId(search) }));
    await act(async () => fresh.resolve(faqSearchReply(faqRow(1, {
      key: 'fresh', title: '新资格', answerText: '新的合成话术', applicabilityNote: '', releaseId: 'r2',
    }))));
    await user.click(await findFirstCopy());
    expect(copy).toHaveBeenCalledWith({ key: 'fresh' });
    expectNoCalls(copyText);
  });

  it.each([
    ['facts-expired', 'pending'], ['facts-expired', 'shown'], ['invalidated', 'pending'],
    ['invalidated', 'shown'], ['expired', 'pending'], ['expired', 'shown'],
  ] as const)('keeps a replacement query when an older %s event is delivered after it is %s', async (reason, delivery) => {
    const user = userEvent.setup();
    mockFaqProductWithNotice('accepted');
    const api = mockFaqQuery();
    const { search, copy, cancel } = api;
    const invalidate = captureFaqInvalidation(api);
    const oldCopy = deferred<IntakeQueryResult<{ copied: true }>>();
    const newCopy = deferred<IntakeQueryResult<{ copied: true }>>();
    const replacement = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    let deliverOldEvent = () => {};
    search.mockResolvedValueOnce(faqSearchReply(faqRow(1, {
      key: 'old', title: 'old', answerText: '旧合成正文', applicabilityNote: '',
    }))).mockReturnValueOnce(replacement.promise);
    copy.mockImplementationOnce(() => {
      const contextId = faqSearchContextId(search);
      deliverOldEvent = () => invalidate({ reason, contextId });
      return oldCopy.promise;
    }).mockReturnValueOnce(newCopy.promise);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '旧问题');
    await user.click(await findFirstCopy());
    await clickFaqSearch(user, '新问题');
    await waitFor(() => expectCalls(search, 2));
    const resolveReplacement = async () => act(async () => replacement.resolve(faqSearchReply(faqRow(1, {
      key: 'new', title: 'new', answerText: '新合成正文', applicabilityNote: '',
    }))));
    if (delivery === 'shown') {
      await resolveReplacement(); expect(await findByText('新合成正文')).toBeVisible();
      await user.click(firstCopyButton());
    }
    const cancellations = cancel.mock.calls.length;
    act(() => deliverOldEvent());
    expectCalls(cancel, cancellations);
    if (delivery === 'pending') await resolveReplacement();
    expectVisible(await findByText('新合成正文'));
    if (delivery === 'pending') await user.click(firstCopyButton());
    await act(async () => oldCopy.resolve({ ok: false, code: 'FACTS_EXPIRED', message: expiryNotice }));
    expectVisible(getByText('新合成正文'));
    await act(async () => newCopy.resolve({ ok: true, copied: true }));
    expectText(await findByTestId('toast'), COPY_SUCCESS_MESSAGE);
  });

  it.each(['event first', 'reply first'] as const)('refreshes FAQ scope after copy permission is denied with %s', async order => {
    const user = userEvent.setup();
    const api = connectFaqQuery();
    const { access, search, copy } = api;
    const invalidate = captureFaqInvalidation(api);
    const pending = deferred<ReturnType<typeof intakeQueryFailure>>();
    copy.mockReturnValueOnce(pending.promise);
    search.mockResolvedValueOnce(faqSearchReply(faqRow(1)));

    await renderReadyFaqQuery();
    const input = await submitFaqQuestion(user);
    await user.click(await findFirstCopy());
    const deliver = () => act(() => invalidate({ reason: 'invalidated', contextId: faqSearchContextId(search) }));
    const deny = () => act(async () => pending.resolve(intakeQueryFailure('FORBIDDEN')));
    if (order === 'event first') {
      deliver();
      expectTextAbsent(/合成正文 1/);
      await deny();
    } else {
      await deny();
      deliver();
    }

    expectAbsent(firstCopyId);
    expectTextAbsent(COPY_SUCCESS_MESSAGE);
    const error = getByTestId('error-state');
    await user.click(within(error).getByRole('button', { name: '刷新店铺' }));
    await waitFor(() => expectCalls(access, 2));
    expect(scopeButton()).toHaveAttribute('aria-expanded', 'true');
    expectOneCall(search);
    expectValue(input, sampleQuery);
  });

  it('clears a result and explains expired organization facts while its copy response is pending', async () => {
    const user = userEvent.setup();
    mockFaqProductWithNotice(null);
    const api = mockFaqQuery();
    const { search, copy } = api;
    const pending = deferred<IntakeQueryResult<{ copied: true }>>();
    search.mockResolvedValue(faqSearchReply(faqRow(1, {
      key: 'current', title: '合成标题', answerText: '合成正文', applicabilityNote: '',
    })));
    copy.mockReturnValue(pending.promise);
    const invalidate = captureFaqInvalidation(api);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '合成问题');
    await user.click(await findFirstCopy());
    act(() => invalidate({ reason: 'facts-expired', contextId: faqSearchContextId(search) }));
    expectVisible(await findByText(expiryNotice));
    expectTextAbsent('合成正文');
    await act(async () => pending.resolve({ ok: false, code: 'FACTS_EXPIRED', message: expiryNotice }));
    expectVisible(getByText(expiryNotice));
    expect(within(getByTestId('error-state')).queryByRole('button')).not.toBeInTheDocument();
    expectTextAbsent(COPY_SUCCESS_MESSAGE);
  });

  it.each([
    ['facts-expired', expiryNotice, null],
    ['invalidated', '请刷新店铺。', '刷新店铺'],
    ['expired', '资料资格已失效，请重新查询。', '重试'],
  ] as const)('rejects a late search reply after its own %s event arrives first', async (reason, message, action) => {
    const user = userEvent.setup();
    mockFaqProductWithNotice('accepted');
    const api = mockFaqQuery();
    const { search } = api;
    const pending = deferred<IntakeQueryResult<{ rows: IntakeQueryRow[] }>>();
    search.mockReturnValue(pending.promise);
    const invalidate = captureFaqInvalidation(api);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '合成问题');
    act(() => invalidate({ reason, contextId: faqSearchContextId(search) }));
    await act(async () => pending.resolve(faqSearchReply(faqRow(1, {
      key: 'stale', title: '失效标题', answerText: '失效正文', applicabilityNote: '',
    }))));
    expectTextAbsent('失效正文');
    const error = getByTestId('error-state');
    expectVisible(within(error).getByText(message));
    if (action) expect(within(error).getByRole('button', { name: action })).toBeVisible();
    else expect(within(error).queryByRole('button')).not.toBeInTheDocument();
  });

  it.each(['shop switch', 'logout'] as const)('ignores an old copy event after %s, but clears a current invalidation', async action => {
    const user = userEvent.setup();
    const signedIn = { ...faqSignedIn(), job: null };
    const signedOut = { ...signedIn, signedIn: false, sessionEpoch: 2, userId: null, role: null, authMode: null, expiresAt: null, displayName: null };
    const oldCopy = deferred<IntakeQueryResult<{ copied: true }>>();
    let sessionChanged: (event: ProductSessionResult) => void = () => {};
    const product = mockFaqProduct(signedIn);
    product.onSessionChanged = listener => { sessionChanged = listener; return () => {}; };
    const api = mockFaqQuery();
    const { search, access, selectShop, copy } = api;
    const invalidate = captureFaqInvalidation(api);
    const context = (shopId: string) => faqContext({ shops: ['shop-a', 'shop-b'], shopId });
    search.mockResolvedValueOnce(faqSearchReply(faqRow(1, {
      key: 'old', title: 'old', answerText: '旧店合成正文', applicabilityNote: '',
    }))).mockResolvedValueOnce(faqSearchReply(faqRow(1, {
      key: 'new', title: 'new', answerText: '新上下文合成正文', applicabilityNote: '',
    })));
    access.mockResolvedValue(context('shop-a'));
    selectShop.mockImplementation(async request => context(request.shopId));
    copy.mockReturnValue(oldCopy.promise);
    await renderReadyFaqQuery();
    await clickFaqSearch(user, '合成问题');
    await user.click(await findFirstCopy());
    const oldId = faqSearchContextId(search);
    if (action === 'shop switch') {
      await user.click(scopeButton());
      await user.selectOptions(getByRole('combobox', { name: '当前店铺' }), 'shop-b');
      await waitFor(() => expect(getByRole('combobox')).toHaveValue('shop-b'));
    } else {
      act(() => sessionChanged(signedOut));
      expectTextAbsent('旧店合成正文');
      act(() => sessionChanged({ ...signedIn, sessionEpoch: 3 }));
    }
    await waitForFaqSearchEnabled();
    await user.click(searchButton());
    expectVisible(await findByText('新上下文合成正文'));
    const newId = faqSearchContextId(search, 1);
    expect(newId).not.toBe(oldId);
    act(() => invalidate({ reason: 'facts-expired', contextId: oldId }));
    await act(async () => oldCopy.resolve({ ok: false, code: 'FACTS_EXPIRED', message: expiryNotice }));
    expectVisible(getByText('新上下文合成正文'));
    act(() => invalidate({ reason: 'invalidated', contextId: newId }));
    expectTextAbsent('新上下文合成正文');
    expectVisible(within(getByTestId('error-state')).getByRole('button', { name: '刷新店铺' }));
  });

});
