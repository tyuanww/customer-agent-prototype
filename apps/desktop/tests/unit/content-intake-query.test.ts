// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import * as retrieval from '@customer-agent/retrieval-core';
import { parseContractSchema } from '@customer-agent/contracts';
import { ContentIntakeQuery } from '../../src/main/content-intake-query';
import type { IntakeUsageSession } from '../../src/main/content-intake-usage';
import { intakeQueryData } from '../fixtures/intake-query-data';
import type { components as SopComponents } from '@customer-agent/contracts/sop-resource-disable';
import { SOP_RESOURCE_CONTRACT } from '../../src/shared/sop-unified';
const release2 = 'release-synthetic-2';
const defaultTitles = ['洁面用法 0', '洁面用法 1', '洁面用法 2'];
const sealedRefund = { title: '退款说明', applicabilityNote: '仅适用于未拆封商品' };
const openedRefundQuestion = '商品已拆封，想退款';
const noConditions = { productIds: [], scenarioIds: [] };
const productCondition = { ...noConditions, productIds: ['product'] };
const scenarioCondition = { ...noConditions, scenarioIds: ['scenario'] };
const bothConditions = { ...productCondition, scenarioIds: scenarioCondition.scenarioIds };
const cleanup: (() => void)[] = [];
afterEach(() => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) dispose();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
function pauseRequest() {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  cleanup.push(release);
  return { blocked, release };
}
function pauseNextRequest(session: IntakeUsageSession, route = '/snapshot', phase: 'request' | 'response' | 'deny' = 'response') {
  const { blocked, release } = pauseRequest();
  const { blocked: started, release: enter } = pauseRequest();
  const request = session.request;
  let paused = false;
  session.request = async (...args) => {
    const response = phase === 'response' ? await request(...args) : undefined;
    if (!paused && args[1].includes(route)) {
      paused = true;
      enter();
      await blocked;
      if (phase === 'deny') throw { code: 'FORBIDDEN', reason: 'PERMISSION_CHANGED' };
    }
    return response ?? request(...args);
  };
  return { started, release };
}
type FaqEntry = ReturnType<typeof intakeQueryData>['entries'][number];
type FaqOverride = Partial<FaqEntry> & { question?: string };

function faq(title: string, answerText?: string): FaqOverride {
  return answerText === undefined ? { title, questions: [] } : { title, answerText, questions: [] };
}
function registeredFaq(title: string, question: string, answerText?: string): FaqOverride {
  return answerText === undefined ? { title, question } : { title, question, answerText };
}
function overrideFaq(entry: FaqEntry, { question, ...fields }: FaqOverride) {
  Object.assign(entry, fields);
  if (question !== undefined) entry.questions[0].text = question;
}

