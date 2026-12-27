import { describe, expect, it, vi } from 'vitest';
import type {
  AccessDecision,
  QueryId,
  QueryOutcome,
  ReleaseId,
  ReleaseSnapshot,
  SopFlow,
} from '@customer-agent/unified-contracts';
import {
  ContentPipeline,
  type BoundedEnrichment,
} from '../../src/query/content-pipeline.js';
import {
  QueryCoordinator,
  type QueryTelemetryEvent,
} from '../../src/query/query-coordinator.js';
import { createReleaseStore } from '../../src/query/release-snapshot.js';
import { access, item, now, queryId, releaseId, snapshot as contentSnapshot, sourceScope } from './fixtures.js';

function snapshot(): ReleaseSnapshot {
  return {
    ...contentSnapshot(),
    sop: { state: 'ready', indexId: 'idx_synthetic_sop_001', indexVersion: 1, itemCount: 1, indexHash: 'b'.repeat(64) },
  };
}

function candidate(index: number) {
  return item(index, { questionTexts: ['什么时候发货'] });
}

const shipping = { queryId, text: '合成发货时效', route: 'content' } as const;

function fixture(options: {
  decision?: AccessDecision;
  current?: ReleaseSnapshot | null | (() => Promise<ReleaseSnapshot | null>);
  contentQuery?: ReturnType<typeof vi.fn>;
  sop?: {
    matches?: (text: string) => boolean;
    query: (input: unknown) => Promise<Extract<QueryOutcome, { kind: 'sop' | 'no-hit' | 'failure' }>>;
  };
  now?: () => Date;
} = {}) {
  const releaseRead = vi.fn(
    typeof options.current === 'function'
      ? options.current
      : async () => options.current === undefined ? snapshot() : options.current,
  );
  const contentPipeline = new ContentPipeline({ now: options.now ?? (() => new Date(now)) });
  contentPipeline.activate(snapshot(), [candidate(3), candidate(1), candidate(2)]);
  const query = options.contentQuery ?? vi.fn(contentPipeline.query.bind(contentPipeline));
  const telemetry: QueryTelemetryEvent[] = [];
  const coordinator = new QueryCoordinator({
    access: { evaluate: async () => options.decision ?? access() },
    releases: createReleaseStore(releaseRead),
    content: { query: query as ContentPipeline['query'] },
    ...(options.sop === undefined ? {} : { sop: options.sop }),
    telemetry: { record: (event) => telemetry.push(event) },
    now: options.now ?? (() => new Date(now)),
  });
  return { coordinator, releaseRead, query, telemetry };
}

