// @vitest-environment node
import { expect, it, onTestFinished, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { registerContentIntakeQueryIpc } from '../../src/main/content-intake-query-ipc';
import { ProductHttpError } from '../../src/main/product-http';
import { IPC_CHANNELS as C } from '../../src/shared/ipc-channels';
import type { IntakeUsageSession } from '../../src/main/content-intake-usage';
import { intakeQueryData } from '../fixtures/intake-query-data';
import { isIntakeSearchResult } from '../../src/shared/content-intake-query';
import { intakeQuery } from '../../src/preload/content-intake-query';
const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>());
const clipboardWrite = vi.hoisted(() => vi.fn());
const renderer = vi.hoisted(() => ({ event: null as IpcMainInvokeEvent | null,
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>() }));
const oldContext = '11111111-1111-4111-8111-111111111111';
const newContext = '22222222-2222-4222-8222-222222222222';
vi.mock('electron', () => ({ clipboard: {},
  ipcMain: { handle: (name: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) },
  ipcRenderer: {
    on: (name: string, fn: (event: unknown, ...args: unknown[]) => void) => renderer.listeners.set(name, fn),
    invoke: (name: string, ...args: unknown[]) => {
      const handler = handlers.get(name);
      if (!handler || !renderer.event) throw new Error('missing synthetic IPC handler');
      return handler(renderer.event, ...args);
    },
  },
}));
vi.mock('../../src/main/system-clipboard', () => ({ writeSystemClipboard: clipboardWrite }));

const devUrl = 'http://127.0.0.1:5173/';
const shop = { shopId: 'shop-a' };
const factsExpiredEvent = { reason: 'facts-expired', contextId: oldContext };
const searchRequest = (contextId = oldContext) => ({ queryText: '洁面', contextId });

function setupIpc({ enabled = true, beforeRequest, invalidateSop }: {
  enabled?: boolean;
  beforeRequest?: (path: string) => Promise<void>;
  invalidateSop?: () => void;
} = {}) {
  const wire = intakeQueryData();
  const sent = vi.fn();
  const faults = { factsExpired: false };
  const frame = { parent: null };
  const query = { id: 1, isDestroyed: () => false, getURL: () => devUrl + '?role=query',
    mainFrame: frame, send: sent, once: vi.fn() } as unknown as WebContents;
  const fox = { ...query, id: 2 } as WebContents;
  const untrusted = { ...query, id: 3 } as WebContents;
  const event = (sender = query, senderFrame: unknown = frame) => ({ sender, senderFrame }) as IpcMainInvokeEvent;
  const session: IntakeUsageSession | null = enabled ? {
    view: () => ({ signedIn: true, sessionEpoch: 1 }),
    subscribe: () => () => undefined,
    request: async (_epoch, path, options) => {
      if (faults.factsExpired && path.startsWith('/v1/intake/snapshot?')) throw new ProductHttpError('FORBIDDEN', 'ORG_FACTS_UNAVAILABLE');
      if (beforeRequest) await beforeRequest(path);
      return { value: wire.respond(path, options.body) };
    },
  } : null;
  const registration = registerContentIntakeQueryIpc(session, () => enabled ? [query] : [query, fox],
    wc => enabled || wc.id === query.id ? 'query' : 'fox', () => devUrl, invalidateSop);
  clipboardWrite.mockClear();
  renderer.event = event();
  onTestFinished(() => {
    renderer.event = null;
    registration.dispose();
    expect(handlers.size).toBe(0);
  });
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event(), ...args);
  return { query, fox, untrusted, frame, event, invoke, registration, wire, sent, faults };
}

function observe(channel: string, subscribe: (listener: (...args: unknown[]) => void) => () => void) {
  const listener = vi.fn();
  onTestFinished(subscribe(listener));
  const deliver = (value: unknown) => renderer.listeners.get(channel)!({}, value);
  return { listener, deliver };
}

function firstResultKey(result: unknown) {
  if (!result || typeof result !== 'object' || !('rows' in result) || !Array.isArray(result.rows) || !result.rows[0]) {
    throw new Error('missing rows');
  }
  return result.rows[0].key;
}