function setup(faq?: readonly FaqOverride[], sopEnabled = false) {
  const wire = intakeQueryData(), callbacks = new Set<() => void>();
  if (faq) {
    wire.entries.splice(faq.length);
    faq.forEach((fields, index) => overrideFaq(wire.entries[index], fields));
  }
  const view = { signedIn: true, sessionEpoch: 1 };
  const session: IntakeUsageSession = { view: () => ({ ...view }), subscribe: fn => { callbacks.add(fn); return () => { callbacks.delete(fn); }; },
    request: vi.fn(async (_epoch, path, options) => ({ value: wire.respond(path, options.body) })) };
  const copy = vi.fn(), query = new ContentIntakeQuery(session, copy, sopEnabled);
  cleanup.push(() => query.dispose());
  const events: string[] = [];
  query.subscribe(event => events.push(event.reason));
  const search = async (text = '洁面') => (await query.search(text)).rows;
  const titles = async (text?: string) => getTitles(await search(text));
  const expectTitles = async (text: string, expected: readonly string[]) => expect(await titles(text), text).toEqual(expected);
  const expectOriginal = ({ answerText }: FaqEntry) => expect(copy).toHaveBeenCalledExactlyOnceWith(`shop-a ${answerText}`);
  const expectCopied = async ({ key }: { key: string }) => expect(await query.copy(key)).toEqual({ copied: true });
  const expectOriginalCopy = async (row: { key: string }, entry: FaqEntry) => {
    await expectCopied(row);
    expectOriginal(entry);
  };
  return {
    ...wire, session, view, callbacks, copy, query, events, search, titles, expectTitles, expectOriginal, expectCopied,
    selectShop: (shopId = 'shop-a') => query.access(shopId),
    async expectOnly(text: string | readonly string[], title: string) {
      for (const question of typeof text === 'string' ? [text] : text) await expectTitles(question, [title]);
    },
    async expectFirst(title: string, ...questions: string[]) {
      for (const question of questions) expect((await titles(question))[0], question).toBe(title);
    },
    async expectEmpty(...questions: string[]) {
      for (const question of questions) expect(await search(question), question).toEqual([]);
    },
    expectStale: (key: string) => expectError(query.copy(key), 'STALE'),
    expectSearchError: (code: string) => expectError(search(), code),
    expectConditionError: (selection: Parameters<typeof query.selectConditions>[0], error = 'FORBIDDEN') =>
      expect(() => query.selectConditions(selection)).toThrow(error),
    expectNoCopy: () => expect(copy).not.toHaveBeenCalled(),
    expectOriginalCopy,
    async expectOnlyOriginalCopy(text: string, title: string, entry: FaqEntry) {
      const rows = await search(text);
      expect(getTitles(rows)).toEqual([title]);
      await expectOriginalCopy(rows[0], entry);
    },
  };
}
async function setupShop(faq?: readonly FaqOverride[]) {
  const fixture = setup(faq);
  await fixture.selectShop();
  return fixture;
}
function getTitles(rows: readonly { title: string }[]) {
  return rows.map(row => row.title);
}
function expectRankedTitles(rows: readonly { title: string; rank: number }[], titles: readonly string[], question?: string) {
  expect(getTitles(rows), question).toEqual(titles);
  expect(rows.map(row => row.rank)).toEqual(titles.map((_, index) => index + 1));
}
function expectError(request: Promise<unknown>, code: string) {
  return expect(request).rejects.toMatchObject({ code });
}
function faqVocabulary(id: string, kind: 'product' | 'scenario', displayName: string, brandId = 'brand') {
  return {
    id, kind, displayVersion: 1, displayName, meaningDigest: 'a'.repeat(64), active: true,
    scope: { tenantId: 'tenant', appId: 'app', brandId, shopId: null, domain: 'product' as const, sourceId: null },
  };
}
function spyOnBuild(afterRank?: () => void) {
  const prepare = retrieval.prepareBm25;
  const build = vi.spyOn(retrieval, 'prepareBm25');
  if (afterRank) build.mockImplementationOnce((...args) => {
    const { rank } = prepare(...args);
    return {
      rank(...args) {
        const hits = rank(...args);
        afterRank();
        return hits;
      },
    };
  });
  return build;
}
it('rejects copies after server revocation', async () => {
  const f = setup();
  await f.selectShop();
  const rows = await f.search();
  f.state.revoked = true;
  await expectError(f.query.copy(rows[0].key), 'FORBIDDEN');
  f.expectNoCopy();
  expect(f.events.at(-1)).toBe('invalidated');
});
it('authorizes shops, ranks the Top 3 and copies the original text', async () => {
  const f = setup();
  expect(await f.query.access()).toMatchObject({ shops: ['shop-a', 'shop-b'], shopId: null });
  await f.expectSearchError('FORBIDDEN');
  await expectError(f.query.access('not-authorized'), 'NO_GRANT');
  await f.selectShop();
  const rows = await f.search();
  expectRankedTitles(rows, defaultTitles);
  rows[0].answerText = 'tampered';
  await f.expectCopied(rows[0]);
  expect(f.copy).toHaveBeenCalledWith(`shop-a ${f.entries[0].answerText}`);
  await f.expectStale('unknown');
  await f.expectEmpty('zzzz');
  await f.expectStale(rows[0].key);
});
it.each([
  ['未拆封商品退款', ['未拆封商品退款']],
  ['查看物流进度', ['查看物流进度']],
  ['已拆封，用后不适已就医，要求退款', []],
  ['火箭轨道', []],
  ['已拆封商品退款', []],
  ['我想退款，商品已经拆封了', []],
  ['商品已拆封还能退款吗', []],
])('FAQ applicability: %s', async (question, applicable) => {
  const f = await setupShop([
    registeredFaq('未拆封商品退款', '未拆封商品如何退款', '请核对订单。\n本条仅适用于未拆封商品。'),
    registeredFaq('查看物流进度', '包裹运输到哪了', '凭运单号查看包裹位置。'),
  ]);
  await f.expectTitles(question, applicable);
});
it.each([
  ['我想退款，商品已经拆封了', '包裹到哪了'],
  ['已拆封，还能退款吗', '包裹送达吗'],
  ['已拆封，退款怎么办呢', '包裹在哪呢'],
  ['什么时候退款', '什么时候补货'],
  ['有没有退款记录', '有没有包裹'],
  ['退款是多少', '包裹重量是多少'],
  ['退款多少', '运费多少'],
  ['换成退款', '换成礼盒'],
])('FAQ applicability: shared wording (%s)', async (question, unrelatedQuestion) => {
  const f = await setupShop([
    registeredFaq('商品退款', '退款', '请核对订单。'),
    registeredFaq('物流', unrelatedQuestion, '查运单。'),
  ]);
  await f.expectOnly(question, '商品退款');
});
it('FAQ applicability: requires more than 货 and finds 退货', async () => {
  const f = setup([
    registeredFaq('未拆封商品退货', '未拆封如何退货', '请核对订单。\n本条仅适用于未拆封商品。'),
    registeredFaq('预计发货时间', '何时发货', '查看预计寄出日期。'),
    {},
  ]);
  const [returns] = f.entries.splice(2);
  await f.selectShop();
  const question = '商品已拆封，想退货';
  await f.expectTitles(question, []);

  overrideFaq(returns, registeredFaq('退货', '退货', '请登记。\n核对编号后交售后。'));
  f.entries.push(returns);
  await f.expectOnlyOriginalCopy(question, '退货', returns);
});
it('checks question or answer topics', async () => {
  const f = await setupShop([
    { title: '怎么更换收货地址', answerText: '请提供更改后的地址。已经发货的包裹需要联系物流更换。', questions: [
      { id: 'synthetic-address-en', version: 1, text: 'How do I change the delivery address in my order?', active: true },
      { id: 'synthetic-address-zh', version: 1, text: '我想更换收货地址', active: true },
    ] },
    faq('拆封退货', '请核实拆封状态后登记。\n回访时带上编号。'),
    faq('洁面配方 QX-1200', '先关灯。泡沫用水冲净。'),
    faq('登记流程 QX-120', '收到退款诉求后请登记不适和就医信息。\n请保留原始凭证。'),
  ]);
  const [address, returns, , clinic] = f.entries;
  await f.expectEmpty(
    '会议室投影仪的灯泡怎么更换？', '饮水机的滤芯怎么更换？',
    'How do I change a bulb in my projector?', '我想更换密码', '灯泡', '怎么更换？', 'QX-12',
  );
  await f.expectOnly(['收货地址怎么更换？', '我想更换收货地址', 'Change my delivery address'], address.title);
  await f.expectOnly(['商品已拆封，想退货', '我不确定商品是否拆封，想退货'], returns.title);
  const clinicQuestion = '我想要退款，医院也去了，我的脸出问题了';
  await f.expectOnly([clinicQuestion, 'ＱＸ－１２０'], clinic.title);
  const [result] = await f.search(clinicQuestion);
  await f.expectOriginalCopy(result, clinic);
});
it('matches whole numbers and models', async () => {
  const f = await setupShop(['色号 120', '色号 1200', '型号 QX-1.20', '型号 QX-1.200']
    .map(title => faq(title, '请核对订单。')));
  const [shade, , model] = f.entries;
  await f.expectOnly('120', shade.title);
  await f.expectOnly('qx-1.20', model.title);
  await f.expectEmpty('20');
});
it.each([
  '如果商品已拆封，还能退款吗？',
  '假如退款，商品已拆封还能退款吗？',
  '拆封了还能退款吗',
  '商品已拆封？是否还能退款？',
  '我想退款，但商品已拆封了吗？',
  '已拆封无法确认，如何退款？',
  '商品已拆封，但还不确定，先问如何退款。',
  '商品已拆封，可能还没打开，想退款',
  '商品已拆封，但只是猜测，想退款',
  '只有外包装已拆封，想退款。',
  '这件商品已拆封，另一件未拆封，都想退款。',
])('FAQ applicability: ambiguous packaging ($0)', async question => {
  const f = await setupShop([sealedRefund]);
  expect(await f.search(question)).toMatchObject([{ title: sealedRefund.title }]);
});
it.each([
  '客服应先确认是不是未拆封商品。',
  '仅适用于未拆封商品的上门取件费由店铺承担。',
  '比如：本条仅适用于未拆封商品。',
  '示例说明如下。\n本条仅适用于未拆封商品。',
  '请核对「适用条件说明。 本条仅适用于未拆封商品。」',
  '本条并非仅适用于未拆封商品。',
  '本条仅适用于未拆封商品？请先给客服确认。',
  '本条仅适用于未拆封商品。已拆封商品也可以登记。',
])('FAQ applicability: no clear restriction ($0)', async answerText => {
  const { title } = sealedRefund;
  const f = await setupShop([{ title, answerText }]);
  expect(await f.search(openedRefundQuestion)).toMatchObject([{ title }]);
});
it('FAQ applicability: filters before Top 3 and copies originals', async () => {
  const f = setup(), build = spyOnBuild();
  const query = '商品已拆封，洁面';
  f.entries[0].questions[0].text = query;
  await f.selectShop();
  const before = await f.search(query);
  expect(getTitles(before)).toEqual(defaultTitles);

  f.entries[0].applicabilityNote = '仅适用于未拆封商品';
  const after = await f.search(query);
  expectRankedTitles(after, ['洁面用法 1', '洁面用法 2', '洁面用法 3']);
  expect(build).toHaveBeenCalledTimes(1);
  await f.expectStale(before[0].key);
  await f.expectOriginalCopy(after[0], f.entries[1]);
});
it.each([
  ['退款', '这件商品已拆封申请退款怎么处理？'],
  ['换货', '这件商品已拆封还能换货吗？'],
])('FAQ applicability: packaging before %s', async (action, question) => {
  const title = `${action}说明`;
  const f = await setupShop([{ ...sealedRefund, title }]);
  await f.expectEmpty(question);
  expect(await f.search(`这件商品还没拆封，可以${action}吗？`)).toMatchObject([{ title }]);
  expect(await f.search(`拆封了还能${action}吗？`)).toMatchObject([{ title }]);
});
it('FAQ applicability: rejects opened-only advice for sealed goods', async () => {
  const f = await setupShop([{ ...sealedRefund, applicabilityNote: '只适用于已拆封的商品' }]);
  await f.expectEmpty('我的商品还没拆封，怎么退款？');
});
it.each([
  ['办理前请确认商品未拆封。', []],
  ['如果已拆封也可退款。', ['退款说明']],
  ['两种情况都可以申请。', ['退款说明']],
  ['特殊情况下可以例外。', ['退款说明']],
])('FAQ applicability: checks notes (%s)', async (answerText, applicable) => {
  const f = await setupShop([{ ...sealedRefund, answerText }]);
  await f.expectTitles(openedRefundQuestion, applicable);
});
it('matches FAQ model and attribute', async () => {
  const f = await setupShop([
    faq('H31 风机功率', '凭购买凭证一年内免费维修。自行断电，恒温约四小时。'),
    faq('H31L 风机防水等级', '额定１２０Ｗ，防水 IPX7，配件宽 ８ｍｍ。'),
    faq('收货型号不符'),
    faq('灯具防水 IPX4 / IPX8'),
  ]);
  const [base, variant, wrong] = f.entries;
  await f.expectOnly([
    '配件已另买了。我想问 H31L 功率？',
    '不问保修。H31L 多少瓦？',
    '不问滤网，H31L 功率？',
    '不是 H31，我问的是 H31L。每次启动功率都一样吗？',
    '这款不是 H31L 吗？功率多少？',
    '订单号 H31，H31L 功率？',
    '问的是 H31L，不是 H31，功率多少？',
    '旧的是 H31，但现在想给另一台 H31L 配套，功率多少？',
    'H31L 的配件想单买。选几毫米？',
    '不是 H31，风机功率多少？',
  ], variant.title);
  await f.expectEmpty('H31L 能单买吗？', '不是 H31，也不是 H31L。防水等级？');
  for (const q of ['H31L 是不是 H31，功率分别多少？', '对比 H31 和 H31L，功率分别多少？']) {
    expect(await f.titles(q)).toEqual(expect.arrayContaining([base.title, variant.title]));
  }
  await f.expectFirst(wrong.title,
    '滤网型号发错了怎么登记？', '订单号 H31L，收到的型号不对？', '两笔订单号 GX‑32 和 GX-32A，收货型号不符怎么办？');
  await f.expectFirst(base.title, 'H31 保修多久？', 'H31 自动关机吗？', 'H31 保温多久？');
  await f.expectFirst(variant.title, '风机防水等级支持 IPX7 吗？');
  expect((await f.search('Ｈ３１Ｌ 多少瓦？'))[0]?.answerText).toBe(`shop-a ${variant.answerText}`);
});
it('requires joint comparison evidence', async () => {
  const f = await setupShop(['AX31', 'AX39'].map(model => ({ title: model + ' 最大称重' })));
  const compare = 'AX31 和 AX39 的最大称重哪个更大？';
  await f.expectEmpty(
    compare,
    '我这台不是 AX31，是 AX39，能和 AX31 共用底座吗？',
    'AX36 才是我这台，AX31 是样机，我这台最大称重？',
    'AX31 和 AX39 分别什么时候上市？',
  );
  const [entry] = f.entries;
  entry.title = 'AX31 滤网清洗';
  await f.expectEmpty('AX31 和 AX39 的滤网分别何时上市？');
  overrideFaq(entry, { title: 'AX31 和 AX39 底座型号登记' });
  await f.expectEmpty('这单买的是 AX31。底座有什么赠品？', compare);
  overrideFaq(entry, { title: '称重比较', question: compare, answerText: 'AX39 最大称重更大。' });
  await f.expectOnly(compare, entry.title);
});
it('separates model suffixes and watts', async () => {
  const f = await setupShop([{ title: 'AX31W 风扇' }, { title: 'AX39 风扇', answerText: '2.5 W' }]);
  await f.expectEmpty('AX31W 多少瓦？');
  await f.expectOnly('AX39 多少瓦？', 'AX39 风扇');
});
it('ranks the requested service first', async () => {
  const f = await setupShop([
    { title: '门牌号写错' },
    registeredFaq('门牌号更新', '发货前能修改收货地址吗？'),
    { title: '收货发现漏液' },
    { title: '退回运费谁付' },
  ]);
  const [location, address, , postage] = f.entries;
  await f.expectFirst(address.title, '尚未出库，门牌号写错怎么办？');
  await f.expectFirst(postage.title, '收货发现漏液，退回运费谁付？');

  postage.title = '下单多久发货';
  await f.expectFirst(postage.title, '上次收货漏液。请问这次下单多久发货？');

  location.title = '电热杯清洗说明';
  address.title = '电热杯密封圈更换';
  expect(await f.titles('已经换过密封圈了电热杯怎么清洗？')).toContain(location.title);
});
it('reuses ranking and refreshes qualification, text and copy keys', async () => {
  const build = spyOnBuild(), f = await setupShop();
  const cold = await f.search();
  f.state.ttl += 60_000;
  f.entries[0].riskNote = '本次资格的合成风险说明';
  const warm = await f.search();
  for (const rows of [cold, warm]) {
    expectRankedTitles(rows, defaultTitles);
    expect(rows.map(row => row.answerText)).toEqual(f.entries.slice(0, 3).map(entry => `shop-a ${entry.answerText}`));
  }
  expect(warm[0].riskNote).toBe('本次资格的合成风险说明');
  expect(Date.parse(warm[0].validUntil)).toBeGreaterThan(Date.parse(cold[0].validUntil));
  expect(warm.map(row => row.key)).not.toEqual(cold.map(row => row.key));
  await f.expectStale(cold[0].key);
  await f.expectOriginalCopy(warm[0], f.entries[0]);
  await f.expectEmpty('zzzz');
  expect(build).toHaveBeenCalledTimes(1);
  const requests = vi.mocked(f.session.request).mock.calls.map(([, path]) => path);
  expect(requests.filter(path => path === '/v1/intake/entitlements')).toHaveLength(3);
  const snapshots = requests.filter(path => path.startsWith('/v1/intake/snapshot?'));
  expect(snapshots).toHaveLength(4);
  expect(new Set(snapshots)).toHaveProperty('size', 3);
});
it('ranks current text in one release', async () => {
  const question = '蓝桉';
  const f = setup(), [first] = f.entries;
  first.questions[0].text = question;
  await f.selectShop();
  await f.expectOnly(question, '洁面用法 0');
  f.entries.reverse();
  await f.expectOnlyOriginalCopy(question, '洁面用法 0', first);

  first.questions[0].active = false;
  await f.expectEmpty(question);
  f.entries[0].answerText = '合成木槿说明\n保留换行';
  const edited = await f.search('木槿');
  expect(edited).toMatchObject([{ title: '洁面用法 3', releaseId: f.state.release, answerText: 'shop-a 合成木槿说明\n保留换行' }]);
  f.entries.shift();
  await f.expectEmpty('木槿');
  await f.expectStale(edited[0].key);
});
it('invalidates on scope or release change', async () => {
  const f = setup(), build = spyOnBuild(), request = f.session.request;
  await f.selectShop();
  await f.search();
  f.session.request = async (...args) => {
    const response = await request(...args);
    if (!args[1].endsWith('/entitlements')) return response;
    const entitlement = parseContractSchema('IntakeEntitlement', response.value);
    return { value: { ...entitlement, scopes: [...entitlement.scopes, { ...entitlement.scopes[0], sourceId: 'source-secondary' }] } };
  };
  expect((await f.search())[0].releaseId).toBe('release-synthetic-1');
  expect(build).toHaveBeenCalledTimes(2);
  f.state.release = release2;
  expect((await f.search())[0].releaseId).toBe(release2);
  expect(build).toHaveBeenCalledTimes(3);
});
it('ranks across release rollback', async () => {
  const f = await setupShop();
  const [first] = f.entries;
  const original = first.answerText;
  const initial = await f.search();
  for (const [releaseId, answerText] of [
    [release2, '合成修订一'],
    ['release-synthetic-3', '合成修订二'],
    ['release-synthetic-4-rollback', original],
  ]) {
    f.state.release = releaseId;
    first.answerText = answerText;
    const rows = await f.search();
    expect(rows[0]).toMatchObject({ releaseId, answerText: `shop-a ${answerText}` });
    await f.expectCopied(rows[0]);
    expect(f.copy).toHaveBeenLastCalledWith(`shop-a ${answerText}`);
  }
  await f.expectStale(initial[0].key);
});
it('drops superseded results', async () => {
  const f = setup();
  let replacement: ReturnType<typeof f.search>;
  const build = spyOnBuild(() => queueMicrotask(() => {
    f.state.release = release2;
    f.entries[0].answerText = '较新合成原文';
    replacement = f.search();
  }));
  await f.selectShop();
  await f.expectSearchError('STALE');
  const current = await replacement!;
  expect(current[0]).toMatchObject({ releaseId: release2, answerText: 'shop-a 较新合成原文' });
  await f.expectCopied(current[0]);
  expect((await f.search())[0].answerText).toBe('shop-a 较新合成原文');
  expect(build).toHaveBeenCalledTimes(2);
});
it('revokes keys on index failure and recovers', async () => {
  const build = spyOnBuild(), f = await setupShop();
  const previous = await f.search();
  f.state.release = release2;
  build.mockImplementationOnce(() => { throw new Error('synthetic index build failed'); });
  await expect(f.search()).rejects.toThrow('synthetic index build failed');
  await f.expectStale(previous[0].key);
  f.expectNoCopy();
  f.state.release = 'release-synthetic-1';
  const recovered = await f.search();
  expect(build).toHaveBeenCalledTimes(3);
  await f.expectOriginalCopy(recovered[0], f.entries[0]);
});
async function changeContext(f: ReturnType<typeof setup>, action: string) {
  if (action === 'cancel') f.query.cancel();
  if (action === 'conditions') f.query.selectConditions(noConditions);
  if (action === 'switch') await f.selectShop('shop-b');
  if (action === 'logout') { f.view.signedIn = false; f.view.sessionEpoch++; f.callbacks.forEach(fn => fn()); }
  if (action === 'destroy') f.query.dispose();
  if (action === 'search') await f.search();
}
it.each(['cancel', 'switch', 'conditions', 'logout', 'destroy'])('isolates late snapshot after %s', async action => {
  const f = await setupShop();
  const { started, release } = pauseNextRequest(f.session);
  const rejected = f.expectSearchError('STALE');
  await started;
  await changeContext(f, action);
  release(); await rejected;
  f.expectNoCopy();
});
it.each(['cancel', 'switch', 'conditions', 'logout', 'destroy', 'search'])('blocks late copy after %s', async action => {
  const f = await setupShop();
  const rows = await f.search();
  const { started, release } = pauseNextRequest(f.session);
  const rejected = f.expectStale(rows[0].key);
  await started;
  await changeContext(f, action);
  await rejected;
  release(); await Promise.resolve();
  f.expectNoCopy();
});
const mockClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

