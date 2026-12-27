// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '@customer-agent/contracts';
import { ContentIntakeUsage, type IntakeUsageSession } from '../../src/main/content-intake-usage';
import { ProductHttpError } from '../../src/main/product-http';
import type { ProductSession } from '../../src/main/product-session';
import { SOP_RESOURCE_CONTRACT } from '../../src/shared/sop-unified';

type C = components['schemas'];
const selection = {shopId:'shop-a',productIds:[],scenarioIds:[]};
const scope:C['IntakeSourceScope'] = {tenantId:'tenant',appId:'app',brandId:'brand',shopId:'shop-a',domain:'product',sourceId:'source'};
const entry:C['IntakePublishedEntry'] = {businessEntryId:'entry',scriptVersion:1,operation:'upsert',title:'合成标题',answerText:'原文第一行\n第二行',
  questions:[],productRefs:[],scenarioRefs:[],effectiveFrom:'2020-01-01T00:00:00Z',effectiveTo:null,applicabilityNote:'适用说明',
  familySourceId:null,familyBusinessEntryId:null,brandNonOverridable:false,category:'分类',riskNote:'单独风险说明'};
// ProductSession can supply this Main capability directly, without an identity wrapper.
const compatible = (session:ProductSession):IntakeUsageSession => session;
void compatible;
const usages: ContentIntakeUsage[] = [];

function setup(clock?: { now: () => number; monotonic: () => number }) {
  let view={signedIn:true,sessionEpoch:1};const callbacks=new Set<()=>void>();
  let ent:C['IntakeEntitlement'];let serial=0;
  let validity = 1000;
  const entitlements = new Map<string,C['IntakeEntitlement']>();
  const pages=vi.fn(async (pageEnt: C['IntakeEntitlement'] = ent, _url?: string):Promise<unknown>=>({releaseId:pageEnt.releaseId,entitlementId:pageEnt.entitlementId,contextGeneration:pageEnt.contextGeneration,
    faq:[{sourceId:'source',entry:structuredClone(entry)}],sopNodes:[],sopEdges:[],media:[],vocabulary:[],nextCursor:null}));
  const request=vi.fn(async(_epoch:number,url:string,options:{body?:unknown;signal:AbortSignal})=>{
    if(url==='/v1/intake/entitlements') {
      const req=options.body as C['IntakeEntitlementRequest'];
      ent={entitlementId:`ent-${++serial}`,releaseId:`release-${serial}`,shopId:req.shopId,contextGeneration:req.contextGeneration,
        revocationGeneration:0,validUntil:new Date(Date.now()+validity).toISOString(),scopes:[{...scope,shopId:req.shopId}]};
      entitlements.set(ent.entitlementId, ent);
      return {value:structuredClone(ent)};
    }
    return {value:await pages(entitlements.get(new URL(url, 'http://synthetic.invalid').searchParams.get('entitlementId')!)!,url)};
  });
  const session:IntakeUsageSession={view:()=>view,subscribe:fn=>{callbacks.add(fn);return()=>{callbacks.delete(fn);};},request};
  const clipboard=vi.fn();const usage=new ContentIntakeUsage(session,clipboard,clock?.now,clock?.monotonic);
  usages.push(usage);
  usage.select(selection);
  const replace=()=>{view={...view,sessionEpoch:view.sessionEpoch+1};callbacks.forEach(fn=>fn());};
  const setValidity = (ms: number) => { validity = ms; };
  const mapNextPage = (transform: (page: unknown) => unknown) => {
    const original = pages.getMockImplementation()!;
    pages.mockImplementationOnce(async (...args) => transform(await original(...args)));
  };
  const pauseNextPage = () => {
    const original = pages.getMockImplementation()!;
    let release: (() => void) | undefined;
    pages.mockImplementationOnce(async () => {
      const page = await original();
      return new Promise(resolve => { release = () => resolve(page); });
    });
    return { ready: () => release !== undefined, resume: () => release!() };
  };
  async function loadFaq() {
    const catalog = await usage.refresh();
    return { catalog, key: catalog.read()!.faq[0]!.key };
  }
  const expectNoCopy = () => expect(clipboard).not.toHaveBeenCalled();
  return {loadFaq,expectNoCopy,usage,request,pages,clipboard,replace,setValidity,mapNextPage,pauseNextPage};
}
afterEach(() => {
  try {
    for (const usage of usages.splice(0).reverse()) usage.dispose();
  } finally {
    vi.useRealTimers();
  }
});

