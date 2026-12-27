import { describe, expect, it, vi } from 'vitest';
import { parseContractSchema } from '@customer-agent/contracts';
import { createApiApp } from '../../src/app.js';
import { createMockAccessEvaluator } from '../../src/access/evaluator.js';
import { createEventRepository } from '../../src/event-repository.js';
import {
  createApiQueryRuntime,
  type QueryObservation,
} from '../../src/integration/query-runtime.js';
import type { LoadedQueryRelease } from '../../src/integration/release.js';
import type { OperationFailureReason } from '../../src/operation-result.js';
import { SopPipeline } from '../../src/query/sop-pipeline.js';
import { config, repository } from './app-fixtures.js';
import { loaded, releaseId, sopProjection } from './query-release.js';

function eventPool() {
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    if (sql.includes('idempotency_request_hash_version')) return { rows: [{ version: null }] };
    if (sql.includes('idempotency_lookup')) return { rows: [{ action: 'miss' }] };
    if (sql.includes('idempotency_claim')) return { rows: [{ action: 'proceed', lease_version: 1 }] };
    return { rows: [] };
  };
  return {
    pool: { connect: async () => ({ query, release: () => undefined }) },
    statements,
  };
}

async function coordinatedApp(release: LoadedQueryRelease) {
  const routeClock = () => new Date('2026-11-05T00:30:00.000Z');
  const now = release.snapshot.sop.state === 'ready'
    ? () => new Date('2099-01-01T00:00:00.000Z')
    : routeClock;
  const observations: QueryObservation[] = [];
  const runtime = createApiQueryRuntime({
    loader: async () => release,
    access: createMockAccessEvaluator(now),
    now,
    observer: { record: (observation) => observations.push(observation) },
  });
  await runtime.initialize();
  const events = eventPool();
  const eventRepository = createEventRepository(events.pool as never, 'int_api_http_test');
  const app = createApiApp({
    config: config('0.3.0-int-api-http-test'),
    repository: repository(),
    accessEvaluator: createMockAccessEvaluator(routeClock),
    queryRuntime: runtime,
    searchDependencies: {
      operation: {
        execute: (request) => eventRepository.executeSearch(request, () => runtime.search(request)),
      },
      logHash: { version: 'hmac-log-v1', key: 'synthetic-search-route-key-000001' },
      idempotencyHmac: {
        currentVersion: 'hmac-idempotency-v1',
        keys: { 'hmac-idempotency-v1': 'synthetic-idempotency-route-key-0001' },
      },
    },
  });
  function search(text: string, queryId = '4d690ef7-a98d-4a56-a9c4-92ae4c52168f') {
    return app.inject({
      method: 'POST', url: '/v1/search',
      headers: { 'x-mock-user': 'usr_synthetic_agent', 'x-mock-role': 'agent' },
      payload: {
        query_id: queryId, query_text: text, parent_query_id: null, interaction_reason: 'original',
        collection_mode: 'synthetic', detected_platform: 'qianniu', platform: 'qianniu',
        platform_source: 'foreground_process', product_context_type: null, product_context_ref: null, top_k: 3,
      },
    });
  }
  return { app, events, search, observations };
}

describe('coordinated /v1/search composition', () => {
  it('keeps the HTTP contract and records the event through the existing transaction owner', async () => {
    const { app, events, search, observations } = await coordinatedApp(loaded());
    const response = await search('什么时候发货').finally(() => app.close());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      hit_status: 'hit',
      release_id: releaseId,
      telemetry_status: 'recorded',
      candidates: [{
        rank: 1,
        script_id: 'shipping',
        answer_text: '合成回答：今天发货。',
      }],
    });
    expect(events.statements.some((sql) => sql.includes('INSERT INTO public.query_events'))).toBe(true);
    expect(events.statements.some((sql) => sql.includes('WITH scoped AS MATERIALIZED'))).toBe(false);
    expect(observations).toHaveLength(1);
    expect(JSON.stringify(observations[0])).not.toContain('什么时候发货');
  });
});

describe('coordinated /v1/search SOP failure contract', () => {
  const rankedSop = () => loaded(sopProjection(['allergy', 'acne', 'quality-after-sale', 'minor-error-broken', 'tax']));

  async function requestSop(release: LoadedQueryRelease) {
    const { app, events, search } = await coordinatedApp(release);
    try {
      return { response: await search('过敏流程'), events };
    } finally {
      await app.close();
    }
  }

  function expectSopFailure(
    result: Awaited<ReturnType<typeof requestSop>>,
    sopReason: OperationFailureReason,
  ): void {
    expect(result.response.statusCode).toBe(503);
    expect(result.response.headers['retry-after']).toBe('1');
    const body = result.response.json();
    expect(body).toEqual({
      error: {
        code: 'OVERLOADED',
        message: '服务暂不可用',
        details: {
          reason: 'SOURCE_GATE_NOT_READY',
          retry_after_sec: 1,
          sop_reason: sopReason,
        },
      },
    });
    expect(parseContractSchema('OverloadedErrorEnvelope', body)).toEqual(body);
    expect(result.response.body).not.toContain('candidates');
    expect(result.events.statements.some((sql) => sql.includes('INSERT INTO public.query_events'))).toBe(false);
    expect(result.events.statements.some((sql) => sql.includes('candidate_impressions'))).toBe(false);
  }

  it('keeps explicit SOP search fail-closed while the same FAQ search operation is available', async () => {
    const { app, events, search } = await coordinatedApp(loaded(sopProjection(null)));
    try {
      const faq = await search('什么时候发货');
      expect(faq.statusCode).toBe(200);
      expect(faq.json()).toMatchObject({ hit_status: 'hit', telemetry_status: 'recorded' });
      const recorded = events.statements.filter((sql) => sql.includes('INSERT INTO public.query_events')).length;
      expect(recorded).toBeGreaterThan(0);
      const sop = await search('过敏流程', 'b33069ba-03fb-48a1-bec6-e89219def340');
      expect(sop.statusCode).toBe(503);
      expect(sop.json()).toMatchObject({ error: { details: { reason: 'SOURCE_GATE_NOT_READY', sop_reason: 'SOP_SEVERITY_ORDER_REQUIRED' } } });
      expect(sop.body).not.toContain('candidates');
      expect(events.statements.filter((sql) => sql.includes('INSERT INTO public.query_events')).length).toBe(recorded);
    } finally {
      await app.close();
    }
  });

  it('distinguishes a ready SOP release whose pipeline is missing', async () => {
    expectSopFailure(await requestSop(loaded(null, true)), 'SOP_UNAVAILABLE');
  });

  it('preserves the missing severity-order gate', async () => {
    expectSopFailure(await requestSop(loaded(sopProjection(null))), 'SOP_SEVERITY_ORDER_REQUIRED');
  });

  it('preserves the unresolved Gate-B node reason', async () => {
    const query = vi.spyOn(SopPipeline.prototype, 'query').mockImplementation((input) => ({
      kind: 'failure',
      queryId: input.queryId as never,
      failureCode: 'SOP_GATE_B_UNRESOLVED',
      retryable: false,
      message: 'SOP Gate B is unresolved',
    }));
    try {
      expectSopFailure(await requestSop(rankedSop()), 'SOP_GATE_B_UNRESOLVED');
    } finally {
      query.mockRestore();
    }
  });

  it('reports a valid SOP flow as unavailable through the ordinary SearchResponse', async () => {
    expectSopFailure(await requestSop(rankedSop()), 'SOP_FLOW_CONTRACT_UNAVAILABLE');
  });
});
