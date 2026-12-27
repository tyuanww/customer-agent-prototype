import { describe, expect, it, vi } from 'vitest';
import { toQueryAccessView, type ReleaseId, type Scope } from '@customer-agent/unified-contracts';
import { ContentPipeline } from '../../src/query/content-pipeline.js';
import { access, item, now, queryId, releaseId, snapshot, sourceScope } from './fixtures.js';

const fixedNow = () => new Date(now);

function request(count = 3, text = '发货时效') {
  return { queryId, text, snapshot: snapshot(count), access: toQueryAccessView(access()) };
}

async function candidates(result: ReturnType<ContentPipeline['query']>) {
  const response = await result;
  if (!response.ok) throw new Error(response.reason);
  return response.content.candidates;
}

describe('ContentPipeline', () => {
  it('builds once at activation and returns exact Top 3 copy provenance', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    const prepared = pipeline.activate(snapshot(), [item(3), item(1), item(2)]);

    expect(pipeline.inspect()).toMatchObject({
      activationCount: 1,
      releaseId,
      indexId: 'idx_synthetic_content_001',
      itemCount: 3,
      queryCount: 0,
    });
    expect(prepared.copyHandleFor('script_synthetic_001')).toMatch(
      /^copy:idx_synthetic_content_001:script_synthetic_001:1:[a-f0-9]{64}$/u,
    );

    const result = await pipeline.query(request());

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.content.kind).toBe('content');
    expect(result.content.releaseId).toBe(releaseId);
    expect(result.content.candidates.map((candidate) => candidate.rank)).toEqual([1, 2, 3]);
    expect(result.content.candidates.map((candidate) => candidate.candidateId)).toEqual([
      'script_synthetic_001',
      'script_synthetic_002',
      'script_synthetic_003',
    ]);
    expect(result.content.candidates[0]?.body).toBe('合成发货原文 1');
    expect(new Set(result.content.candidates.map((candidate) => candidate.copyHandle)).size).toBe(3);
    expect(pipeline.inspect()).toMatchObject({ activationCount: 1, queryCount: 1 });
  });

  it('truncates to exactly three candidates when more than three are eligible', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(5), [item(5), item(4), item(3), item(2), item(1)]);

    expect(await candidates(pipeline.query(request(5)))).toMatchObject([
      { candidateId: 'script_synthetic_001', rank: 1 },
      { candidateId: 'script_synthetic_002', rank: 2 },
      { candidateId: 'script_synthetic_003', rank: 3 },
    ]);
  });

  it('filters access scope before ranking and never leaks an out-of-scope candidate', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(2), [
      item(1, {
        scope: {
          ...sourceScope,
          sourceId: 'source_other',
        } as Scope,
        title: '合成发货时效 外部来源',
      }),
      item(2),
    ]);

    expect(await candidates(pipeline.query(request(2)))).toMatchObject([{ candidateId: 'script_synthetic_002' }]);
  });

  it('filters platform and product scope before ranking', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(3), [
      item(1, { platformScope: ['douyin'] }),
      item(2, { productScopeType: 'sku', productScopeRefs: ['sku_synthetic_other'] }),
      item(3, { productScopeType: 'sku', productScopeRefs: ['sku_synthetic_current'] }),
    ]);

    expect(await candidates(pipeline.query({
      ...request(),
      platform: 'qianniu',
      productContextType: 'sku',
      productContextRef: 'sku_synthetic_current',
    }))).toMatchObject([{ candidateId: 'script_synthetic_003' }]);
  });

  it('distinguishes weak body-only hits, no match, out-of-scope, and stale indexes', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(1), [
      item(1, {
        title: '合成收纳说明',
        questionTexts: ['收纳时如何保持干燥'],
        body: '发货时效只出现在正文',
      }),
    ]);

    await expect(pipeline.query(request(1))).resolves.toEqual({ ok: false, reason: 'weak_hit' });
    await expect(pipeline.query(request(1, '完全无关问题'))).resolves.toEqual({ ok: false, reason: 'no_match' });

    const outOfScope = new ContentPipeline({ now: fixedNow });
    outOfScope.activate(snapshot(1), [item(1, {
      scope: { ...sourceScope, sourceId: 'source_other' } as Scope,
    })]);
    await expect(outOfScope.query(request(1, '合成发货时效'))).resolves.toEqual({ ok: false, reason: 'out_of_scope' });

    await expect(pipeline.query({
      ...request(1, '合成发货时效'),
      snapshot: { ...snapshot(1), releaseId: 'rel_synthetic_qry_002' as ReleaseId },
    })).resolves.toEqual({ ok: false, reason: 'release_mismatch' });
  });

  it('rejects a stale candidate at activation and does not mutate the prepared index on query', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    expect(() => pipeline.activate(snapshot(1), [
      item(1, { releaseId: 'rel_synthetic_qry_old' as ReleaseId }),
    ])).toThrow(/release/u);

    pipeline.activate(snapshot(3), [item(1), item(2), item(3)]);
    const before = pipeline.inspect();
    await pipeline.query(request(3, '合成发货时效'));
    expect(pipeline.inspect()).toMatchObject({
      activationCount: before.activationCount,
      itemCount: before.itemCount,
      indexId: before.indexId,
    });
  });

  it('keeps release identity bound to the activated rows even when the loader reuses its object', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    const loaded = snapshot(1);
    const view = pipeline.activate(loaded, [item(1)]);
    const original = request(1, '发货');
    loaded.sequence += 1;
    loaded.content.indexVersion = 2;
    loaded.content.indexHash = 'f'.repeat(64);
    await expect(pipeline.query({ ...original, snapshot: loaded })).resolves.toEqual({
      ok: false, reason: 'release_mismatch',
    });
    await expect(pipeline.query(original)).resolves.toMatchObject({
      ok: true, content: { candidates: [{ copyHandle: view.copyHandleFor(item(1).scriptId) }] },
    });
    expect(() => pipeline.activate(loaded, [item(2, { effectiveTo: 'invalid' })])).toThrow(/window/u);
    expect(pipeline.inspect().activationCount).toBe(1);
    pipeline.activate(loaded, [item(2)]);
    await expect(pipeline.query({ ...original, snapshot: loaded })).resolves.toMatchObject({
      ok: true, content: { candidates: [{ candidateId: item(2).scriptId }] },
    });
    await expect(pipeline.query(original)).resolves.toMatchObject({
      ok: false, reason: 'release_mismatch',
    });
  });

  it('retires the old index without losing the activation history', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(1), [item(1)]);
    pipeline.deactivate();
    expect(pipeline.inspect()).toMatchObject({ activationCount: 1, itemCount: 0, indexId: null });
    await expect(pipeline.query(request(1))).resolves.toEqual({ ok: false, reason: 'release_mismatch' });
  });

  it('evaluates grants and half-open effective windows on each query of the same release', async () => {
    let time = fixedNow().getTime();
    const pipeline = new ContentPipeline({ now: () => new Date(time) });
    const cutoff = new Date(time + 1).toISOString();
    const other = { ...sourceScope, sourceId: 'other' } as Scope;
    pipeline.activate(snapshot(3), [
      item(1, { effectiveTo: cutoff }),
      item(2, { effectiveFrom: cutoff }),
      item(3, { scope: other }),
    ]);
    const input = request(3, '发货');
    const temporary = { ...input.access, scopes: [{ scope: sourceScope, validUntil: cutoff }] };
    await expect(pipeline.query({ ...input, access: temporary })).resolves.toMatchObject({
      ok: true, content: { candidates: [{ candidateId: item(1).scriptId }] },
    });
    time++;
    await expect(pipeline.query({ ...input, access: temporary })).resolves.toEqual({ ok: false, reason: 'out_of_scope' });
    await expect(pipeline.query(input)).resolves.toMatchObject({
      ok: true, content: { candidates: [{ candidateId: item(2).scriptId }] },
    });
    const switched = {
      ...temporary,
      scopes: [...temporary.scopes, { scope: other, validUntil: input.access.expiresAt }],
    };
    await expect(pipeline.query({ ...input, access: switched })).resolves.toMatchObject({
      ok: true, content: { candidates: [{ candidateId: item(3).scriptId }] },
    });
    await expect(pipeline.query({ ...input, productContextType: 'sku', productContextRef: 'none' }))
      .resolves.toEqual({ ok: false, reason: 'no_match' });
  });

  it('looks past duplicate bodies and preserves evidence across title and question boundaries', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    const rows = [5, 4, 3, 2, 1].map((i) => item(i, {
      title: '打包', questionTexts: ['装箱'], body: i <= 3 ? '相同答复' : '答复' + String(i),
    }));
    const view = pipeline.activate(snapshot(5), rows);
    const matches = await candidates(pipeline.query(request(5, '包装')));
    expect(matches).toEqual([1, 4, 5].map((i, offset) => ({
      candidateId: item(i).scriptId, rank: offset + 1, title: '打包',
      body: i === 1 ? '相同答复' : '答复' + String(i), copyHandle: view.copyHandleFor(item(i).scriptId),
    })));
  });

  it('admits normalized question evidence but rejects stop phrases and body-only matches', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    pipeline.activate(snapshot(1), [item(1, {
      title: '怎么', questionTexts: ['问𠮷', 'Ａ-Ｂ'], body: '只有正文提到发货',
    })]);
    for (const text of ['怎么', '发货', '问']) {
      await expect(pipeline.query(request(1, text))).resolves.toEqual({ ok: false, reason: 'weak_hit' });
    }
    for (const text of ['ab', '𠮷']) {
      await expect(pipeline.query(request(1, text))).resolves.toMatchObject({
        ok: true, content: { candidates: [{ candidateId: item(1).scriptId }] },
      });
    }
  });

  it('keeps the previous release usable after an invalid replacement', async () => {
    const pipeline = new ContentPipeline({ now: fixedNow });
    const active = snapshot(1);
    pipeline.activate(active, [item(1)]);
    const replacement = { ...active, sequence: 2 };
    for (const invalid of [
      { scriptId: '' }, { contentHash: 'invalid' }, { scriptVersion: 0 },
      { title: '' }, { body: '' }, { platformScope: [] },
      { effectiveFrom: 'invalid' }, { effectiveTo: item(1).effectiveFrom },
    ]) {
      expect(() => pipeline.activate(replacement, [item(2, invalid)])).toThrow(/content candidate/u);
    }
    expect(() => pipeline.activate(snapshot(2), [item(2), item(2)])).toThrow(/duplicate/u);
    expect(() => pipeline.activate({ ...replacement, content: { ...replacement.content, indexHash: null } }, [item(2)]))
      .toThrow(/not ready/u);
    await expect(pipeline.query(request(1, '发货'))).resolves.toMatchObject({
      ok: true, content: { candidates: [{ candidateId: item(1).scriptId }] },
    });
  });

  it('returns the deterministic result before a bounded model enrichment completes or is cancelled', async () => {
    let releaseEnrichment!: () => void;
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    let receivedSignal: AbortSignal | undefined;
    const run = vi.fn(async (_input: unknown, signal: AbortSignal) => {
      receivedSignal = signal;
      started();
      await new Promise<void>((resolve) => { releaseEnrichment = resolve; });
    });
    const pipeline = new ContentPipeline({
      now: fixedNow,
      enrichment: { deadlineMs: 5_000, run },
    });
    pipeline.activate(snapshot(1), [item(1)]);
    const controller = new AbortController();

    const result = await pipeline.query({
      ...request(1, '合成发货时效'),
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: true });
    expect(receivedSignal).not.toBe(controller.signal);

    await didStart;
    controller.abort();
    expect(receivedSignal?.aborted).toBe(true);
    releaseEnrichment();
    const after = await pipeline.query(request(1, '合成发货时效'));
    expect(after).toEqual(result);
    expect(pipeline.inspect()).toMatchObject({ activationCount: 1 });
  });

  it('does not launch external enrichment after cancellation', async () => {
    const run = vi.fn(async () => undefined);
    const pipeline = new ContentPipeline({ now: fixedNow, enrichment: { deadlineMs: 100, run } });
    pipeline.activate(snapshot(1), [item(1)]);
    const controller = new AbortController();
    controller.abort();

    await expect(pipeline.query({
      ...request(1, '合成发货时效'),
      signal: controller.signal,
    })).resolves.toEqual({ ok: false, reason: 'cancelled' });
    await Promise.resolve();
    expect(run).not.toHaveBeenCalled();
  });
});
