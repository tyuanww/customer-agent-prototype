// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import * as retrieval from '@customer-agent/retrieval-core';
import { parseContractSchema } from '@customer-agent/contracts';
import { ContentIntakeQuery } from '../../src/main/content-intake-query';
import type { IntakeUsageSession } from '../../src/main/content-intake-usage';
import { intakeQueryData } from '../fixtures/intake-query-data';
import type { components as SopComponents } from '@customer-agent/contracts/sop-resource-disable';
import { SOP_RESOURCE_CONTRACT } from '../../src/shared/sop-unified';
function setup() {
  const wire = intakeQueryData(), callbacks = new Set<() => void>();
  const view = { signedIn: true, sessionEpoch: 1 };
  const session: IntakeUsageSession = { view: () => ({ ...view }), subscribe: fn => { callbacks.add(fn); return () => { callbacks.delete(fn); }; },
    request: vi.fn(async (_epoch, path, options) => ({ value: wire.respond(path, options.body) })) };
  const copy = vi.fn(), query = new ContentIntakeQuery(session, copy);
  return { ...wire, session, view, callbacks, copy, query };
}
afterEach(() => vi.useRealTimers());
it('refuses a displayed copy when the server revoked permission without a refresh', async () => {
  const f = setup(), events: string[] = [];
  f.query.subscribe(event => events.push(event.reason));
  try {
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面');
    f.state.revoked = true;
    await expect(Promise.resolve().then(() => f.query.copy(rows[0].key))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.copy).not.toHaveBeenCalled();
    expect(events.at(-1)).toBe('invalidated');
  } finally { f.query.dispose(); }
});
it('uses authorized shops, deterministic Top 3 and only Main-owned original text; no-hit is empty', async () => {
  const f = setup();
  try {
    expect(await f.query.access()).toMatchObject({ shops: ['shop-a', 'shop-b'], shopId: null });
    await expect(f.query.search('洁面')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.query.access('not-authorized')).rejects.toMatchObject({ code: 'NO_GRANT' });
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面');
    expect(rows.map(r => r.title)).toEqual(['洁面用法 0', '洁面用法 1', '洁面用法 2']);
    expect(rows.map(r => r.rank)).toEqual([1, 2, 3]);
    rows[0].answerText = 'tampered';
    expect(await f.query.copy(rows[0].key)).toEqual({ copied: true });
    expect(f.copy).toHaveBeenCalledWith(`shop-a ${f.entries[0].answerText}`);
    await expect(f.query.copy('unknown')).rejects.toMatchObject({ code: 'STALE' });
    expect(await f.query.search('zzzz')).toEqual([]);
    await expect(f.query.copy(rows[0].key)).rejects.toMatchObject({ code: 'STALE' });
  } finally { f.query.dispose(); }
});
it('reuses FAQ ranking work but gets a fresh qualification, original text and copy keys for each search', async () => {
  const f = setup(), build = vi.spyOn(retrieval, 'buildBm25Index');
  try {
    await f.query.access('shop-a');
    const cold = await f.query.search('洁面');
    f.state.ttl += 60_000;
    f.entries[0].riskNote = '本次资格的合成风险说明';
    const warm = await f.query.search('洁面');
    for (const rows of [cold, warm]) {
      expect(rows.map(row => row.title)).toEqual(['洁面用法 0', '洁面用法 1', '洁面用法 2']);
      expect(rows.map(row => row.rank)).toEqual([1, 2, 3]);
      expect(rows.map(row => row.answerText)).toEqual(f.entries.slice(0, 3).map(entry => `shop-a ${entry.answerText}`));
    }
    expect(warm[0].riskNote).toBe('本次资格的合成风险说明');
    expect(Date.parse(warm[0].validUntil)).toBeGreaterThan(Date.parse(cold[0].validUntil));
    expect(warm.map(row => row.key)).not.toEqual(cold.map(row => row.key));
    await expect(f.query.copy(cold[0].key)).rejects.toMatchObject({ code: 'STALE' });
    expect(await f.query.copy(warm[0].key)).toEqual({ copied: true });
    expect(f.copy).toHaveBeenCalledExactlyOnceWith(`shop-a ${f.entries[0].answerText}`);
    expect(await f.query.search('zzzz')).toEqual([]);
    expect(build).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(f.session.request).mock.calls.map(([, path]) => path);
    expect(requests.filter(path => path === '/v1/intake/entitlements')).toHaveLength(3);
    const snapshots = requests.filter(path => path.startsWith('/v1/intake/snapshot?'));
    expect(snapshots).toHaveLength(4);
    expect(new Set(snapshots)).toHaveProperty('size', 3);
  } finally { build.mockRestore(); f.query.dispose(); }
});
it('ranks the current ordered rows and active text even when the release ID stays the same', async () => {
  const f = setup();
  const first = f.entries[0];
  first.questions[0].text = '蓝桉';
  try {
    await f.query.access('shop-a');
    const firstResult = await f.query.search('蓝桉');
    expect(firstResult.map(row => row.title)).toEqual(['洁面用法 0']);
    f.entries.reverse();
    const reordered = await f.query.search('蓝桉');
    expect(reordered.map(row => row.title)).toEqual(['洁面用法 0']);
    expect(await f.query.copy(reordered[0].key)).toEqual({ copied: true });
    expect(f.copy).toHaveBeenCalledExactlyOnceWith(`shop-a ${first.answerText}`);

    first.questions[0].active = false;
    expect(await f.query.search('蓝桉')).toEqual([]);
    f.entries[0].answerText = '合成木槿说明\n保留换行';
    const edited = await f.query.search('木槿');
    expect(edited).toMatchObject([{ title: '洁面用法 3', releaseId: f.state.release, answerText: 'shop-a 合成木槿说明\n保留换行' }]);
    f.entries.shift();
    expect(await f.query.search('木槿')).toEqual([]);
    await expect(f.query.copy(edited[0].key)).rejects.toMatchObject({ code: 'STALE' });
  } finally { f.query.dispose(); }
});
it('requires a matching scope and fetched release to reuse a FAQ index even when the search rows match', async () => {
  const f = setup(), build = vi.spyOn(retrieval, 'buildBm25Index'), request = f.session.request;
  try {
    await f.query.access('shop-a');
    await f.query.search('洁面');
    f.session.request = async (...args) => {
      const response = await request(...args);
      if (!args[1].endsWith('/entitlements')) return response;
      const entitlement = parseContractSchema('IntakeEntitlement', response.value);
      return { value: { ...entitlement, scopes: [...entitlement.scopes, { ...entitlement.scopes[0], sourceId: 'source-secondary' }] } };
    };
    expect((await f.query.search('洁面'))[0].releaseId).toBe('release-synthetic-1');
    expect(build).toHaveBeenCalledTimes(2);
    f.state.release = 'release-synthetic-2';
    expect((await f.query.search('洁面'))[0].releaseId).toBe('release-synthetic-2');
    expect(build).toHaveBeenCalledTimes(3);
  } finally { build.mockRestore(); f.query.dispose(); }
});
it('uses each consecutive published corpus and resolves a rollback from the latest qualified snapshot', async () => {
  const f = setup(), first = f.entries[0], original = first.answerText;
  try {
    await f.query.access('shop-a');
    const initial = await f.query.search('洁面');
    for (const [releaseId, answerText] of [
      ['release-synthetic-2', '合成修订一'],
      ['release-synthetic-3', '合成修订二'],
      ['release-synthetic-4-rollback', original],
    ]) {
      f.state.release = releaseId;
      first.answerText = answerText;
      const rows = await f.query.search('洁面');
      expect(rows[0]).toMatchObject({ releaseId, answerText: `shop-a ${answerText}` });
      expect(await f.query.copy(rows[0].key)).toEqual({ copied: true });
      expect(f.copy).toHaveBeenLastCalledWith(`shop-a ${answerText}`);
    }
    await expect(f.query.copy(initial[0].key)).rejects.toMatchObject({ code: 'STALE' });
  } finally { f.query.dispose(); }
});
it('does not publish a late ranked result over the replacement search', async () => {
  const f = setup(), originalRank = retrieval.rankBm25;
  const rank = vi.spyOn(retrieval, 'rankBm25'), build = vi.spyOn(retrieval, 'buildBm25Index');
  try {
    await f.query.access('shop-a');
    const replacement = new Promise<Awaited<ReturnType<typeof f.query.search>>>(resolve => {
      rank.mockImplementationOnce((...args) => {
        const hits = originalRank(...args);
        queueMicrotask(() => {
          f.state.release = 'release-synthetic-2';
          f.entries[0].answerText = '较新合成原文';
          resolve(f.query.search('洁面'));
        });
        return hits;
      });
    });
    await expect(f.query.search('洁面')).rejects.toMatchObject({ code: 'STALE' });
    const current = await replacement;
    expect(current[0]).toMatchObject({ releaseId: 'release-synthetic-2', answerText: 'shop-a 较新合成原文' });
    expect(await f.query.copy(current[0].key)).toEqual({ copied: true });
    expect((await f.query.search('洁面'))[0].answerText).toBe('shop-a 较新合成原文');
    expect(build).toHaveBeenCalledTimes(2);
  } finally { rank.mockRestore(); build.mockRestore(); f.query.dispose(); }
});
it('drops the previous index and copy keys after a failed rebuild and recovers on a new search', async () => {
  const f = setup(), build = vi.spyOn(retrieval, 'buildBm25Index');
  try {
    await f.query.access('shop-a');
    const previous = await f.query.search('洁面');
    f.state.release = 'release-synthetic-2';
    build.mockImplementationOnce(() => { throw new Error('synthetic index build failed'); });
    await expect(f.query.search('洁面')).rejects.toThrow('synthetic index build failed');
    await expect(f.query.copy(previous[0].key)).rejects.toMatchObject({ code: 'STALE' });
    expect(f.copy).not.toHaveBeenCalled();
    f.state.release = 'release-synthetic-1';
    const recovered = await f.query.search('洁面');
    expect(build).toHaveBeenCalledTimes(3);
    expect(await f.query.copy(recovered[0].key)).toEqual({ copied: true });
    expect(f.copy).toHaveBeenCalledExactlyOnceWith(`shop-a ${f.entries[0].answerText}`);
  } finally { build.mockRestore(); f.query.dispose(); }
});
it.each(['cancel', 'switch', 'conditions', 'logout', 'destroy'])('isolates late snapshot after %s', async action => {
  const f = setup();
  try {
    await f.query.access('shop-a');
    const original = f.session.request;
    let release!: () => void;
    const blocked = new Promise<void>(r => { release = r; });
    let paging = false;
    f.session.request = async (...args) => {
      const result = await original(...args);
      if (args[1].includes('/snapshot')) { paging = true; await blocked; }
      return result;
    };
    const pending = f.query.search('洁面');
    const rejected = expect(pending).rejects.toMatchObject({ code: 'STALE' });
    await vi.waitUntil(() => paging);
    if (action === 'cancel') f.query.cancel();
    if (action === 'conditions') f.query.selectConditions({ productIds: [], scenarioIds: [] });
    if (action === 'switch') await f.query.access('shop-b');
    if (action === 'logout') { f.view.signedIn = false; f.view.sessionEpoch++; f.callbacks.forEach(fn => fn()); }
    if (action === 'destroy') f.query.dispose();
    release(); await rejected;
    expect(f.copy).not.toHaveBeenCalled();
  } finally { f.query.dispose(); }
});
it.each(['cancel', 'switch', 'conditions', 'logout', 'destroy', 'search'])('never copies a late verification after %s', async action => {
  const f = setup();
  let release!: () => void;
  try {
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面'), original = f.session.request;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let checking = false;
    f.session.request = async (...args) => {
      const result = await original(...args);
      if (!checking && args[1].includes('/snapshot')) { checking = true; await blocked; }
      return result;
    };
    const pending = f.query.copy(rows[0].key);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'STALE' });
    await vi.waitUntil(() => checking);
    if (action === 'cancel') f.query.cancel();
    if (action === 'conditions') f.query.selectConditions({ productIds: [], scenarioIds: [] });
    if (action === 'switch') await f.query.access('shop-b');
    if (action === 'logout') { f.view.signedIn = false; f.view.sessionEpoch++; f.callbacks.forEach(fn => fn()); }
    if (action === 'destroy') f.query.dispose();
    if (action === 'search') await f.query.search('洁面');
    await rejected;
    release(); await Promise.resolve();
    expect(f.copy).not.toHaveBeenCalled();
  } finally { release?.(); f.query.dispose(); }
});
it('times out a verification that ignores abort and never copies its late response', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const f = setup(); let release!: () => void;
  try {
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面'), original = f.session.request;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.session.request = async (...args) => { const result = await original(...args); await blocked; return result; };
    const rejected = expect(f.query.copy(rows[0].key)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(5_001); await rejected;
    release(); await Promise.resolve();
    expect(f.copy).not.toHaveBeenCalled();
  } finally { release?.(); f.query.dispose(); }
});
it('does not let a late denial invalidate the result of a newer search', async () => {
  const f = setup(), events: string[] = []; let release!: () => void;
  f.query.subscribe(event => events.push(event.reason));
  try {
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面'), original = f.session.request;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let checking = false;
    f.session.request = async (...args) => {
      if (!checking && args[1].includes('/snapshot')) {
        checking = true; await blocked; throw { code: 'FORBIDDEN', reason: 'PERMISSION_CHANGED' };
      }
      return original(...args);
    };
    const rejected = expect(f.query.copy(rows[0].key)).rejects.toMatchObject({ code: 'STALE' });
    await vi.waitUntil(() => checking);
    const newer = await f.query.search('洁面'); await rejected;
    const count = events.length;
    release(); await Promise.resolve(); await Promise.resolve();
    expect(events).toHaveLength(count);
    expect(await f.query.copy(newer[0].key)).toEqual({ copied: true });
    expect(f.copy).toHaveBeenCalledTimes(1);
  } finally { release?.(); f.query.dispose(); }
});
it('does not attribute an old catalog expiry to a replacement search in progress', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const f = setup(), events: string[] = [];
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.query.subscribe(event => events.push(event.reason));
  try {
    f.state.ttl = 1_000; await f.query.access('shop-a');
    await f.query.search('洁面');
    f.state.ttl = 60_000;
    const original = f.session.request;
    f.session.request = async (...args) => {
      const result = await original(...args);
      if (args[1].includes('/snapshot')) { entered(); await gate; }
      return result;
    };
    const pending = f.query.search('洁面');
    await started; await vi.advanceTimersByTimeAsync(1_001);
    expect(events).toEqual([]);
    release(); const fresh = await pending;
    expect(await f.query.copy(fresh[0].key)).toEqual({ copied: true });
  } finally { release(); f.query.dispose(); }
});
it('supersedes an in-flight copy with a newer copy', async () => {
  const f = setup(); let release!: () => void;
  try {
    await f.query.access('shop-a');
    const rows = await f.query.search('洁面'), original = f.session.request;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let checking = false;
    f.session.request = async (...args) => {
      const result = await original(...args);
      if (!checking && args[1].includes('/snapshot')) {
        checking = true; await blocked;
      }
      return result;
    };
    const rejected = expect(f.query.copy(rows[0].key)).rejects.toMatchObject({ code: 'STALE' });
    await vi.waitUntil(() => checking);
    expect(await f.query.copy(rows[1].key)).toEqual({ copied: true }); await rejected;
    release(); await Promise.resolve();
    expect(f.copy).toHaveBeenCalledTimes(1);
    expect(f.copy).toHaveBeenCalledWith(`shop-a ${f.entries[1].answerText}`);
  } finally { release?.(); f.query.dispose(); }
});
it('withdraws expired rows, rejects revoked permissions, and recovers without treating a release as revocation', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); const f = setup(), events: string[] = [];
  f.query.subscribe(event => events.push(event.reason));
  try {
    f.state.ttl = 1000; await f.query.access('shop-a');
    const rows = await f.query.search('洁面');
    f.state.release = 'release-synthetic-2';
    expect(await f.query.copy(rows[0].key)).toEqual({ copied: true });
    await vi.advanceTimersByTimeAsync(1001);
    expect(events.at(-1)).toBe('expired'); await expect(f.query.copy(rows[0].key)).rejects.toMatchObject({ code: 'STALE' });
    f.state.revoked = true;
    await expect(f.query.search('洁面')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.state.revoked = false;
    expect((await f.query.search('洁面'))[0].releaseId).toBe('release-synthetic-2');
    f.copy.mockImplementation(() => { throw new Error('OS clipboard failed'); });
    const fresh = await f.query.search('洁面');
    await expect(f.query.copy(fresh[0].key)).rejects.toMatchObject({ code: 'CLIPBOARD_FAILED' });
  } finally { f.query.dispose(); }
});
it('returns zero shops and rechecks discovery after losing a scope', async () => {
  const f = setup();
  try {
    f.state.empty = true;
    await expect(f.query.access()).rejects.toMatchObject({ code: 'NO_GRANT' });
  }
  finally { f.query.dispose(); }
});

