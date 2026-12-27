import { describe, expect, it, vi } from 'vitest';
import { createEventRepository } from '../src/event-repository.js';
import type { PreparedAdoptionOperation } from '../src/event-repository.js';
import type { PreparedSearchOperation } from '../src/search-routes.js';

const NO_HIT_CONTEXT = Object.freeze({
  release_id: 'rel_synthetic_repository_test',
  source_binding_hash: 'b'.repeat(64),
  rank: null,
  script_id: null,
  script_version: null,
  content_hash: null,
  title: null,
  category: null,
  answer_text: null,
  platform_scope: null,
  product_scope_type: null,
  product_scope_refs: null,
  effective_from: null,
  effective_to: null,
  intent_taxonomy_version: null,
  intent_id: null,
  risk_level: null,
  risk_categories: null,
  has_conflict: null,
  placeholder_keys: null,
});

function searchRequest(): PreparedSearchOperation {
  return Object.freeze({
    actor: {
      user_id: 'usr_synthetic_repository_test',
      role: 'agent' as const,
      auth_mode: 'mock' as const,
    },
    queryId: '20000000-0000-4000-8000-000000000001',
    parentQueryId: null,
    interactionReason: 'original',
    collectionMode: 'synthetic',
    detectedPlatform: 'qianniu',
    platformSource: 'manual',
    search: {
      normalizedQuery: '合成查询',
      platform: 'qianniu',
      productContextType: null,
      productContextRef: null,
      topK: 3,
    },
    redactionPolicyVersion: 'redaction-synthetic-v1',
    queryTextRedacted: '合成查询',
    retainQueryText: true,
    queryHash: 'a'.repeat(64),
    queryHashKeyVersion: 'hmac-log-v1',
    productContextRefHash: null,
    requestHashes: {
      currentVersion: 'hmac-idempotency-v1',
      hashes: { 'hmac-idempotency-v1': 'c'.repeat(64) },
    },
    sourceDenial: {
      denialKey: `sda_${'d'.repeat(64)}`,
      actorSubjectHash: 'e'.repeat(64),
      hashKeyVersion: 'hmac-log-v1',
      diagnosticId: `diag_${'f'.repeat(32)}`,
    },
  } satisfies PreparedSearchOperation);
}

function scriptedPool(options: Readonly<{
  failAt: 'telemetry' | 'commit' | 'none' | 'lookup' | 'lease';
  rollbackFails?: boolean;
}>) {
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (sql === 'ROLLBACK') {
      if (options.rollbackFails) throw Object.assign(new Error('synthetic rollback failure'), { code: '08006' });
      return { rows: [] };
    }
    if (sql === 'COMMIT') {
      if (options.failAt === 'commit') {
        throw Object.assign(new Error('synthetic ambiguous commit'), { code: '08006' });
      }
      return { rows: [] };
    }
    if (sql.includes('idempotency_request_hash_version')) return { rows: [{ version: null }] };
    if (sql.includes('idempotency_lookup')) {
      return { rows: options.failAt === 'lookup' ? [{ action: 'proceed', lease_version: '901' }] : [{ action: 'miss' }] };
    }
    if (sql.includes('idempotency_claim')) {
      return { rows: [{ action: 'proceed', lease_version: options.failAt === 'lease' ? null : '901' }] };
    }
    if (sql.includes('WITH scoped AS MATERIALIZED')) return { rows: [NO_HIT_CONTEXT] };
    if (sql.includes('INSERT INTO public.query_events')) {
      if (options.failAt === 'telemetry') {
        throw Object.assign(new Error('synthetic telemetry denial'), { code: '42501' });
      }
      return { rows: [] };
    }
    if (sql.includes('idempotency_complete')) return { rows: [] };
    return { rows: [] };
  });
  return {
    pool: { connect: async () => ({ query, release }) },
    query,
    release,
  };
}

describe('EventRepository transaction failure boundaries', () => {
  it.each(['lookup', 'lease'] as const)('rolls back before doing work on an invalid %s result', async (failAt) => {
    const scripted = scriptedPool({ failAt });
    const repository = createEventRepository(scripted.pool as never, 'instance_synthetic_test');
    const resolveSearch = vi.fn();
    await expect(repository.executeSearch(searchRequest(), resolveSearch)).resolves.toEqual({
      ok: false,
      code: 'INTERNAL',
    });
    expect(resolveSearch).not.toHaveBeenCalled();
    expect(scripted.query).toHaveBeenLastCalledWith('ROLLBACK');
  });

  it('uses the coordinated result after the idempotency claim and still records the canonical no-hit event', async () => {
    const scripted = scriptedPool({ failAt: 'none' });
    const repository = createEventRepository(scripted.pool as never, 'instance_synthetic_test');
    const resolveSearch = vi.fn(async () => ({
      ok: true as const,
      releaseId: 'rel_int_api_001',
      sourceBindingHash: 'b'.repeat(64),
      decision: 'reject' as const,
      candidates: [],
    }));

    await expect(repository.executeSearch(searchRequest(), resolveSearch)).resolves.toMatchObject({
      ok: true,
      response: {
        hit_status: 'no_hit',
        release_id: 'rel_int_api_001',
        telemetry_status: 'recorded',
      },
    });
    expect(resolveSearch).toHaveBeenCalledOnce();
    const claimIndex = scripted.query.mock.calls.findIndex(
      ([sql]) => String(sql).includes('idempotency_claim'),
    );
    const eventIndex = scripted.query.mock.calls.findIndex(
      ([sql]) => String(sql).includes('INSERT INTO public.query_events'),
    );
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(eventIndex).toBeGreaterThan(claimIndex);
    expect(scripted.query).toHaveBeenCalledWith(
      expect.stringContaining('idempotency_complete'),
      ['/v1/search', searchRequest().queryId, 'instance_synthetic_test', '901', 200, expect.any(String)],
    );
  });

  it('never labels an ambiguous COMMIT transport failure as a zero-write response', async () => {
    const scripted = scriptedPool({ failAt: 'commit' });
    const repository = createEventRepository(scripted.pool as never, 'instance_synthetic_test');

    await expect(repository.executeSearch(searchRequest())).resolves.toEqual({
      ok: false,
      code: 'OVERLOADED',
    });
    expect(scripted.release).toHaveBeenCalledWith(false);
  });

  it('returns collection_disabled only before COMMIT and destroys a client when rollback fails', async () => {
    const safeRollback = scriptedPool({ failAt: 'telemetry' });
    const safeRepository = createEventRepository(safeRollback.pool as never, 'instance_synthetic_test');
    await expect(safeRepository.executeSearch(searchRequest())).resolves.toMatchObject({
      ok: true,
      response: { telemetry_status: 'collection_disabled' },
    });
    expect(safeRollback.release).toHaveBeenCalledWith(false);

    const failedRollback = scriptedPool({ failAt: 'telemetry', rollbackFails: true });
    const failedRepository = createEventRepository(
      failedRollback.pool as never,
      'instance_synthetic_test',
    );
    await expect(failedRepository.executeSearch(searchRequest())).resolves.toMatchObject({
      ok: true,
      response: { telemetry_status: 'collection_disabled' },
    });
    expect(failedRollback.release).toHaveBeenCalledWith(true);
  });
});