describe('QueryCoordinator', () => {
  it('resolves access before the release store or ranking', async () => {
    const query = vi.fn();
    const f = fixture({
      decision: access({
        state: 'denied',
        allowedScopes: [],
        denyReason: 'POLICY_DENIED',
      }),
      contentQuery: query,
    });

    await expect(f.coordinator.query(shipping)).resolves.toMatchObject({
      kind: 'failure',
      failureCode: 'ACCESS_DENIED',
      retryable: false,
    });
    expect(f.releaseRead).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('fails closed on stale release identity, release lease expiry, and access expiry', async () => {
    const f = fixture();
    await expect(f.coordinator.query({
      ...shipping,
      expectedReleaseId: 'rel_synthetic_qry_old' as ReleaseId,
    })).resolves.toMatchObject({ kind: 'failure', failureCode: 'RELEASE_STALE' });
    await expect(f.coordinator.query({
      ...shipping,
      expectedReleaseId: releaseId,
      releaseLeaseExpiresAt: '2026-11-05T00:20:00.000Z',
    })).resolves.toMatchObject({ kind: 'failure', failureCode: 'RELEASE_LEASE_EXPIRED' });

    const expired = fixture({
      decision: access({ expiresAt: '2026-11-05T00:20:00.000Z' }),
    });
    await expect(expired.coordinator.query(shipping)).resolves.toMatchObject({ kind: 'failure', failureCode: 'ACCESS_EXPIRED' });
    expect(expired.query).not.toHaveBeenCalled();
  });

  it.each(['ACCESS_EXPIRED', 'RELEASE_LEASE_EXPIRED'])(
    'revalidates after an asynchronous release read and reports %s',
    async (failureCode) => {
      let clock = Date.parse(now);
      const expiresAt = '2026-11-05T00:35:00.000Z';
      const checkAccess = failureCode === 'ACCESS_EXPIRED';
      const f = fixture({
        decision: checkAccess ? access({
          expiresAt,
          allowedScopes: [{ scope: sourceScope, actions: ['query'], validUntil: expiresAt }],
        }) : access(),
        now: () => new Date(clock),
        current: async () => {
          clock = Date.parse('2026-11-05T00:36:00.000Z');
          return snapshot();
        },
      });
      const request = checkAccess ? shipping : {
        ...shipping, expectedReleaseId: releaseId, releaseLeaseExpiresAt: expiresAt,
      };
      await expect(f.coordinator.query(request)).resolves.toMatchObject({ kind: 'failure', failureCode });
      expect(f.query).not.toHaveBeenCalled();
    },
  );

  it('returns content, no-hit, cancellation, and stable failure variants', async () => {
    const f = fixture();
    await expect(f.coordinator.query(shipping)).resolves.toMatchObject({
      kind: 'content',
      queryId,
      releaseId,
      candidates: [
        { candidateId: 'script_synthetic_001', rank: 1 },
        { candidateId: 'script_synthetic_002', rank: 2 },
        { candidateId: 'script_synthetic_003', rank: 3 },
      ],
    });
    await expect(f.coordinator.query({
      queryId: 'query_synthetic_002' as QueryId,
      text: '完全无关问题',
      route: 'content',
    })).resolves.toMatchObject({
      kind: 'no-hit',
      reason: 'no_match',
    });

    const controller = new AbortController();
    controller.abort();
    await expect(f.coordinator.query({
      ...shipping, queryId: 'query_synthetic_003' as QueryId,
      signal: controller.signal,
    })).resolves.toMatchObject({
      kind: 'failure',
      failureCode: 'QUERY_CANCELLED',
      retryable: true,
    });

    const broken = fixture({
      contentQuery: vi.fn(async () => { throw new Error('private ranking failure'); }),
    });
    await expect(broken.coordinator.query(shipping)).resolves.toEqual({
      kind: 'failure',
      queryId,
      failureCode: 'PIPELINE_FAILED',
      retryable: true,
      message: '查询暂不可用，请重试',
    });
  });

  it('ignores a content result that arrives after cancellation', async () => {
    let start!: () => void;
    let finish!: (result: Awaited<ReturnType<ContentPipeline['query']>>) => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const f = fixture({
      contentQuery: vi.fn(() => new Promise((resolve) => {
        finish = resolve;
        start();
      })),
    });
    const controller = new AbortController();
    const pending = f.coordinator.query({ ...shipping, signal: controller.signal });
    await started;
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      kind: 'failure',
      failureCode: 'QUERY_CANCELLED',
    });
    finish({
      ok: true,
      content: {
        kind: 'content',
        queryId,
        releaseId,
        candidates: [{
          candidateId: 'late',
          title: 'late',
          body: 'late',
          copyHandle: 'copy:late',
          rank: 1,
        }],
      },
    });
    await expect(pending).resolves.toMatchObject({ kind: 'failure', failureCode: 'QUERY_CANCELLED' });
  });

  it('owns discriminated ordinary/SOP dispatch without changing the outward union', async () => {
    const flow: SopFlow = {
      sopId: 'sop_synthetic_001',
      title: '合成流程',
      entryStepId: 'step_1',
      steps: [{ stepId: 'step_1', kind: 'terminal', sequence: 1, text: '合成步骤', media: [] }],
      branches: [],
    };
    const sopQuery = vi.fn(async () => ({
      kind: 'sop' as const,
      queryId,
      releaseId,
      flow,
    }));
    const f = fixture({
      sop: { matches: (text) => text.includes('过敏'), query: sopQuery },
    });

    await expect(f.coordinator.query({
      queryId,
      text: '合成过敏售后怎么处理',
      route: 'auto',
    })).resolves.toMatchObject({ kind: 'sop', releaseId, flow: { sopId: 'sop_synthetic_001' } });
    expect(sopQuery).toHaveBeenCalledOnce();
    expect(f.query).not.toHaveBeenCalled();

    await expect(f.coordinator.query({
      ...shipping, queryId: 'query_synthetic_002' as QueryId,
    })).resolves.toMatchObject({ kind: 'content' });
    expect(f.query).toHaveBeenCalledOnce();
  });

  it('records query, release, candidate IDs, ranks, and outcomes without question or answer text', async () => {
    const f = fixture();
    await f.coordinator.query(shipping);
    await f.coordinator.query({
      queryId: 'query_synthetic_002' as QueryId,
      text: '另一个不应记录的原始问句',
      route: 'content',
    });

    expect(f.telemetry).toEqual([
      {
        queryId,
        releaseId,
        outcomeKind: 'content',
        failureCode: null,
        candidates: [
          { candidateId: 'script_synthetic_001', rank: 1 },
          { candidateId: 'script_synthetic_002', rank: 2 },
          { candidateId: 'script_synthetic_003', rank: 3 },
        ],
      },
      {
        queryId: 'query_synthetic_002',
        releaseId,
        outcomeKind: 'no-hit',
        failureCode: null,
        candidates: [],
      },
    ]);
    expect(JSON.stringify(f.telemetry)).not.toContain('合成发货时效');
    expect(JSON.stringify(f.telemetry)).not.toContain('合成发货原文');
    expect(JSON.stringify(f.telemetry)).not.toContain('什么时候发货');
  });

  it('runs enrichment after the coordinator response with an independent frozen snapshot', async () => {
    const scheduled: Array<() => void> = [];
    let runReturned = false;
    const received: Array<Parameters<BoundedEnrichment['run']>[0]> = [];
    const run: BoundedEnrichment['run'] = async (input) => {
      const until = Date.now() + 20;
      while (Date.now() < until) {
        // Synchronous model work must not run before the deterministic result.
      }
      received.push(input);
      runReturned = true;
    };
    const pipeline = new ContentPipeline({
      now: () => new Date(now),
      enrichment: { deadlineMs: 100, run },
      schedule: (callback) => { scheduled.push(callback); },
    });
    pipeline.activate(snapshot(), [candidate(1), candidate(2), candidate(3)]);
    const coordinator = new QueryCoordinator({
      access: { evaluate: async () => access() },
      releases: createReleaseStore(async () => snapshot()),
      content: pipeline,
      now: () => new Date(now),
    });

    const result = await coordinator.query(shipping);

    expect(result.kind).toBe('content');
    expect(runReturned).toBe(false);
    expect(scheduled).toHaveLength(1);
    scheduled.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(runReturned).toBe(true);
    const enriched = received[0];
    if (enriched === undefined || result.kind !== 'content') throw new Error('enrichment did not run');
    expect(enriched.deterministic).not.toBe(result);
    expect(Object.isFrozen(enriched.deterministic)).toBe(true);
    expect(Object.isFrozen(enriched.deterministic.candidates)).toBe(true);
    expect(Object.isFrozen(enriched.deterministic.candidates[0])).toBe(true);
    expect(() => {
      (enriched.deterministic.candidates[0] as { body: string }).body = 'mutated by enrichment';
    }).toThrow(TypeError);
    expect(result.candidates[0]?.body).toBe('合成发货原文 1');
  });
});