it('rejects late verification despite ignored abort', async () => {
  mockClock();
  const f = await setupShop();
  const [row] = await f.search(), request = f.session.request;
  const { blocked, release } = pauseRequest();
  f.session.request = async (...args) => { const result = await request(...args); await blocked; return result; };
  const rejected = expectError(f.query.copy(row.key), 'UNAVAILABLE');
  await vi.advanceTimersByTimeAsync(5_001); await rejected;
  release(); await Promise.resolve();
  f.expectNoCopy();
});
it('ignores stale denial after a new search', async () => {
  const f = setup();
  await f.selectShop();
  const [row] = await f.search();
  const { started, release } = pauseNextRequest(f.session, '/snapshot', 'deny');
  const rejected = f.expectStale(row.key);
  await started;
  const newer = await f.search(); await rejected;
  const count = f.events.length;
  release(); await Promise.resolve(); await Promise.resolve();
  expect(f.events).toHaveLength(count);
  await f.expectCopied(newer[0]);
  expect(f.copy).toHaveBeenCalledTimes(1);
});
it('isolates a new search from prior catalog expiry', async () => {
  mockClock();
  const f = setup();
  f.state.ttl = 1_000; await f.selectShop();
  await f.search();
  f.state.ttl = 60_000;
  const { started, release } = pauseNextRequest(f.session);
  const pending = f.search();
  await started; await vi.advanceTimersByTimeAsync(1_001);
  expect(f.events).toEqual([]);
  release(); const fresh = await pending;
  await f.expectCopied(fresh[0]);
});
it('supersedes a pending copy', async () => {
  const f = await setupShop();
  const rows = await f.search();
  const { started, release } = pauseNextRequest(f.session);
  const rejected = f.expectStale(rows[0].key);
  await started;
  await f.expectCopied(rows[1]); await rejected;
  release(); await Promise.resolve();
  f.expectOriginal(f.entries[1]);
});
it('recovers from expiry and revocation on release', async () => {
  mockClock(); const f = setup();
  f.state.ttl = 1000; await f.selectShop();
  const rows = await f.search();
  f.state.release = release2;
  await f.expectCopied(rows[0]);
  await vi.advanceTimersByTimeAsync(1001);
  expect(f.events.at(-1)).toBe('expired'); await f.expectStale(rows[0].key);
  f.state.revoked = true;
  await f.expectSearchError('FORBIDDEN');
  f.state.revoked = false;
  expect((await f.search())[0].releaseId).toBe(release2);
  f.copy.mockImplementation(() => { throw new Error('OS clipboard failed'); });
  const fresh = await f.search();
  await expectError(f.query.copy(fresh[0].key), 'CLIPBOARD_FAILED');
});
it('rechecks empty discovery on scope loss', async () => {
  const f = setup();
  f.state.empty = true;
  await expectError(f.query.access(), 'NO_GRANT');
});