it('accepts only an exact empty-scope projection without rows or extra data', () => {
  expect(isIntakeSearchResult({ ok: true, rows: [], emptyScope: true })).toBe(true);
  expect(isIntakeSearchResult({ ok: true, rows: [] })).toBe(true);
  const row = { kind: 'intake', key: 'k', rank: 1, title: 't', answerText: 'a',
    applicabilityNote: '', riskNote: '', releaseId: 'r', validUntil: '2099-01-01T00:00:00Z' };
  expect(isIntakeSearchResult({ ok: true, rows: [row] })).toBe(true);
  for (const malformed of [
    { rows: [row], emptyScope: true }, { rows: [], emptyScope: false }, { rows: [], emptyScope: 'true' },
    { rows: [], emptyScope: true, total: 0 }, { emptyScope: true }, { rows: null, emptyScope: true },
  ]) expect(isIntakeSearchResult({ ok: true, ...malformed })).toBe(false);
});

it('guards all FAQ capabilities with trusted Query main-frame identity, exact payload and profile', async () => {
  const { query, fox, untrusted, frame, event, invoke } = setupIpc({ enabled: false });
  for (const [channel, args] of [
    [C.INTAKE_QUERY_MODE, []], [C.INTAKE_QUERY_ACCESS, []], [C.INTAKE_QUERY_SELECT, [shop]],
    [C.INTAKE_QUERY_CONDITIONS, [{ productIds: [], scenarioIds: [] }]],
    [C.INTAKE_QUERY_SEARCH, [searchRequest()]], [C.INTAKE_QUERY_COPY, [{ key: 'opaque' }]], [C.INTAKE_QUERY_CANCEL, []],
    [C.INTAKE_QUERY_OPEN_SOP_CANDIDATE, [{ key: oldContext }]],
  ] as const) {
    const handle = handlers.get(channel)!;
    for (const ev of [event(fox), event(query, {}), event(query, { parent: frame }), event(untrusted)]) {
      expect(await handle(ev, ...args)).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await invoke(channel, ...args, {})).toMatchObject({ code: 'VALIDATION' });
    expect(await invoke(channel, ...args)).toMatchObject(channel === C.INTAKE_QUERY_MODE ? { enabled: false } : { code: 'UNAVAILABLE' });
  }
  expect(await invoke(C.INTAKE_QUERY_COPY, { key: 'opaque', text: 'forged' })).toMatchObject({ code: 'VALIDATION' });
  expect(await invoke(C.INTAKE_QUERY_SEARCH, { queryText: 'x'.repeat(501), contextId: oldContext })).toMatchObject({ code: 'VALIDATION' });
  expect(await invoke(C.INTAKE_QUERY_SEARCH, searchRequest('invalid'))).toMatchObject({ code: 'VALIDATION' });
});