it('typing cancellation does not abort discovery, but replacement selection does', async () => {
  const f = setup();
  try {
    const original = f.session.request;
    let release!: () => void;
    const waiting = new Promise<void>(r => { release = r; });
    let delayed = false;
    f.session.request = async (...args) => { if (!delayed) { delayed = true; await waiting; } return original(...args); };
    const menu = f.query.access(); await vi.waitUntil(() => delayed);
    f.query.cancel(); release();
    expect(await menu).toMatchObject({ shops: ['shop-a', 'shop-b'], shopId: null });
    await f.query.access('shop-a');
    expect((await f.query.search('洁面'))[0].answerText).toContain('shop-a');
  } finally { f.query.dispose(); }
});
it('rechecks qualification after ranking and refuses an excessive index instead of truncating', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const f = setup(), original = retrieval.rankBm25;
  const rank = vi.spyOn(retrieval, 'rankBm25').mockImplementation((...args) => {
    const result = original(...args); vi.setSystemTime(Date.now() + 2000); return result;
  });
  try {
    f.state.ttl = 1000; await f.query.access('shop-a');
    await expect(f.query.search('洁面')).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(f.copy).not.toHaveBeenCalled(); rank.mockRestore();
    const entry = f.entries[0];
    f.entries.splice(0, f.entries.length, ...Array.from({ length: 100 }, (_, i) => ({ ...entry, businessEntryId: `large-${i}`, answerText: '合'.repeat(10000), questions: [] })));
    await expect(f.query.search('洁面')).rejects.toMatchObject({ code: 'LIMIT' });
  } finally { rank.mockRestore(); f.query.dispose(); }
});