it('only replacement selection aborts discovery', async () => {
  const f = setup();
  const { started, release } = pauseNextRequest(f.session, '', 'request');
  const menu = f.query.access();
  await started;
  f.query.cancel(); release();
  expect(await menu).toMatchObject({ shops: ['shop-a', 'shop-b'], shopId: null });
  await f.selectShop();
  expect((await f.search())[0].answerText).toContain('shop-a');
});
it('rechecks authority after ranking and rejects oversized indexes', async () => {
  mockClock();
  const f = setup();
  spyOnBuild(() => vi.setSystemTime(Date.now() + 2000));
  f.state.ttl = 1000;
  await f.selectShop();
  await f.expectSearchError('EXPIRED');
  f.expectNoCopy();
  const [entry] = f.entries;
  f.entries.splice(0, f.entries.length, ...Array.from({ length: 100 }, (_, i) => ({ ...entry, businessEntryId: `large-${i}`, answerText: '合'.repeat(10000), questions: [] })));
  await f.expectSearchError('LIMIT');
});

function setupConditions(labelPrefix = '') {
  const f = setup();
  for (const kind of ['product', 'scenario'] as const) f.vocabulary.push(faqVocabulary(kind, kind, labelPrefix + kind));
  return f;
}

it('distinguishes a complete empty FAQ scope from a query miss and invalidates earlier copy keys', async () => {
  const f = setupConditions();
  await f.selectShop();
  const [row] = await f.search();
  for (const selection of [productCondition, scenarioCondition, bothConditions]) {
    f.query.selectConditions(selection);
    expect(await f.query.search('洁面')).toEqual({ rows: [], emptyScope: true });
    await f.expectStale(row.key);
  }
  f.query.selectConditions(noConditions);
  expect(await f.query.search('zzzz')).toEqual({ rows: [] });
  expect(await f.titles()).toEqual(defaultTitles);
  f.expectNoCopy();
});

it('applies selected dimensions to FAQ references, with unselected dimensions unrestricted', async () => {
  const f = setupConditions();
  const [both, product, scenario] = f.entries;
  product.productRefs = both.productRefs = [{ id: 'product', displayVersion: 1 }];
  scenario.scenarioRefs = both.scenarioRefs = [{ id: 'scenario', displayVersion: 1 }];
  await f.selectShop();
  expect(await f.titles()).toEqual(defaultTitles);
  for (const [selection, titles] of [
    [productCondition, [both.title, product.title]],
    [scenarioCondition, [both.title, scenario.title]],
    [bothConditions, [both.title]],
  ] as const) {
    f.query.selectConditions(selection);
    expect(await f.titles()).toEqual(titles);
  }
});

it('uses registered IDs, revokes copy and resets filters on shop change', async () => {
  const f = setupConditions('合成');
  const [entry] = f.entries;
  entry.productRefs = [{ id: 'product', displayVersion: 1 }];
  entry.scenarioRefs = [{ id: 'scenario', displayVersion: 1 }];
  expect((await f.selectShop()).products).toEqual([{ id: 'product', label: '合成product' }]);
  const generic = await f.search();
  expect(getTitles(generic)).toEqual(defaultTitles);
  expect(f.query.selectConditions(structuredClone(bothConditions))).toMatchObject(bothConditions);
  await f.expectStale(generic[0].key);
  const narrowed = await f.search();
  expect(getTitles(narrowed)).toEqual(['洁面用法 0']);
  expect(await f.selectShop('shop-b')).toMatchObject({ shopId: 'shop-b', ...noConditions });
  await f.expectStale(narrowed[0].key);
  const switched = await f.search();
  expect(getTitles(switched)).toEqual(defaultTitles);
  expect(switched[0].answerText).toBe(`shop-b ${entry.answerText}`);
  for (const id of ['scenario', 'unknown']) {
    f.expectConditionError({ ...noConditions, productIds: [id] });
  }
});
it('rejects foreign, duplicate or expired menus before qualification', async () => {
  const f = setup();
  f.vocabulary.push(faqVocabulary('foreign', 'product', '合成', 'other-brand'));
  await expectError(f.selectShop(), 'FORBIDDEN');
  f.vocabulary[0].scope.brandId='brand'; f.vocabulary.push(structuredClone(f.vocabulary[0]));
  await expectError(f.selectShop(), 'FORBIDDEN');
  f.vocabulary.length=0; await f.selectShop();
  vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(Date.now()+600_001);
  f.expectConditionError(noConditions, 'EXPIRED');
  await f.expectSearchError('EXPIRED');
});

it('revokes SOP authority as context starts changing', async () => {
  const f = await setupShop();
  const qualification = await f.query.qualifySop(new AbortController().signal);
  expect(qualification.isCurrent()).toBe(true);
  const changing = f.selectShop('shop-b');
  const currentWhileChanging = qualification.isCurrent();
  await changing;
  expect(currentWhileChanging).toBe(false);
  const replacement = await f.query.qualifySop(new AbortController().signal);
  expect(replacement.selection.shopId).toBe('shop-b');
});

