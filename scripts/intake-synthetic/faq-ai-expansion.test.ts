import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createTemplate } from '../../packages/content-intake/dist/workbook.js';
import { parseContractSchema, type components } from '../../packages/contracts/dist/index.js';
import { createIntakeSyntheticHost } from '../../apps/api/tests/support/intake-synthetic-host.ts';

type Check = components['schemas']['IntakeQualityCheck'];
type Phase = 'initial' | 'expanded';

test('expanded FAQ AI review preserves the initial judgments across sample pages', { timeout: 90_000 }, async () => {
  const host = await createIntakeSyntheticHost({ profile: 'purpose-runtime', includeFaqAi: true });
  try {
    assert.ok(host.faqAiRunnerCredentialFile);
    const runner = readFileSync(host.faqAiRunnerCredentialFile, 'utf8');
    const post = (route: string, data: unknown, ai = false) => host.requestAs('enabler', route, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(ai ? { 'x-faq-ai-runner': runner } : {}) },
      body: JSON.stringify(data),
    });
    async function json(response: Response) {
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify({ status: response.status, error: value.error }));
      return value;
    }

    const population = 501;
    const rows = Array.from({ length: population }, (_, i) =>
      [`faq-${i}`, `抽样合成问题 ${i}`, `合成答案 ${i}`, '', '', '合成类别', '', '启用', '', '', '', '', '', '', 'false']);
    const bytes = await createTemplate({ sourceId: 'source-a', brandId: 'brand-a', scope: 'shop-a',
      domain: 'product', sheet: 'FAQ', templateVersion: 'faq-p1.1' }, rows);
    const form = new FormData();
    form.set('operationId', 'ai-expansion-upload');
    form.set('file', new Blob([new Uint8Array(bytes)], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }), 'synthetic-expansion.xlsx');
    const object = parseContractSchema('IntakeObject', await json(await host.requestAs('enabler',
      '/v1/intake/sources/source-a/objects', { method: 'POST', body: form })));
    const edit = await json(await post('/dev/intake/faq-ai/edits', { runId: 'ai-expansion-edit',
      priorKey: host.candidate.key, sourceId: 'source-a', sourceVersion: 1, baseReleaseId: 'rel_native_base',
      objectId: object.objectId, objectSha256: object.sha256 }, true));
    const key = parseContractSchema('IntakeCandidateKey', edit.key);
    const path = `/v1/intake/candidates/${key.candidateId}/versions/${key.version}`;
    await json(await post(`${path}/quality/freeze`, { key, operationId: 'ai-expansion-freeze' }));
    const readHuman = async () => parseContractSchema('IntakeQualityStatus',
      await json(await host.requestAs('enabler', `${path}/quality?digest=${key.digest}`)));
    const status = await readHuman();
    assert.equal(status.plan.ordinaryCount, population);
    async function sample(phase: Phase) {
      const result: Check[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ digest: key.digest, viewHash: status.viewHash, phase, limit: '100' });
        if (cursor) query.set('cursor', cursor);
        const page = parseContractSchema('IntakeQualitySamplePage',
          await json(await host.requestAs('enabler', `${path}/quality/samples?${query}`)));
        assert.equal(page.selectionManifestHash, status.plan.selectionManifestHash);
        for (const { scriptId, contentHash } of page.items) result.push({ scriptId, contentHash, defect: false, reason: '' });
        cursor = page.nextCursor;
      } while (cursor);
      return result;
    }
    const submit = (phase: Phase, checks: Check[]) => post('/dev/intake/faq-ai/reviews', {
      runId: `ai-expansion-${phase}`, key, phase, selectionManifestHash: status.plan.selectionManifestHash, checks,
    }, true);
    const initial = await sample('initial');
    assert.equal(initial.length, 100);
    const flaggedIds = new Set(initial.slice(0, 3).map(check => check.scriptId));
    const findings = (checks: Check[]) => checks.map(check => flaggedIds.has(check.scriptId)
      ? { ...check, defect: true, reason: '合成样本需修订' } : check);
    assert.equal((await json(await submit('initial', findings(initial)))).state, 'expansion_required');
    const expanded = await sample('expanded');
    assert.equal(expanded.length, 151);
    assert.equal(new Set(expanded.map(r => r.scriptId)).size, expanded.length);
    assert.equal(expanded.filter(r => flaggedIds.has(r.scriptId)).length, flaggedIds.size);
    assert.equal((await submit('expanded', expanded)).status, 400);
    const final = await json(await submit('expanded', findings(expanded)));
    assert.equal(final.state, 'revision_required');
    const record = await json(await host.requestAs('enabler',
      `/dev/intake/faq-ai/evidence/${key.candidateId}/${key.version}?digest=${key.digest}`));
    assert.equal(record.review.rounds.length, 2);
    assert.deepEqual(record.review.rounds[0].checks, findings(initial));
    assert.deepEqual(record.review.rounds[1].checks, findings(expanded));
    assert.equal(record.review.state, final.state);
    assert.equal((await readHuman()).rounds.length, 0);
    assert.equal((await host.status()).publications, 0);
  } finally {
    await host.close();
  }
});