describe('EventRepository iteration-task signals', () => {
  it('opens a content_gap task on recorded no-hit search', async () => {
    const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
      if (sql === 'ROLLBACK') return { rows: [] };
      if (sql === 'COMMIT') return { rows: [] };
      if (sql.includes('idempotency_request_hash_version')) return { rows: [{ version: null }] };
      if (sql.includes('idempotency_lookup')) return { rows: [{ action: 'miss' }] };
      if (sql.includes('idempotency_claim')) {
        return { rows: [{ action: 'proceed', lease_version: 1 }] };
      }
      if (sql.includes('WITH scoped AS MATERIALIZED')) return { rows: [NO_HIT_CONTEXT] };
      if (sql.includes('INSERT INTO public.query_events')) return { rows: [] };
      if (sql.includes('SELECT 1 FROM public.iteration_tasks')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO public.iteration_tasks')) return { rows: [], rowCount: 1 };
      if (sql.includes('idempotency_complete')) return { rows: [] };
      return { rows: [] };
    });
    const repository = createEventRepository({
      connect: async () => ({ query, release: vi.fn() }),
    } as never, 'instance_synthetic_test');
    await expect(repository.executeSearch(searchRequest())).resolves.toMatchObject({
      ok: true,
      response: { hit_status: 'no_hit', telemetry_status: 'recorded' },
    });
    const insert = query.mock.calls.find((call) => String(call[0]).includes('INSERT INTO public.iteration_tasks'));
    expect(insert?.[1]).toEqual(expect.arrayContaining([
      'no_hit:none:storewide:qianniu',
      ['20000000-0000-4000-8000-000000000001'],
      'content_gap',
    ]));
  });

  it('opens a ranking task when copy skips Top1', async () => {
    const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
      if (sql === 'COMMIT') return { rows: [] };
      if (sql.includes('idempotency_request_hash_version')) return { rows: [{ version: null }] };
      if (sql.includes('idempotency_lookup')) return { rows: [{ action: 'miss' }] };
      if (sql.includes('idempotency_claim')) {
        return { rows: [{ action: 'proceed', lease_version: 1 }] };
      }
      if (sql.includes('SELECT user_id FROM public.query_events')) {
        return { rows: [{ user_id: 'usr_synthetic_repository_test' }] };
      }
      if (sql.includes('SELECT 1 FROM public.adoption_events')) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT 1 FROM public.candidate_impressions')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('INSERT INTO public.adoption_events')) return { rows: [] };
      if (sql.includes('SELECT script_id FROM public.candidate_impressions')) {
        return { rows: [{ script_id: 'script-top1' }] };
      }
      if (sql.includes('SELECT 1 FROM public.iteration_tasks')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO public.iteration_tasks')) return { rows: [], rowCount: 1 };
      if (sql.includes('idempotency_complete')) return { rows: [] };
      return { rows: [] };
    });
    const adoption: PreparedAdoptionOperation = Object.freeze({
      actor: {
        user_id: 'usr_synthetic_repository_test',
        role: 'agent' as const,
        auth_mode: 'mock' as const,
      },
      idempotencyKey: 'idem-rank-2',
      requestHashes: {
        currentVersion: 'hmac-idempotency-v1',
        hashes: { 'hmac-idempotency-v1': 'c'.repeat(64) },
      },
      event: {
        query_id: '20000000-0000-4000-8000-000000000001',
        outcome: 'adopted' as const,
        chosen_rank: 2 as const,
        chosen_script_id: 'script-top2',
        push_method: 'clipboard' as const,
      },
    });
    const repository = createEventRepository({
      connect: async () => ({ query, release: vi.fn() }),
    } as never, 'instance_synthetic_test');
    await expect(repository.recordAdoption(adoption)).resolves.toMatchObject({ ok: true });
    const insert = query.mock.calls.find((call) => String(call[0]).includes('INSERT INTO public.iteration_tasks'));
    expect(insert?.[1]).toEqual(expect.arrayContaining([
      'top1_skipped:script-top1',
      'ranking',
      ['script-top1', 'script-top2'],
    ]));
  });
});