it.each(['mixed', 'sop-only'])('separates SOP v12 and FAQ grants: %s', async profile => {
  const f = setup(undefined, true), { query, session } = f;
  const mixed = profile === 'mixed';
  const faqProduct = { id: 'faq-product', label: '合成 FAQ 商品' };
  const faqSelection = { ...noConditions, productIds: [faqProduct.id] };
  const selection = { productIds: ['sop-product'], scenarioIds: ['sop-scenario'] };
  f.state.empty = !mixed;
  f.vocabulary.push(faqVocabulary(faqProduct.id, 'product', faqProduct.label));
  f.entries[0].productRefs = [{ id: faqProduct.id, displayVersion: 1 }];
  const validUntil = new Date(Date.now() + 60_000).toISOString();
  const scope = {
    tenantId: 'tenant', appId: 'app', brandId: 'brand', shopId: 'shop-a', domain: 'sop', sourceId: 'source-sop',
  } satisfies SopComponents['schemas']['IntakeSource']['scope'];
  const source: SopComponents['schemas']['IntakeSource'] = {
    scope, version: 1, templateVersion: 'sop-manual-authoring-v1.1', ruleVersion: 'sop-task-graph-v2',
    mappingVersion: 'sop-manual-to-task-graph-v2', structureDigest: 'a'.repeat(64),
    contentIntakeMode: 'v2-preview', modeVersion: 1,
  };
  vi.mocked(session.request).mockImplementation(async (_epoch, path, options) => {
    if (!options.headers) return { value: f.respond(path, options.body) };
    expect(options.headers).toEqual({ 'x-intake-contract-set': SOP_RESOURCE_CONTRACT });
    if (path.includes('/authorization?')) return { value: {
      factsVersion: 1, revocationGeneration: 0, policyVersion: 1, validUntil, nextCursor: null,
      capabilities: [{ scope, actions: ['query'], mayAllocate: [], mayDelegate: [], validUntil }],
    } };
    if (path.includes('/sources?')) return { value: { items: [source], nextCursor: null } };
    if (path.includes('/shop-directory?')) return { value: {
      items: [{ shopId: scope.shopId, displayName: '合成店铺', displayVersion: 1 }], validUntil, nextCursor: null,
    } };
    if (path.includes('/vocabulary?')) return { value: {
      items: (['product', 'scenario'] as const).map(kind => ({
        ...faqVocabulary(`sop-${kind}`, kind, `合成 SOP ${kind}`),
        scope: { ...scope, shopId: null, sourceId: null },
      })), nextCursor: null,
    } };
    if (path.endsWith('/entitlements') && options.body && typeof options.body === 'object'
      && 'contextGeneration' in options.body) {
      expect(options.body).toMatchObject({ shopId: scope.shopId, ...selection });
      return { value: { entitlementId: 'ent-sop', releaseId: 'rel_sop', validUntil, shopId: scope.shopId,
        contextGeneration: options.body.contextGeneration, revocationGeneration: 0, scopes: [scope] } };
    }
    throw new Error(`Unexpected discovery route ${path}`);
  });
  expect(await f.selectShop()).toMatchObject({
    shopId: scope.shopId,
    products: mixed ? [faqProduct] : [], scenarios: [],
    workflow: { faqAvailable: mixed, filters: {
      products: [{ id: 'sop-product', label: '合成 SOP product' }],
      scenarios: [{ id: 'sop-scenario', label: '合成 SOP scenario' }],
    } },
  });
  f.expectConditionError({ ...noConditions, productIds: selection.productIds });
  f.expectConditionError({ purpose: 'sop', ...faqSelection });
  if (mixed) query.selectConditions(faqSelection);
  expect(query.selectConditions({ purpose: 'sop', ...selection })).toMatchObject({
    ...(mixed ? faqSelection : noConditions),
    workflow: { filters: selection },
  });
  expect((await query.qualifySop(new AbortController().signal)).selection).toEqual({ shopId: 'shop-a', ...selection });
  if (mixed) {
    const [row] = await f.search();
    expect(row?.title).toBe('洁面用法 0');
    await f.expectOriginalCopy(row!, f.entries[0]);
  } else {
    await f.expectSearchError('NO_GRANT');
    expect(session.request).not.toHaveBeenCalledWith(1, '/v1/intake/entitlements', expect.not.objectContaining({ headers: expect.anything() }));
    f.expectNoCopy();
  }
});

it('ranks registered questions above partial matches', async () => {
  const topic = '雾青礼盒预约自提';
  const registered = topic + '在哪里办理';
  const f = await setupShop([
    {
      title: '雾青礼盒售后服务',
      questions: [registered, '订单查询入口', '线下提货时间更改', '收件号码填错了', '服务记录丢失怎么办']
        .map((text, i) => ({ text, id: 'service-' + i, version: 1, active: true })),
    },
    ...['时段', '取消', '费用'].map(suffix => registeredFaq(topic + suffix, topic + suffix + '在哪里办理')),
  ]);
  const [target] = f.entries;
  for (const text of [registered, '请问雾青礼盒预约自提在哪办理呢']) {
    const titles = await f.titles(text);
    expect(titles[0], JSON.stringify({ text, titles })).toBe(target.title);
  }
  target.questions[0].active = false;
  expect((await f.search(registered))[0].title).not.toBe(target.title);
});

it('promotes verified shipping hits in Top 5', async () => {
  const f = await setupShop([
    faq('时间', '寄出时间'),
    faq('登记时间', '寄出时间'),
    faq('发货时间'),
    faq('发货时间补充'),
  ]);
  const [generic, record, shipping] = f.entries;
  await f.expectTitles('寄出时间', [shipping.title, generic.title, record.title]);
  for (let i = 0; i < 3; i++) f.entries.push({ ...record, businessEntryId: `clone-${i}` });
  await f.expectTitles('寄出时间', [generic.title, record.title, record.title]);
});

it('distinguishes conflicting reports from shipment updates', async () => {
  const f = await setupShop([faq('未发货修改地址'), faq('已揽收修改地址')]);
  await f.expectEmpty('物流已经揽收，但卖家说未发货，怎么改地址？');
  expect(await f.titles('上午未发货，但下午物流提示已揽收，怎么改地址？')).toContain(f.entries[1].title);
  await f.expectOnly('原来未发货，但现在已揽收，怎么改地址？', f.entries[1].title);
});

const rainCover = '演示图是 TR17，手上这台背标写 LT17。我的背包附带雨罩吗？';
it.each(['PX23', 'LT23'])('selects with %s', async sibling => {
  const f = await setupShop(['LT17 背包雨罩', 'TR17 背包雨罩', 'TR23 背包雨罩', sibling + ' 重量'].map((t, i) => faq(t, i ? '不带雨罩。' : '附带雨罩。')));
  await f.expectOnlyOriginalCopy(rainCover, f.entries[0].title, f.entries[0]);
  await f.expectOnly([
    '演示图是 LT17，手上这台背标写 TR17。我的背包附带雨罩吗？',
    '我问的是 TR17（图上的）。店家实物背标写 LT17。背包附带雨罩吗？',
  ], f.entries[1].title);
  await f.expectFirst(f.entries[1].title, '我只关心图里的 TR17。手上这台背标写 LT17。背包附带雨罩吗？');
  await f.expectEmpty('TR17 和 LT17 雨罩通用吗？');
});

it('keeps shared guidance when scope changes', async () => {
  const f = await setupShop([faq('LT17 背包雨罩', '不带雨罩'), faq('TR17 背包雨罩', '附带雨罩'), faq('TR23 重量')]);
  await f.expectOnly(rainCover, f.entries[0].title);
  f.entries[0].applicabilityNote = '仅限展会租用';
  f.entries[1].applicabilityNote = '适用 TR17 与 LT17 零售款';
  await f.expectOnly(rainCover, f.entries[1].title);
});

it('checks scope and action on model switch', async () => {
  const f = await setupShop([
    registeredFaq('南澄 ZX38 打票机怎样只打印凭证', '跳过报表直接出票？', '按打印凭证键。'),
    registeredFaq('松城 YH73 打票机怎么只打印凭证', '关闭报表，只出票？', '选普通票据，短按启动键开始出票。'),
    faq('南澄 ZX42 参数'),
  ]);
  const q = '南澄 ZX38先搁置，本次要用的是松城 YH73。只用这台设备怎么打印凭证？';
  const [old, current] = f.entries;
  await f.expectOnly(q, old.title);
  old.riskNote = current.riskNote = old.applicabilityNote = current.applicabilityNote = '';
  await f.expectOnlyOriginalCopy(q, current.title, current);
  current.riskNote = old.riskNote = '切勿短按启动键';
  await f.expectOnly(q, old.title);
  current.riskNote = old.riskNote = '';
  current.applicabilityNote = old.applicabilityNote = '仅适用 HT-62';
  await f.expectOnly(q, old.title);
  current.applicabilityNote = old.applicabilityNote = '';
  current.questions[0].active = false;
  await f.expectOnly(q, old.title);
});

it('abstains on conflicting clamp limits', async () => {
  const f = await setupShop([faq('DY9 夹座厚度', 'DY9 最大夹持厚度 10 毫米'), faq('DY9B 夹座厚度', 'DY9B 最大夹持厚度 20 毫米'),
    registeredFaq('DY9 台钳型号铭牌拆装', 'DY9 怎么卸下内侧铭牌？', '为确认可夹厚度把内侧铭牌拔出，读取完整型号后将铭牌插回原位。')]);
  const [, , plate] = f.entries;
  f.entries.pop();
  const q = '可能是 DY9，也可能是 DY9B，后缀磨掉了，这台能夹多厚？';
  expect(await f.titles(q)).toHaveLength(2);
  for (const e of [...f.entries, plate]) e.riskNote = e.applicabilityNote = '';
  await f.expectEmpty(q);
  await f.expectOnly('我问的是 DY9B，能夹多厚？', f.entries[1].title);
  f.entries.push(plate);
  const help = (await f.search(q)).find(row => row.title === plate.title);
  expect(help).toBeDefined();
  if (help) {
    await f.expectOriginalCopy(help, plate);
  }
  f.entries.pop();
  f.entries[0].answerText = 'DY9 夹持上限两厘米，板厚 5 毫米。';
  expect(await f.titles(q)).toHaveLength(2);
  f.entries[0].title = 'DY9 与 DY9B 夹座厚度对照';
  expect(await f.titles(q)).toContain(f.entries[0].title);
});