it('uses registered menu IDs in fresh qualifications, clears old copy keys and resets conditions on shop changes', async () => {
  const f = setup();
  for (const kind of ['product','scenario'] as const) f.vocabulary.push({ id: kind, kind, displayVersion: 1,
    displayName: `合成${kind}`, meaningDigest: 'a'.repeat(64), active: true,
    scope: { tenantId:'tenant',appId:'app',brandId:'brand',shopId:null,domain:'product',sourceId:null } });
  f.entries[0].productRefs = [{ id:'product',displayVersion:1 }];
  f.entries[0].scenarioRefs = [{ id:'scenario',displayVersion:1 }];
  try {
    expect((await f.query.access('shop-a')).products).toEqual([{id:'product',label:'合成product'}]);
    const generic = await f.query.search('洁面'); expect(generic.map(r=>r.title)).not.toContain('洁面用法 0');
    const selected = f.query.selectConditions({productIds:['product'],scenarioIds:['scenario']});
    expect(selected.productIds).toEqual(['product']); await expect(f.query.copy(generic[0].key)).rejects.toMatchObject({ code: 'STALE' });
    expect((await f.query.search('洁面'))[0].title).toBe('洁面用法 0');
    expect(() => f.query.selectConditions({productIds:['scenario'],scenarioIds:[]})).toThrow('FORBIDDEN');
    expect(() => f.query.selectConditions({productIds:['unknown'],scenarioIds:[]})).toThrow('FORBIDDEN');
    expect((await f.query.access('shop-b')).productIds).toEqual([]);
    expect((await f.query.search('洁面')).map(r=>r.title)).not.toContain('洁面用法 0');
  } finally { f.query.dispose(); }
});
it('rejects foreign/duplicate menu pages and an expired menu before issuing qualification', async () => {
  const f = setup();
  try {
    f.vocabulary.push({ id:'foreign',kind:'product',displayVersion:1,displayName:'合成',meaningDigest:'a'.repeat(64),active:true,
      scope:{tenantId:'tenant',appId:'app',brandId:'other-brand',shopId:null,domain:'product',sourceId:null} });
    await expect(f.query.access('shop-a')).rejects.toMatchObject({code:'FORBIDDEN'});
    f.vocabulary[0].scope.brandId='brand'; f.vocabulary.push(structuredClone(f.vocabulary[0]));
    await expect(f.query.access('shop-a')).rejects.toMatchObject({code:'FORBIDDEN'});
    f.vocabulary.length=0; await f.query.access('shop-a');
    vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(Date.now()+600_001);
    expect(()=>f.query.selectConditions({productIds:[],scenarioIds:[]})).toThrow('EXPIRED');
    await expect(f.query.search('洁面')).rejects.toMatchObject({code:'EXPIRED'});
  } finally { f.query.dispose(); }
});

