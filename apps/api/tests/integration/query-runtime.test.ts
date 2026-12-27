import { describe, expect, it, vi } from 'vitest';
import { createMockAccessEvaluator } from '../../src/access/evaluator.js';
import {
  createApiQueryRuntime,
  type QueryObservation,
} from '../../src/integration/query-runtime.js';
import { createPostgresQueryReleaseLoader, type QueryReleaseLoader } from '../../src/integration/release.js';
import { serializeAssembledTrace, assembleTrace } from '../../src/observability/index.js';
import { loaded, releaseId, searchRequest, sopProjection } from './query-release.js';

function mockRuntime(
  loader: QueryReleaseLoader,
  record: (observation: QueryObservation) => void = () => undefined,
  now = () => new Date('2026-11-05T00:30:00.000Z'),
) {
  return createApiQueryRuntime({ loader, observer: { record }, access: createMockAccessEvaluator(now), now });
}

describe('INT-API query runtime', () => {
  it('prebuilds once, returns ordinary content, and emits a redacted trace', async () => {
    const observations: QueryObservation[] = [];
    const runtime = mockRuntime(async () => loaded(), (event) => observations.push(event));

    await expect(runtime.initialize()).resolves.toBe(true);
    await expect(runtime.search(searchRequest())).resolves.toMatchObject({
      ok: true,
      releaseId,
      sourceBindingHash: 'd'.repeat(64),
      candidates: [{ script_id: 'shipping', rank: 1 }],
    });
    await runtime.search(searchRequest());

    expect(runtime.inspect()).toMatchObject({
      activeReleaseId: releaseId,
      activationCount: 1,
      queryCount: 2,
    });
    expect(observations).toHaveLength(2);
    expect(observations[0]?.query).not.toBeNull();
    expect(observations[0]?.trace.requestId).toMatch(/^req_[a-f0-9]{32}$/u);
    expect(observations[0]?.trace.queryId).toMatch(/^qry_[a-f0-9]{72}$/u);
    const serialized = serializeAssembledTrace(assembleTrace(
      observations[0]!.query!,
      observations[0]!.stages,
    ));
    expect(serialized).not.toContain('什么时候发货');
    expect(serialized).not.toContain('合成回答');
  });

  it('fails closed on an SOP match while the business severity gate is missing', async () => {
    const runtime = mockRuntime(
      async () => loaded(sopProjection(null)), undefined, () => new Date('2099-01-01T00:00:00.000Z'),
    );

    await runtime.initialize();
    await expect(runtime.search(searchRequest('过敏流程'))).resolves.toEqual({
      ok: false,
      code: 'OVERLOADED',
      reason: 'SOP_SEVERITY_ORDER_REQUIRED',
    });
    expect(runtime.inspect().queryCount).toBe(0);
  });

  it('invalidates the active release when refresh fails and keeps telemetry failures observational', async () => {
    const loader = vi.fn()
      .mockResolvedValueOnce(loaded())
      .mockRejectedValueOnce(new Error('synthetic release read failed'));
    const runtime = mockRuntime(loader, () => { throw new Error('synthetic observer failure'); });

    await runtime.initialize();
    await expect(runtime.search(searchRequest())).resolves.toMatchObject({ ok: true });
    await expect(runtime.afterReleaseMutation()).resolves.toBe(false);
    await expect(runtime.search(searchRequest())).resolves.toEqual({
      ok: false,
      code: 'OVERLOADED',
    });
    expect(runtime.inspect().activeReleaseId).toBeNull();
  });

  it('coalesces publishes during a load and activates only the latest snapshot', async () => {
    let finish!: () => void;
    const loader = vi.fn<QueryReleaseLoader>().mockResolvedValue(loaded(sopProjection(null)));
    const reading = new Promise<void>((resolve) => { finish = resolve; });
    loader.mockImplementationOnce(async () => { await reading; return loaded(); });
    const runtime = mockRuntime(loader);
    const start = runtime.initialize();
    await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
    const changes = [runtime.afterReleaseMutation(), runtime.afterReleaseMutation()];
    finish();
    expect(await Promise.all([start, ...changes])).toEqual([true, true, true]);
    expect(runtime.inspect()).toMatchObject({ activationCount: 1, sopItemCount: 1, activating: false });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('closes idempotently and rejects work after shutdown', async () => {
    const runtime = mockRuntime(async () => loaded());
    await runtime.initialize();
    await runtime.close();
    await runtime.close();
    expect(runtime.inspect()).toMatchObject({ closed: true, activeReleaseId: null });
    await expect(runtime.search(searchRequest())).resolves.toEqual({
      ok: false,
      code: 'OVERLOADED',
    });
  });

  it('fails release activation when an intake upsert has no release_items projection', async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM public.content_current current_release')) {
        return {
          rows: [{
            release_id: 'rel_int_api_gap',
            release_seq: 1,
            published_at: '2026-11-05T00:00:00.000Z',
            source_binding_hash: 'd'.repeat(64),
          }],
        };
      }
      if (sql.includes('FROM content_intake.release_lineage lineage')) {
        return { rows: [{ present: true }] };
      }
      return { rows: [] };
    });
    const loader = createPostgresQueryReleaseLoader({
      connect: async () => ({ query, release }),
    } as never);

    await expect(loader()).rejects.toThrow('RELEASE_INDEX_ITEM_GAP');
    expect(query).toHaveBeenCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledWith(false);
  });
});