it('prioritizes the accessory', async () => {
  const f = await setupShop([
    { ...faq('BX12 滤袋安装', '滤袋安装从装入固定环开始。'), applicabilityNote: '适用 BX 系列全型号。' },
    faq('BX18 电池安装步骤', '电池安装从打开底盖开始。'),
  ]);
  await f.expectFirst(f.entries[0].title, '我这台 BX12 已经会装了。家人那台 BX18 想自己装滤袋，从哪开始？');
});

it.each([
  ['这台相机还没用过怎么退货', '其他商品未使用退货', '相机与配件未使用可退回。'],
  ['风机外壳横着量有多长', '风机使用', '按图横向十八公分。'],
  ['灯具的线有几米', '灯具使用', '标配 72″。'],
  ['耳机按键用的是什么料', '耳机按键', '按键使用铝合金。'],
  ['手柄用的是什么料', '手柄', '握把为硅胶，防滑。'],
  ['血压计测量要等多长时间', '血压计测量耗时', '约三十秒。'],
  ['不是订单三件只收到两件要拍照，是标签破损，要拍哪些照片', '标签破损拍照要求', '拍摄标签。'],
])('retains %s', async (text, title, answer) => {
  const f = await setupShop([faq(title, answer)]);
  await f.expectOnly(text, title);
});

it('rejects shipping-only FAQs', async () => {
  const question = '背包附近仓库有货么';
  const f = await setupShop([registeredFaq('背包出库', question, '只介绍配送时间。')]);
  await f.expectEmpty(question);
  f.entries[0].answerText = '尚有现货。配送仅提供发货后的运单查询。';
  await f.expectOnly(question, f.entries[0].title);
});

it('tracks label corrections across titles', async () => {
  const f = await setupShop([faq('M72 电量指示'), faq('M79 充满提示'), faq('M78 什么时候充满')]);
  await f.expectOnly('我说 M78 不对，实际是 M72。看什么才知道充满？', f.entries[0].title);
  await f.expectEmpty('M79 的实际长度是多少？');
});

it('orders same-subject maintenance intervals', async () => {
  const f = await setupShop([faq('WY-72 滤网清洗', '每周一次'), faq('WY-71 滤网清洗', '每天一次')]);
  await f.expectTitles('WY-71 和 WY-72 的滤网分别多久洗一次？', ['WY-71 滤网清洗', 'WY-72 滤网清洗']);
});

it('ranks and copies the intended same-topic variant', async () => {
  const f = await setupShop([faq('山野 J15B 侧袋', '左右各一个'), faq('山野 J15 侧袋', '只有右侧')]);
  await f.expectEmpty('J15 和 J15B 侧袋材质分别是什么？先说后者');
  for (const [text, first] of [
    ['J15 和 J15B 侧袋分别有几个？', 1],
    ['J15 和 J15B 侧袋分别有多少个？', 1],
    ['J15B 和 J15 侧袋分别有几个？', 0],
    ['J15 和 J15B 侧袋分别有几个 先说前者', 1],
    ['J15 和 J15B 侧袋分别有几个 先说后者', 0],
    ['J15 和 J15B 侧袋分别有几个 从后往前', 0],
    ['请问 J15B，J15 侧袋分别有几个 先说后者', 1],
    ['别按 J15B 回我，型号是山野 J15。侧袋有几个？', 1],
    ['我之前买了 J15B，打算以后换上 J15。现在我手上这款侧袋有几个？', 0],
    ['我之前买了 J15，后来换成 J15B。想问我自己的侧袋有几个？', 0],
    ['之前用的是 J15B，我手里是 J15。旧型号侧袋有几个？', 0],
    ['我买的是 J15B，之前看过 J15。侧袋有几个？', 0],
    ['J15 是我的，J15B 是同事的，想问我自己的侧袋有几个？', 1],
    ['同事的是 J15，我用 J15B，替同事问那台侧袋有几个？', 1],
    ['我的是 J15，同事用 J15B，帮他问侧袋有几个？', 0],
  ] as const) {
    const rows = await f.search(text);
    expectRankedTitles(rows, [f.entries[first].title, f.entries[1 - first].title], text);
    f.copy.mockClear();
    await f.expectOriginalCopy(rows[0], f.entries[first]);
  }
});

it('uses the machine in hand and copies its own instructions', async () => {
  const f = await setupShop(['RV-3A', 'RV-3B'].map(model =>
    registeredFaq(model + ' 校准', model + ' 怎样校准', model + ' 按校准键。')));
  const rows = await f.search('视频里用的是 RV-3A，收到的机器铭牌写 RV-3B。这台怎么校准？');
  expect(rows.map(r => r.answerText)).toEqual(['shop-a RV-3B 按校准键。']);
  await f.expectOriginalCopy(rows[0], f.entries[1]);
  await f.expectEmpty(
    '视频是 RV-3A，收到 RV-3B。这台性能模式怎么校准？',
    '视频里是 RV-3A，收到的是 RV-3B。机壳怎么校准？',
    '视频里是 RV-3A，要是以后收到 RV-3B。这台怎么校准？',
    '视频里是 RV-3A，收到的是 RV-3B。校准灯怎么熄灭？',
    '视频是 RV-3A，客服说会收到 RV-3B。这台怎么校准？',
  );
  await f.expectOnly('视频是 RV-3A，收到 RV-3B。示范里的那台怎么校准？', 'RV-3A 校准');
  await f.expectEmpty('没拿到 RV-3A，之前看到的是 RV-3B。这台怎么校准？');
  await f.expectOnly('旧手册写 RV-3B，顺序是 RV-3A、RV-3B。前者怎么校准？图上也是 RV-3A。', 'RV-3A 校准');
  await f.expectEmpty(
    '视频是 RV-3A，收到 RV-3B，校准已好了。怎么恢复出厂设置？',
    'RV-3A 和 RV-3B 都有，忘了是哪台。怎么校准？',
    '视频里用的是 RV-3A，收到的机器铭牌写 RV-3B。配置通用吗？',
  );
});

it('distinguishes the owner from the action', async () => {
  const f = await setupShop(['RV-3A', 'RV-3B'].map(model => registeredFaq(model, model + ' 怎样添加家人')));
  await f.expectOnly('家人用 RV-3A，我已收到 RV-3B。我这台怎么添加家人？', 'RV-3B');
});

it('keeps explicit model selection', async () => {
  const f = await setupShop(['RV-3A', 'RV-3B'].map(code => faq(code + ' 设置选项')));
  await f.expectOnly([
    '不是 RV-3A，是 RV-3B，设置里选哪款？',
    '视频是 RV-3A，现在想问 RV-3B 设置里选哪款？',
  ], 'RV-3B 设置选项');
});