it('awaits online copy verification and forwards denial and invalidation through the Query IPC', async () => {
  const invalidateSop = vi.fn();
  const { query, untrusted, frame, event, invoke, registration, wire, sent, faults } = setupIpc({ invalidateSop });
  const cancel = handlers.get(C.INTAKE_QUERY_CANCEL)!;
  expect(await cancel(event(query, { parent: frame }), 'overlay-handoff')).toMatchObject({ code: 'FORBIDDEN' });
  expect(await cancel(event(), { reason: 'overlay-handoff' })).toMatchObject({ code: 'VALIDATION' });
  expect(await cancel(event(), 'overlay-handoff', 'extra')).toMatchObject({ code: 'VALIDATION' });
  expect(await intakeQuery.cancel('overlay-handoff')).toEqual({ ok: true, cancelled: true });
  expect(invalidateSop).not.toHaveBeenCalled();
  expect(await intakeQuery.cancel()).toEqual({ ok: true, cancelled: true });
  expect(invalidateSop).toHaveBeenCalledTimes(1);
  await invoke(C.INTAKE_QUERY_SELECT, shop);
  const qualification = await registration.qualifySop(query, new AbortController().signal);
  expect(qualification.selection).toEqual({ shopId: 'shop-a', productIds: [], scenarioIds: [] });
  expect(qualification.isCurrent()).toBe(true);
  expect(() => registration.qualifySop(untrusted, new AbortController().signal)).toThrow('FORBIDDEN');
  const result = await invoke(C.INTAKE_QUERY_SEARCH, searchRequest());
  expect(result).toMatchObject({ ok: true });
  const key = firstResultKey(result);
  expect(await invoke(C.INTAKE_QUERY_COPY, { key })).toEqual({ ok: true, copied: true });
  expect(clipboardWrite).toHaveBeenCalledTimes(1);
  faults.factsExpired = true;
  expect(await invoke(C.INTAKE_QUERY_COPY, { key })).toMatchObject({ ok: false, code: 'FACTS_EXPIRED' });
  expect(sent).toHaveBeenCalledWith(C.INTAKE_QUERY_INVALIDATED, factsExpiredEvent);
  expect(clipboardWrite).toHaveBeenCalledTimes(1);
  faults.factsExpired = false;
  const fresh = await invoke(C.INTAKE_QUERY_SEARCH, searchRequest(newContext));
  const freshKey = firstResultKey(fresh);
  wire.state.revoked = true;
  expect(await invoke(C.INTAKE_QUERY_COPY, { key: freshKey })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(clipboardWrite).toHaveBeenCalledTimes(1);
  expect(sent).toHaveBeenCalledWith(C.INTAKE_QUERY_INVALIDATED, { reason: 'invalidated', contextId: newContext });
});

it('queues a Main invalidation before a replacement search and delivers it through preload while that search waits', async () => {
  let waitForReplacement = false, replacementStarted = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { sent, faults } = setupIpc({
    beforeRequest: async path => {
      if (waitForReplacement && path === '/v1/intake/entitlements') {
        replacementStarted = true;
        await gate;
      }
    },
  });
  const { listener, deliver } = observe(C.INTAKE_QUERY_INVALIDATED, intakeQuery.onInvalidated);
  onTestFinished(release);
  expect(await intakeQuery.selectShop(shop)).toMatchObject({ ok: true });
  const old = await intakeQuery.search(searchRequest());
  if (!old.ok || !old.rows[0]) throw new Error('missing old result');
  faults.factsExpired = true;
  expect(await intakeQuery.copy({ key: old.rows[0].key })).toMatchObject({ code: 'FACTS_EXPIRED' });
  expect(sent.mock.calls).toEqual([[C.INTAKE_QUERY_INVALIDATED, factsExpiredEvent]]);
  expect(listener).not.toHaveBeenCalled();
  faults.factsExpired = false; waitForReplacement = true;
  const pending = intakeQuery.search(searchRequest(newContext));
  await vi.waitUntil(() => replacementStarted);
  deliver('facts-expired');
  deliver({ ...factsExpiredEvent, contextId: 'bad' });
  deliver({ ...factsExpiredEvent, extra: true });
  expect(listener).not.toHaveBeenCalled();
  deliver(sent.mock.calls[0]![1]);
  expect(listener).toHaveBeenCalledExactlyOnceWith(factsExpiredEvent);
  release();
  const fresh = await pending;
  if (!fresh.ok || !fresh.rows[0]) throw new Error('missing replacement result');
  expect(await intakeQuery.copy({ key: fresh.rows[0].key })).toEqual({ ok: true, copied: true });
  expect(clipboardWrite).toHaveBeenCalledTimes(1);
});

it('rejects private fields on candidate IPC projection and click intent', async () => {
  const { listener, deliver } = observe(C.INTAKE_QUERY_SOP_CANDIDATES, intakeQuery.onSopCandidates!);
  const candidate = { key: newContext, label: '合成候选' };
  const projection = { contextId: oldContext, candidates: [candidate] };
  deliver({ ...projection, candidates: [{ ...candidate, candidate_ref: 'private' }] });
  deliver({ ...projection, candidates: [candidate, candidate] });
  deliver({ ...projection, entitlementId: 'private' });
  expect(listener).not.toHaveBeenCalled();
  deliver(projection);
  expect(listener).toHaveBeenCalledExactlyOnceWith(projection);
  const invalid = { key: newContext, candidate_ref: 'private' };
  expect(await intakeQuery.openSopCandidate!(invalid)).toMatchObject({ code: 'VALIDATION' });
});