function expectError(request: Promise<unknown>, code: string) {
  return expect(request).rejects.toMatchObject({ code });
}

function timedSetup() {
  vi.useFakeTimers();
  return setup();
}

function watchCatalog(usage: ContentIntakeUsage) {
  const events: string[] = [];
  usage.subscribe(event => events.push(event));
  return events;
}

function stoppedMonotonicClock(now: number) {
  return {
    now: () => now,
    monotonic: () => 0,
    advance(ms: number) { now += ms; },
  };
}

const expiredLease = { code: 'FORBIDDEN', reason: 'LEASE_EXPIRED' };

describe('Main sealed intake usage consumer',()=>{
  it('joins pages, hides tokens and copies only original text',async()=>{
    const s=timedSetup();
    const catalog=await s.usage.refresh();const projected=catalog.read()!;const key=projected.faq[0]!.key;
    expect(projected).toMatchObject({releaseId:'release-1',contextGeneration:1,faq:[{entry:{answerText:entry.answerText}}]});
    expect(JSON.stringify(projected)).not.toContain('entitlementId');
    expect(projected.scopes).toEqual([scope]);
    projected.scopes[0]!.domain='campaign';expect(catalog.read()!.scopes[0]!.domain).toBe('product');
    projected.faq[0]!.entry.answerText='伪造正文';
    expect(await catalog.copy(key)).toEqual({copied:true});expect(s.clipboard).toHaveBeenLastCalledWith(entry.answerText);
    await expectError(catalog.copy('unknown'), 'VALIDATION');
    expect(s.request.mock.calls[0]![2].body).toEqual({...selection,contextGeneration:1,releaseId:null});
    for (const i of [1, 2]) expect(s.request.mock.calls[i]![1]).toBe('/v1/intake/snapshot?entitlementId=ent-1&limit=100');
  });
  it('revokes immediately on selection or session change despite late pages',async()=>{
    const s=timedSetup();
    const {catalog:old,key}=await s.loadFaq();
    let resolve!:(value:unknown)=>void;
    s.pages.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
    const pending=s.usage.refresh();await vi.waitUntil(()=>!!resolve);
    s.usage.select({...selection,shopId:'shop-b'});
    expect(old.read()).toBeNull();await expectError(old.copy(key), 'STALE');
    const fresh=await s.usage.refresh();
    resolve({});await expectError(pending, 'STALE');
    expect(fresh.read()).not.toBeNull();expect(s.usage.current()).toBe(fresh);
    s.replace();expect(fresh.read()).toBeNull();expect(s.usage.current()).toBeNull();
  });
  it.each([
    {code:'FORBIDDEN'},
    {code:'FORBIDDEN',reason:'PERMISSION_CHANGED'},
    {code:'FORBIDDEN',reason:'APPROVAL_REVOKED'},
    {code:'UNAUTHORIZED',reason:'LEASE_EXPIRED'},
  ])('preserves old handles until refusal %j',async failure=>{
    const s=timedSetup();const events = watchCatalog(s.usage);
    const old=await s.usage.refresh(), fresh=await s.usage.refresh();
    expect(old.read()?.releaseId).toBe('release-1');expect(fresh.read()?.releaseId).toBe('release-2');
    expect(events).toEqual(['updated','updated']);
    s.pages.mockRejectedValueOnce(failure);
    await expectError(s.usage.refresh(), failure.code);
    expect(old.read()).toBeNull();expect(fresh.read()).toBeNull();expect(events.at(-1)).toBe('invalidated');
  });
  it('keeps offline expiry even across clock rollback',async()=>{
    const s=timedSetup();
    const {catalog:old,key}=await s.loadFaq();
    s.pages.mockRejectedValueOnce({code:'UNAVAILABLE'});
    await expectError(s.usage.refresh(), 'UNAVAILABLE');
    expect(old.read()).not.toBeNull();
    s.pages.mockRejectedValueOnce({code:'UNAVAILABLE'});
    await expectError(old.copy(key), 'UNAVAILABLE');s.expectNoCopy();
    await vi.advanceTimersByTimeAsync(1001);expect(old.read()).toBeNull();
    vi.setSystemTime(new Date('2020-01-01'));await expectError(old.copy(key), 'EXPIRED');
  });
  it('honors server expiry despite five minutes of clock skew',async()=>{
    vi.useFakeTimers();let elapsed=0;const s=setup({now:()=>Date.now()-300_000,monotonic:()=>elapsed});
    const events = watchCatalog(s.usage);
    const {catalog,key}=await s.loadFaq();
    elapsed=70_000;
    expect(catalog.read()).not.toBeNull();
    s.pages.mockRejectedValueOnce(expiredLease);
    await expectError(catalog.copy(key), 'EXPIRED');
    s.expectNoCopy();expect(catalog.read()).toBeNull();
    expect(events.at(-1)).toBe('expired');
  });
  it.each(['server refusal','inactive response'])('rechecks inactive terms on later pages: %s',async failure=>{
    const s=setup();const events = watchCatalog(s.usage);
    const original=s.pages.getMockImplementation()!;let inactive=false;
    const target={...entry,businessEntryId:'entry-later',answerText:'第二页合成正文',productRefs:[{id:'product-later',displayVersion:1}]};
    const term:C['IntakeVocabulary']={id:'product-later',kind:'product',displayVersion:1,displayName:'合成商品',meaningDigest:'a'.repeat(64),active:true,
      scope:{...scope,sourceId:null}};
    const first={...entry,questions:[{id:'question-first',version:1,text:'合成问题',active:true}],
      scenarioRefs:[{id:'scenario-first',displayVersion:1}]};
    const firstTerm={...term,id:'scenario-first',kind:'scenario'};
    s.usage.select({...selection,productIds:['product-later'],scenarioIds:['scenario-first']});
    s.pages.mockImplementation(async(...args)=>{
      const page=await original(...args) as C['IntakeSnapshot'];
      const cursor=new URL(args[1]!, 'http://synthetic.invalid').searchParams.get('cursor');
      if(cursor===null)return {...page,faq:[{sourceId:'source',entry:structuredClone(first)}],vocabulary:[firstTerm],nextCursor:'opaque-later-page'};
      expect(cursor).toBe('opaque-later-page');
      if(inactive && failure==='server refusal')throw {code:'FORBIDDEN',reason:'SOURCE_MISMATCH'};
      return {...page,faq:[{sourceId:'source',entry:structuredClone(target)}],vocabulary:[{...term,active:!inactive}],nextCursor:null};
    });
    const catalog=await s.usage.refresh(),rows=catalog.read()!.faq;
    expect(rows).toHaveLength(2);expect(JSON.stringify(rows)).not.toContain('opaque-later-page');
    rows[0]!.entry.questions.pop()!.active = false;
    rows[0]!.entry.scenarioRefs.pop()!.displayVersion++;
    rows[1]!.entry.productRefs.pop()!.displayVersion++;
    expect(catalog.read()!.faq.map(row => row.entry)).toEqual([first, target]);
    expect(await catalog.copy(rows[1]!.key)).toEqual({copied:true});
    expect(s.request.mock.calls.at(-1)![1]).toBe('/v1/intake/snapshot?entitlementId=ent-1&limit=100&cursor=opaque-later-page');
    inactive=true;
    expect(await catalog.copy(rows[0]!.key)).toEqual({copied:true});
    await expectError(catalog.copy(rows[1]!.key), 'FORBIDDEN');
    expect(s.request.mock.calls.at(-1)![1]).toContain('cursor=opaque-later-page');
    expect(s.clipboard).toHaveBeenCalledTimes(2);expect(events.at(-1)).toBe('invalidated');
  });
  it('expires at deadline even before the timer fires',async()=>{
    const clock = stoppedMonotonicClock(Date.now()), s = setup(clock);
    const events = watchCatalog(s.usage);
    const {catalog,key}=await s.loadFaq();
    clock.advance(2_000);
    await expectError(catalog.copy(key), 'EXPIRED');
    expect(events.at(-1)).toBe('expired');s.expectNoCopy();
  });
  it.each(['response','failure'])('expires on clock jump during verification: %s',async outcome=>{
    const clock = stoppedMonotonicClock(Date.now()), s = setup(clock);
    const events = watchCatalog(s.usage);
    const {catalog,key}=await s.loadFaq();
    s.mapNextPage(page => {
      clock.advance(2_000);
      if(outcome==='failure')throw new ProductHttpError('UNAVAILABLE');
      return page;
    });
    await expectError(catalog.copy(key), 'EXPIRED');
    expect(events.at(-1)).toBe('expired');expect(catalog.read()).toBeNull();
    s.expectNoCopy();
  });
  it('reports expired organization facts on copy',async()=>{
    const s=setup();const events = watchCatalog(s.usage);
    const {catalog,key}=await s.loadFaq();
    s.pages.mockRejectedValueOnce(new ProductHttpError('FORBIDDEN','ORG_FACTS_UNAVAILABLE'));
    await expectError(catalog.copy(key), 'FACTS_EXPIRED');
    expect(events.at(-1)).toBe('facts-expired');expect(catalog.read()).toBeNull();
    s.expectNoCopy();
  });
  it('rechecks verification time before writing the clipboard',async()=>{
    let elapsed=0, checks=0;const s=setup({now:()=>Date.now(),monotonic:()=>elapsed});
    s.setValidity(20_000);
    const {catalog,key}=await s.loadFaq();
    await expectError(catalog.copy(key,{stillShown:()=>{if(++checks===2)elapsed=5_001;return true;}}), 'UNAVAILABLE');
    s.expectNoCopy();
  });
  it.each([6_000,-1_000])('rejects a %i ms jump with a stopped clock',async change=>{
    const clock = stoppedMonotonicClock(Date.now() - 300_000), s = setup(clock);
    const {catalog,key}=await s.loadFaq();
    s.mapNextPage(page => {
      clock.advance(change);
      return page;
    });
    await expectError(catalog.copy(key), 'UNAVAILABLE');
    expect(catalog.read()).not.toBeNull();s.expectNoCopy();
  });
  it('accepts timely verification despite clock skew',async()=>{
    const clock = stoppedMonotonicClock(Date.now() - 300_000), s = setup(clock);
    const {catalog,key}=await s.loadFaq();
    s.mapNextPage(page => {
      clock.advance(100);
      return page;
    });
    expect(await catalog.copy(key)).toEqual({copied:true});expect(s.clipboard).toHaveBeenCalledWith(entry.answerText);
  });
  it.each(['wrong-release','wrong-generation','wrong-entitlement','malformed','missing-target','changed-version','changed-answer','changed-reference'] as const)(
    'revokes on mismatched copy response: %s',async fault=>{
      const s=setup();const events = watchCatalog(s.usage);
      const {catalog,key}=await s.loadFaq();
      s.mapNextPage(response => {
        const page = response as C['IntakeSnapshot'];
        if(fault==='wrong-release')page.releaseId='other';
        if(fault==='wrong-generation')page.contextGeneration++;
        if(fault==='wrong-entitlement')page.entitlementId='other';
        if(fault==='missing-target')page.faq=[];
        if(fault==='changed-version')page.faq[0]!.entry.scriptVersion++;
        if(fault==='changed-answer')page.faq[0]!.entry.answerText='篡改正文';
        if(fault==='changed-reference')page.faq[0]!.entry.productRefs=[{id:'other',displayVersion:1}];
        return fault==='malformed'?{...page,unexpected:true}:page;
      });
      await expectError(catalog.copy(key), 'FORBIDDEN');
      s.expectNoCopy();expect(catalog.read()).toBeNull();
      expect(events.at(-1)).toBe('invalidated');
    });
  it('expires old catalog while fresh pages keep loading',async()=>{
    const s=timedSetup();const events = watchCatalog(s.usage);
    const old=await s.usage.refresh();await vi.advanceTimersByTimeAsync(900);
    const paused = s.pauseNextPage();
    const pending=s.usage.refresh();await vi.waitUntil(paused.ready);
    await vi.advanceTimersByTimeAsync(200);expect(old.read()).toBeNull();expect(s.usage.current()).toBeNull();
    paused.resume();const fresh=await pending;expect(fresh.read()).not.toBeNull();
    expect(events).toEqual(['updated','expired','updated']);
  });
  it('keeps short and long deadlines independent',async()=>{
    const s=timedSetup();
    const {catalog:old,key}=await s.loadFaq();
    s.setValidity(100);
    const short=await s.usage.refresh();await vi.advanceTimersByTimeAsync(150);
    expect(short.read()).toBeNull();expect(s.usage.current()).toBeNull();expect(await old.copy(key)).toEqual({copied:true});
  });
  it('isolates expiry during paging from shown handles',async()=>{
    const s=timedSetup();
    const {catalog:old,key}=await s.loadFaq();
    s.setValidity(100);
    const paused = s.pauseNextPage();
    const pending=s.usage.refresh();await vi.waitUntil(paused.ready);await vi.advanceTimersByTimeAsync(150);
    paused.resume();await expectError(pending, 'EXPIRED');
    expect(s.usage.current()).toBe(old);expect(await old.copy(key)).toEqual({copied:true});
  });
  it('isolates server-reported expiry from valid handles',async()=>{
    const s=timedSetup();const events = watchCatalog(s.usage);
    const {catalog:old,key}=await s.loadFaq();
    s.pages.mockRejectedValueOnce(expiredLease);
    await expectError(s.usage.refresh(), 'EXPIRED');
    expect(s.usage.current()).toBe(old);expect(await old.copy(key)).toEqual({copied:true});
    expect(events).toEqual(['updated']);
    await vi.advanceTimersByTimeAsync(1001);expect(old.read()).toBeNull();
  });
  it.each(['wrong-release','wrong-generation','duplicate','cursor-loop','wrong-source','malformed'] as const)('rejects partial snapshots: %s',async fault=>{
    const s=timedSetup();
    const original=s.pages.getMockImplementation()!;
    s.pages.mockImplementation(async()=>{
      const page=await original() as C['IntakeSnapshot'];
      if(fault==='wrong-release')page.releaseId='other';
      if(fault==='wrong-generation')page.contextGeneration++;
      if(fault==='duplicate')page.faq.push(page.faq[0]!);
      if(fault==='cursor-loop')page.nextCursor='repeat';
      if(fault==='wrong-source')page.faq[0]!.sourceId='other';
      if(fault==='malformed')return {...page,sessionToken:'not-allowed'};
      return page;
    });
    await expectError(s.usage.refresh(), 'FORBIDDEN');
    expect(s.usage.current()).toBeNull();
    s.expectNoCopy();
  });
  it('accepts empty catalogs and rejects identity or generation injection',async()=>{
    const s=timedSetup();const original=s.pages.getMockImplementation()!;
    s.pages.mockImplementation(async()=>({...await original() as C['IntakeSnapshot'],faq:[]}));
    expect(()=>s.usage.select({...selection,sessionEpoch:2})).toThrow('VALIDATION');
    expect(()=>s.usage.select({...selection,contextGeneration:99})).toThrow('VALIDATION');
    expect((await s.usage.refresh()).read()!.faq).toEqual([]);
  });
});