it('copies only the selected model procedure', async () => {
  const f = await setupShop(['SK-72', 'SK-72D'].flatMap(model =>
    ['校准', '重启'].map(action => faq(model + ' ' + action, model + ' 按' + action + '键'))));
  const calibrate = '门厅有 SK-72D，书房有 SK-72。书房这台怎么校准？';
  await f.expectOnlyOriginalCopy(calibrate, 'SK-72 校准', f.entries[0]);
  await f.expectOnly('门厅有 SK-72D，书房有 SK-72。门厅这台怎么重启？', 'SK-72D 重启');
  await f.expectOnly(['SK-72 怎么重启。谢谢', 'SK-72 怎么重启。非常感谢', 'SK-72 怎么重启？方便告诉我吗？'], 'SK-72 重启');
  const pair = await setupShop([faq('SK-72 重启'), faq('SK-72D 重启'), faq('SK-72D 定时重启'), faq('SK-72D 开启重启功能')]);
  const old = 'SK-72 收好了，';
  const current = 'SK-72 已连好，SK-72D 是我现在用的。';
  await pair.expectOnly([current + '麻烦前者怎么重启？', current + '我想给原先那台重启。'], 'SK-72 重启');
  await pair.expectOnly(current + '这台怎么定时重启？', 'SK-72D 定时重启');
  await pair.expectEmpty(current + '这台想给它取消重启。', current + '这台怎么关闭重启功能？', current + '老的这台怎么重启？',
    current + '下一台怎么重启？', current + '这台能关闭重启功能吗？');
  await pair.expectOnly(old + '现在换成 SK-72D。这台怎么重启？', 'SK-72D 重启');
  await pair.expectEmpty(
    'SK-72 已连好。还有台 SK-72D。这台怎么重启？',
    'SK-72 已连好。下一台是 SK-72D。这台怎么重启？',
    'SK-72 已连好。轮到 SK-72D。正用的这台怎么重启？',
    old + '准备换成 SK-72D，这台怎么重启？',
    old + '还没换成 SK-72D。这台怎么重启？',
    old + '现在换成 SK-72D。这台怎么取消重启？',
    'SK-72 在前台，SK-72D 在库房。能从这台把重启设置复制到库房那台吗？',
  );
  const wash = await setupShop(['SK-72', 'SK-72D'].map(m => faq(m + ' 清理滤网', m + ' 切勿带电操作，断电后取出滤网并清洗。')));
  const draft = wash.entries[1];
  const filter = old + '现在换成 SK-72D。怎么把滤网拆下来清理？';
  await wash.expectOnly(filter, 'SK-72D 清理滤网');
  draft.answerText = '1. 断电。2. 取出滤网。3. 用水清洗。';
  await wash.expectOnly(filter, 'SK-72D 清理滤网');
  draft.answerText = '请勿拆洗滤网，只用软布擦拭外侧。拆下滤网仅由技师操作。';
  await wash.expectOnly(old + '现在换成 SK-72D。怎么清理滤网？', 'SK-72D 清理滤网');
  const combined = current + '怎么拆洗滤网？';
  for (const title of ['SK-72D 清理滤网', 'SK-72D 拆洗滤网', 'SK-72D 滤网清理指南', 'SK-72D 卸下并清洁滤网', 'SK-72D 卸掉滤网进行清理']) {
    draft.title = title;
    draft.answerText = '断开电源，再取出滤网。';
    await wash.expectOnly([combined, filter], title);
    for (const text of ['请勿取出滤网。', '避免取出滤网。', '仅维修人员可取出滤网。', '请勿自行处理。断电后取出滤网并清洗。',
      '取出滤网。然后断开电源。', '2. 断电。1. 取出滤网。', '断电。用水清洗。取出滤网。']) {
      draft.answerText = text;
      await wash.expectEmpty(filter, combined, current + '怎么卸下并清洁滤网？', current + '怎么卸掉滤网进行清理？');
    }
  }
  draft.title = 'SK-72D 再次重启';
  draft.answerText = '仅由专业人员拆开外壳。按重启键。';
  await wash.expectOnly(current + '怎么再次重启？', draft.title);
  draft.answerText = '短按电源键配对或退出。';
  for (const task of ['与手机配对', '把机器和手机配对', '手机和打印机配对', '让设备和已绑定的手机重新配对', '退出配对模式', '取消手机绑定', '删除配对记录']) {
    draft.title = 'SK-72D ' + task;
    await wash.expectOnly(current + '怎么' + task + '？', draft.title);
  }
  const phone = 'SK-72D 连接手机';
  const app = await setupShop([faq('SK-72 配对'), registeredFaq(phone, '怎么连接手机', '打开 App 选择这台设备。')]);
  for (const [ask, titles] of [
    ['怎么连接手机设置新密码', []], ['怎么重启设备后连接手机', []],
    ['怎么连接手机蓝牙', [phone]], ['怎样连接已设置密码的手机', [phone]],
  ] as const) {
    app.entries[1].questions[0].text = ask;
    await app.expectTitles(current + '这台' + ask + '？', [...titles]);
  }
  draft.answerText = '带电时取出滤网。然后断开电源。';
  for (const action of ['取出滤网', '掏出滤网', '重启以及恢复出厂设置', '连接手机和设置新密码', '拆下滤网并擦拭', '清洗并掏出滤网']) {
    draft.title = 'SK-72D ' + action;
    await wash.expectEmpty(current + '这台怎么' + action + '？');
  }
  const study = '书房有 SK-72，门厅有 SK-72D。';
  const upgrade = study + '书房这台怎么升级？';
  await f.expectEmpty(
    '门厅有 SK-72，SK-72D 不在书房。书房这台怎么校准？',
    '门厅有 SK-72，SK-72D 的盒子在书房。书房这台怎么校准？',
    '门厅有 SK-72，书房有 SK-72D。书房这台不能按键，怎么校准？',
    '书房有 SK-72，书房还有 SK-72D。书房这台怎么重启？',
    upgrade,
    study + '后来对调了。书房这台怎么重启？',
    '型号只看到「72」，没记住字母。怎么重启？',
    study + '书房这台怎么重启路由器？',
    'SK-72 在仓库，SK-72D 在书房？书房那台怎么重启？',
    'SK-72 在仓库，SK-72D 在书房。书房那台先刷机，怎么重启？',
    'SK-72 在仓库，SK-72D 在书房。机器进水了。书房那台怎么重启？',
    'SK-72 在仓库，SK-72D 的说明书在手边。手边那台怎么校准？',
    'SK-72 的说明书看完了，SK-72D 在楼下，剩下那台怎么重启？',
    'SK-72 的重启键要按，一共有几个按键？',
    'SK-72 的屏保从哪打开？', 'SK-72 怎么重启 WiFi？',
  );
  const [target, reboot] = f.entries;
  target.title = reboot.title;
  await f.expectEmpty(calibrate, study + '书房这台怎么重启？');
  target.title = 'SK-72 升级';
  await f.expectOnly(upgrade, target.title);
});

it('keeps generic service and checks actions', async () => {
  const f = await setupShop([faq('怎么退款', '所有型号均可退款（以 SK-72D 为例）'), faq('SK-72 使用说明', '长按清除蓝牙配对')]);
  await f.expectOnly('型号 72，退款怎么办？', '怎么退款');
  await f.expectOnly('SK-72 怎么清除蓝牙配对？', 'SK-72 使用说明');
  const multi = await setupShop([faq('SK-72 说明', '长按清除蓝牙配对'), faq('取消服务', '查看预约'), faq('SK-72 取消关机预约')]);
  const connect = 'SK-72 连接 Wi-Fi', toggle = 'SK-72 Wi-Fi 开关';
  const on = 'SK-72 怎么打开 WiFi？', off = 'SK-72 怎么关闭 WiFi？';
  const net = await setupShop([faq(connect), faq('SK-72 关闭 Wi-Fi 和开启蓝牙'), faq('SK-72 关闭 Wi-Fi 连接', '打开 Wi-Fi 设置，关掉 Wi-Fi')]);
  await net.expectTitles('SK-72 如何关闭 WiFi？', ['SK-72 关闭 Wi-Fi 连接', 'SK-72 关闭 Wi-Fi 和开启蓝牙']);
  await net.expectOnly('SK-72 如何连上 WiFi？', connect);
  const both = await setupShop([faq('SK-72 开启和关闭 Wi-Fi', '在无线设置中打开或关闭开关')]);
  await both.expectOnly(['SK-72 如何开启 WiFi？', 'SK-72 如何关闭 WiFi？'], 'SK-72 开启和关闭 Wi-Fi');
  const body = await setupShop([faq(connect), faq(toggle, '关掉 Wi-Fi 开关，再打开蓝牙开关')]);
  await body.expectOnly('SK-72 怎么连上 WiFi？', connect);
  body.entries[0].title = '电源';
  for (const text of ['长按 Wi-Fi 按钮可启用或关闭 Wi-Fi。', '长按 Wi-Fi 按钮可启用或关闭此功能。', '长按可打开或关闭 Wi-Fi。', '按 Wi-Fi 键可开启或关闭这项功能',
    '将 VPN 关闭后把 Wi‑Fi 打开或关闭', '把 5 GHz Wi-Fi 打开或关闭', '把 App 配对页面里的 Wi-Fi 打开或关闭']) {
    body.entries[1].answerText = text;
    await body.expectOnly([on, off], toggle);
  }
  const dial = '将 Wi-Fi 开关拨到 ';
  for (const [text, yes, no] of [
    [dial + 'ON', on, off], [dial + 'OFF', off, on],
    ['开启 Wi-Fi 请把 Wi-Fi 开关拨到右侧', on, off],
    ['在控制中心，将无线开关拨到关闭。', off, on],
    ['无需重置即可打开 Wi-Fi 开关', on, 'SK-72 怎么重置 WiFi？'],
  ]) {
    body.entries[1].answerText = text;
    await body.expectOnly(yes, toggle);
    await body.expectEmpty(no);
  }
  body.entries[1].answerText = '将 VPN 关闭即可使用 Wi-Fi';
  await body.expectEmpty(off);
  const wireless = await setupShop([faq('SK-72 连接 Wi‑Fi'), faq('SK-72 重置 Wi-Fi 设置')]);
  await wireless.expectOnly('SK-72 怎么重置 WiFi？', 'SK-72 重置 Wi-Fi 设置');
  await wireless.expectOnly('SK-72 怎么连接 WiFi？', 'SK-72 连接 Wi‑Fi');
  await multi.expectEmpty('型号 72，怎么取消关机预约？');
  await multi.expectOnly('SK-72 如何把以前的蓝牙配对清除？', 'SK-72 说明');
});