it('invalidates an ordinary SOP qualification as soon as Query starts changing context', async () => {
  const f = setup();
  try {
    await f.query.access('shop-a');
    const qualification = await f.query.qualifySop(new AbortController().signal);
    expect(qualification.isCurrent()).toBe(true);
    const changing = f.query.access('shop-b');
    const currentWhileChanging = qualification.isCurrent();
    await changing;
    expect(currentWhileChanging).toBe(false);
    const replacement = await f.query.qualifySop(new AbortController().signal);
    expect(replacement.selection.shopId).toBe('shop-b');
  } finally { f.query.dispose(); }
});

it.each(['mixed', 'sop-only'])('keeps the SOP v12 selection separate from FAQ qualification for a %s shop', async profile => {
  const wire = intakeQueryData();
  wire.state.empty = profile === 'sop-only';
  wire.vocabulary.push({ id: 'faq-product', kind: 'product', displayVersion: 1,
    displayName: '合成 FAQ 商品', meaningDigest: 'a'.repeat(64), active: true,
    scope: { tenantId: 'tenant', appId: 'app', brandId: 'brand', shopId: null, domain: 'product', sourceId: null } });
  wire.entries[0].productRefs = [{ id: 'faq-product', displayVersion: 1 }];
  const validUntil = new Date(Date.now() + 60_000).toISOString();
  const scope = {
    tenantId: 'tenant', appId: 'app', brandId: 'brand', shopId: 'shop-a', domain: 'sop', sourceId: 'source-sop',
  } satisfies SopComponents['schemas']['IntakeSource']['scope'];
  const source: SopComponents['schemas']['IntakeSource'] = {
    scope, version: 1, templateVersion: 'sop-manual-authoring-v1.1', ruleVersion: 'sop-task-graph-v2',
    mappingVersion: 'sop-manual-to-task-graph-v2', structureDigest: 'a'.repeat(64),
    contentIntakeMode: 'v2-preview', modeVersion: 1,
  };
  const session: IntakeUsageSession = {
    view: () => ({ signedIn: true, sessionEpoch: 1 }),
    subscribe: () => () => {},
    request: vi.fn(async (_epoch, path, options) => {
      if (!options.headers) return { value: wire.respond(path, options.body) };
      expect(options.headers).toEqual({ 'x-intake-contract-set': SOP_RESOURCE_CONTRACT });
      if (path.includes('/authorization?')) return { value: {
        factsVersion: 1, revocationGeneration: 0, policyVersion: 1, validUntil, nextCursor: null,
        capabilities: [{ scope, actions: ['query'], mayAllocate: [], mayDelegate: [], validUntil }],
      } };
      if (path.includes('/sources?')) return { value: { items: [source], nextCursor: null } };
      if (path.includes('/shop-directory?')) return { value: {
        items: [{ shopId: 'shop-a', displayName: '合成店铺', displayVersion: 1 }], validUntil, nextCursor: null,
      } };
      if (path.includes('/vocabulary?')) return { value: {
        items: ['product', 'scenario'].map(kind => ({
          id: `sop-${kind}`, kind, displayVersion: 1, displayName: `合成 SOP ${kind}`, meaningDigest: 'a'.repeat(64),
          active: true, scope: { ...scope, shopId: null, sourceId: null },
        })), nextCursor: null,
      } };
      if (path.endsWith('/entitlements') && options.body && typeof options.body === 'object'
        && 'contextGeneration' in options.body) {
        const expected = { shopId: 'shop-a', productIds: ['sop-product'], scenarioIds: ['sop-scenario'] };
        expect(options.body).toMatchObject(expected);
        return { value: { entitlementId: 'ent-sop', releaseId: 'rel_sop', validUntil, shopId: 'shop-a',
          contextGeneration: options.body.contextGeneration, revocationGeneration: 0, scopes: [scope] } };
      }
      throw new Error(`Unexpected discovery route ${path}`);
    }),
  };
  const copy = vi.fn();
  const query = new ContentIntakeQuery(session, copy, true);
  try {
    const mixed = profile === 'mixed';
    expect(await query.access('shop-a')).toMatchObject({
      shopId: 'shop-a',
      products: mixed ? [{ id: 'faq-product', label: '合成 FAQ 商品' }] : [], scenarios: [],
      workflow: { faqAvailable: mixed, filters: {
        products: [{ id: 'sop-product', label: '合成 SOP product' }],
        scenarios: [{ id: 'sop-scenario', label: '合成 SOP scenario' }],
      } },
    });
    expect(() => query.selectConditions({ productIds: ['sop-product'], scenarioIds: [] })).toThrow('FORBIDDEN');
    expect(() => query.selectConditions({ purpose: 'sop', productIds: ['faq-product'], scenarioIds: [] })).toThrow('FORBIDDEN');
    if (mixed) query.selectConditions({ productIds: ['faq-product'], scenarioIds: [] });
    const selection = { productIds: ['sop-product'], scenarioIds: ['sop-scenario'] };
    expect(query.selectConditions({ purpose: 'sop', ...selection })).toMatchObject({
      productIds: mixed ? ['faq-product'] : [], scenarioIds: [],
      workflow: { filters: selection },
    });
    expect((await query.qualifySop(new AbortController().signal)).selection).toEqual({ shopId: 'shop-a', ...selection });
    if (mixed) {
      const [row] = await query.search('洁面');
      expect(row?.title).toBe('洁面用法 0');
      expect(await query.copy(row!.key)).toEqual({ copied: true });
      expect(copy).toHaveBeenCalledExactlyOnceWith(`shop-a ${wire.entries[0].answerText}`);
    } else {
      await expect(query.search('洁面')).rejects.toMatchObject({ code: 'NO_GRANT' });
      expect(session.request).not.toHaveBeenCalledWith(1, '/v1/intake/entitlements', expect.not.objectContaining({ headers: expect.anything() }));
      expect(copy).not.toHaveBeenCalled();
    }
  } finally { query.dispose(); }
});