describe('ordinary SOP qualification remains Main-owned', () => {
  it('sorts full selection without paging or replacing FAQ state', async () => {
    const s = setup();
    s.usage.select({ shopId: 'shop-a', productIds: ['product-b', 'product-a'], scenarioIds: ['scenario-b', 'scenario-a'] });
    const controller = new AbortController();
    const qualification = await s.usage.qualify(controller.signal, 'sop');
    expect(qualification.selection).toEqual({ shopId: 'shop-a', productIds: ['product-a', 'product-b'], scenarioIds: ['scenario-a', 'scenario-b'] });
    expect(qualification.entitlement.contextGeneration).toBe(2);
    expect(s.request.mock.calls[0]![2]).toMatchObject({ body: { ...qualification.selection, contextGeneration: 2, releaseId: null },
      headers: { 'x-intake-contract-set': SOP_RESOURCE_CONTRACT } });
    expect(s.pages).not.toHaveBeenCalled();
    expect(qualification.isCurrent()).toBe(true);
    s.usage.select({ shopId: 'shop-a', productIds: [], scenarioIds: [] });
    expect(qualification.isCurrent()).toBe(false);
  });
  it('expires on timeout, cancellation, session change or disposal', async () => {
    const s = timedSetup();
    const controller = new AbortController();
    const first = await s.usage.qualify(controller.signal, 'sop');
    await vi.advanceTimersByTimeAsync(1001);
    expect(first.isCurrent()).toBe(false);
    const second = await s.usage.qualify(controller.signal, 'sop');
    controller.abort();
    expect(second.isCurrent()).toBe(false);
    const third = await s.usage.qualify(new AbortController().signal, 'sop');
    s.replace(); expect(third.isCurrent()).toBe(false);
    await expectError(s.usage.qualify(new AbortController().signal, 'sop'), 'STALE');
  });
});