it('requires a topic for multiple answers', async () => {
  const f = await setupShop([faq('LV-1 清洗', '用清水。'), faq('LV-1 复位', '按回车。'), faq('LV-2 清洗滤网'), faq('LV-1 备用滤网')]);
  await f.expectOnly('LV-1 怎样清洗？', 'LV-1 清洗');
  await f.expectEmpty('LV-1 的备用滤网洗完了，LV-2 在楼下，剩下那台怎么清洗滤网？', '我用的是 LV-1。', 'LV-1 的贴膜怎么买？');
});

it('Top 2: rejects shared text from other models', async () => {
  const models = ['QX-1200', 'QX-120', 'QX-1.20', 'QX-1.200'];
  const f = await setupShop(models.map(model => registeredFaq(model + ' 清洗说明', '怎么清洗' + model)));
  const { entries } = f, [target] = entries;
  for (const [text, expected] of [
    ['ＱＸ－１２０ 怎么清洗', [models[1]]], ['QX-1200 怎么清洗', [models[0]]],
    ['客服发来 QX-1200 的参数，型号是 QX-120。这台怎么清洗？', [models[1]]],
    ['之前看过 QX-1200，型号是 QX-120。怎么折纸船？', []],
    ['这单买的是 QX-120。怎么清洗？麻烦解释一下。', [models[1]]],
    ['清洗qx-1.20', [models[2]]], ['QX-125 怎么清洗', []],
  ] as const) {
    await f.expectTitles(text, expected.map(model => model + ' 清洗说明'));
  }
  await f.expectEmpty('底座是 QX-120，想问 QX-1200 壶身能装上去吗？');
  const parts = ['QX-120', '和 QX-1200 清洗'];
  const both = parts.join('\n');
  await f.expectEmpty(both);
  target.answerText = 'QX-120 不适用。';
  await f.expectEmpty(both);
  await f.expectOnly(['QX-120 清洗', 'QX–120 清洗', 'QX‑120 清洗'], entries[1].title);
  target.answerText = '请核对两种型号。';
  const [question] = target.questions;
  question.text = both;
  await f.expectOnly(both, target.title);
  question.text = parts[0];
  target.questions.push({ ...question, id: 'split', text: parts[1] });
  await f.expectEmpty(both);
  question.text = '清洗 ALPHA-125';
  expect(await f.search('ALPHA-125 清洗')).toHaveLength(1);
  question.active = false;
  await f.expectEmpty('ALPHA-125 清洗');
  entries[1].title = 'QX-120 滤网安装';
  await f.expectOnly('朋友用 QX-1200，我问的是 QX-120 滤网能装上机身吗？', entries[1].title);
});

it.each([
  '多少钱', '有没有货', '什么时候到', '有多少个', '用多少', '装多少', '卖多少', '换成蓝',
])('registered short question: %s', async text => {
  const f = setup(), [entry] = f.entries;
  entry.questions[0].text = text;
  await f.selectShop();
  await f.expectOnly(text, entry.title);
});

it.each([
  ['QX125 怎么清洗', []],
  ['订单号 QX125 怎么退款', ['退款']],
  ['ＱＸ１２０ 怎么清洗', ['短款清洗']],
])('model or order number: %s', async (question, expected) => {
  const f = await setupShop([
    registeredFaq('短款清洗', 'QX120 怎么清洗'),
    { title: 'QX1200 长款清洗', answerText: 'QX125 可以参考。' },
    faq('退款'),
  ]);
  await f.expectTitles(question, expected);
});

it.each([
  ['风扇低档续航', '最大风量续航多久', '低档续航多久'],
  ['发货前改地址', '快递揽收了能改地址吗', '没揽收能改地址吗'],
  ['质量问题退货运费', '普通退货运费谁付', '质量问题退货运费谁付'],
  ['未使用商品退货', '用过能退货吗', '没用过能退货吗'],
  ['单支净含量 10 毫升', '单支有多少毫升的香料', '单支有多少毫升'],
  ['运输中修改收件地址', '还没揽收能改地址吗', '包裹揽收了能改地址吗'],
  ['待出库改地址', '已发货改地址', '已经支付怎么改地址'],
  ['全速续航', '续航保修多久', '最高档续航多久'],
  ['未试用过的退货规则', '用过一天怎么退货', '我没试用过怎么退货'],
  ['未使用退货', '已经用过怎么退货', '并不是用过的，怎么退货'],
  ['灯罩杏子灰和芝麻白', '灯罩厚度', '灯罩有什么颜色'],
  ['电扇前罩拧松抽出', '电扇前罩材质', '电扇前罩如何拆下来'],
  ['杯子用过怎么退货', '杯子未使用退货', '杯子没有使用说明，用过一天怎么退货'],
  ['杯子未使用退货', '体验过怎么退货', '没有实际用过，怎么退货'],
  ['旅行包颜色', '旅行包库存有吗', '旅行包什么颜色'],
])('FAQ applicability: %s', async (title, unsupported, supported) => {
  const f = await setupShop([faq(title)]);
  await f.expectEmpty(unsupported);
  await f.expectOnly(supported, title);
});

it.each([
  ['广东周五能到吗', '广东周五五点前能到。'],
  ['广东周五前可达', '周五下午抵达。'],
  ['周五妥投', '周五下午妥投。'],
  ['周五按尺寸派件', '城区周五派完。'],
  ['周五营业', '周五正常营业。骑手当天下午上门。'],
  ['周五限定色', '骑手周五直接给您月光白色。'],
])('weekday delivery: %s', async (title, answerText) => {
  const f = await setupShop([faq(title, answerText)]);
  await f.expectOnly('快递，周五能送到吗', title);
});

it('prioritizes faults', async () => {
  const f = await setupShop([faq('BX12 装袋后漏水检查', '重新装紧 BX12 卡扣即可止漏。'), faq('BX18 装袋步骤', '把袋子挂上双钩；发现漏水请检查密封。')]);
  await f.expectFirst(f.entries[0].title, '我这台 BX12 的接头会渗水但已经会装了。家人那台 BX18 想自己装袋。哪一步能不漏水？');
});

it('checks exclusions', async () => {
  const f = await setupShop([
    { ...faq('其他商品未使用退货'), applicabilityNote: '背包除外' }, faq('背包用过怎么退货'),
  ]);
  await f.expectEmpty('这个背包没用过怎么退货');
  await f.expectOnly('没用过怎么退货', '其他商品未使用退货');
  f.entries[0].applicabilityNote = '适用旅行用品';
  await f.expectOnly('这个背包没用过怎么退货', f.entries[0].title);
});

it('resolves excluded suffixes within one product line', async () => {
  const titles = ['晴禾 V8R 杯盖', '晴禾 V8 杯盖', '秋岭 V8R 杯盖'];
  const f = await setupShop(titles.map(title => faq(title)));
  await f.expectOnly('晴禾 V8 不带 R，V8R 的杯盖不适用', titles[1]);
  await f.expectEmpty('秋岭 V8 杯盖');
  expect(await f.titles('V8 不带 R，我替朋友查询 V8R 杯盖')).toContain(titles[0]);
  expect(await f.titles('晴禾 V8 的赠品版 V8R，V8 杯盖怎么洗')).toContain(titles[1]);
});

it('prioritizes service over generic order wording', async () => {
  const titles = ['到货时发现商品破损要拍什么', '收货少件怎么拍照', '尺码不合适换货', '同一订单分包裹发货怎么查物流'];
  const f = await setupShop(titles.map(title => faq(title, '核对后登记。')));
  await f.expectEmpty('我不是订单三件只收到两件要拍什么');
  for (const [i, text] of [
    '订单刚开箱就裂了，填售后选哪个原因',
    '订单3件只收到两件，拍哪几张',
    '不是到货时发现商品破损，我要重发小一号，填什么售后',
    '一单拆成两票，从哪看每票的流转',
  ].entries()) {
    await f.expectFirst(titles[i], text);
  }
});

it('separates a service request from its reason', async () => {
  const f = await setupShop([
    registeredFaq('发票申请材料', '开票要单位名称和税号吗'),
    registeredFaq('工单处理进度', '售后拍了照片怎么查进展'),
  ]);
  await f.expectFirst('发票申请材料', '出差报销，开票要哪些材料');
  await f.expectFirst('工单处理进度', '破损照片已提交，工单到哪一步了');
});

it('requires current split-shipment intent', async () => {
  const title = '同一订单分包裹发货怎么查物流';
  const f = await setupShop([faq(title, '分别查看。')]);
  await f.expectOnly('一单拆成两票，是不是能看到每票的流转', title);
  await f.expectEmpty('一单并未拆成两票，从哪看本票的流转', '一单拆成两票，看过每票的流转都处理好了，这次要感谢卡');
});
