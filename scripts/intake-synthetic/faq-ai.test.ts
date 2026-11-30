import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { parseContractSchema, type components } from '../../packages/contracts/dist/index.js';
import type { Pg15Harness } from '../../packages/database/dist/testkit/index.js';
import { readIssueReport } from '../../packages/content-intake/tests/fixtures.ts';
import { createIntakeSyntheticHost, createIntakeSyntheticWorkbook,
  type DesktopSyntheticIdentity } from '../../apps/api/tests/support/intake-synthetic-host.ts';

type Key = components['schemas']['IntakeCandidateKey'];
type Admin = Awaited<ReturnType<Pg15Harness['connect']>>;
const prefix = '/dev/intake/faq-ai';
const pathFor = (key: Key) => `/v1/intake/candidates/${key.candidateId}/versions/${key.version}`;
const evidencePath = (key: Key) => `${prefix}/evidence/${key.candidateId}/${key.version}?digest=${key.digest}`;
const checkSet = (page: components['schemas']['IntakeQualitySamplePage']) =>
  page.items.map(({ scriptId, contentHash }) => ({ scriptId, contentHash, defect: false, reason: '' }));

async function json(response: Response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test('FAQ AI dev HTTP records an attributed revision and frozen quality findings on PG15', { timeout: 120_000 }, async () => {
  let admin: Admin | undefined;
  const host = await createIntakeSyntheticHost({ profile: 'purpose-runtime', includeFaqAi: true,
    configureDatabase: async client => { admin = client; } });
  const credentialFile = host.faqAiRunnerCredentialFile;
  try {
    assert.ok(admin);
    assert.ok(credentialFile);
    assert.equal(statSync(credentialFile).mode & 0o777, 0o600);
    const token = readFileSync(credentialFile, 'utf8');
    const post = (user: DesktopSyntheticIdentity, url: string, body: unknown, runner?: string) =>
      host.requestAs(user, url, { method: 'POST', headers: { 'content-type': 'application/json',
        ...(runner ? { 'x-faq-ai-runner': runner } : {}) }, body: JSON.stringify(body) });
    const upload = async (user: DesktopSyntheticIdentity, operationId: string, options: Parameters<typeof createIntakeSyntheticWorkbook>[0]) => {
      const workbook = await createIntakeSyntheticWorkbook(options);
      const form = new FormData();
      form.set('operationId', operationId);
      form.set('file', new Blob([new Uint8Array(workbook)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }), 'synthetic-ai-faq.xlsx');
      return parseContractSchema('IntakeObject', await json(await host.requestAs(user, '/v1/intake/sources/source-a/objects',
        { method: 'POST', body: form }), 201));
    };
    const samples = async (key: Key, operationId: string) => {
      const url = pathFor(key);
      await json(await post('reviewer', `${url}/quality/freeze`, { operationId, key }));
      const status = parseContractSchema('IntakeQualityStatus', await json(await host.requestAs('reviewer', `${url}/quality?digest=${key.digest}`)));
      const args = new URLSearchParams({ digest: key.digest, viewHash: status.viewHash, phase: 'initial', limit: '100' });
      const page = parseContractSchema('IntakeQualitySamplePage', await json(await host.requestAs('reviewer', `${url}/quality/samples?${args}`)));
      assert.equal(page.nextCursor, null);
      return page;
    };

    const uploadOne = await upload('reviewer', 'qa-ai-upload-1', { answerSuffix: '\n合成 AI 改稿第一轮。' });
    const first = { runId: 'qa-ai-edit-run-1', priorKey: host.candidate.key, sourceId: 'source-a', sourceVersion: 1,
      baseReleaseId: 'rel_native_base', objectId: uploadOne.objectId, objectSha256: uploadOne.sha256 };
    const editUrl = `${prefix}/edits`;
    assert.equal((await fetch(host.apiOrigin + editUrl, { method: 'POST', headers: { 'x-faq-ai-runner': token } })).status, 401);
    assert.equal((await post('reviewer', editUrl, first)).status, 404);
    assert.equal((await post('agent', editUrl, first, token)).status, 404);
    await admin.query("UPDATE intake_faq_ai.runners SET source_id='source-b'");
    assert.equal((await post('reviewer', editUrl, first, token)).status, 404);
    await admin.query("UPDATE intake_faq_ai.runners SET source_id='source-a'");
    assert.equal((await post('reviewer', editUrl, { ...first, objectSha256: 'f'.repeat(64) }, token)).status, 409);
    assert.equal((await post('reviewer', editUrl, { ...first, sourceVersion: 2 }, token)).status, 409);
    const edit = await json(await post('reviewer', editUrl, first, token));
    assert.equal(edit.state, 'validated');
    assert.equal(edit.reportObjectId, null);
    const key = parseContractSchema('IntakeCandidateKey', edit.key);
    assert.equal(key.version, host.candidate.key.version + 1);
    assert.notEqual(key.digest, host.candidate.key.digest);
    assert.deepEqual(await json(await post('reviewer', editUrl, first, token)), edit);
    const secondModel = randomBytes(32).toString('base64url');
    await admin.query(`INSERT INTO intake_faq_ai.runners
      SELECT identity_id,tenant_id,app_id,source_id,'synthetic-faq-model-v2',$1,can_edit,can_review,valid_until
      FROM intake_faq_ai.runners`, [createHash('sha256').update(secondModel).digest('hex')]);
    assert.equal((await json(await post('reviewer', editUrl, first, secondModel), 409)).error.details.reason, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await post('enabler', editUrl, first, token)).status, 409);
    assert.equal((await post('reviewer', editUrl, { ...first, objectSha256: 'f'.repeat(64) }, token)).status, 409);
    const audit = await json(await host.requestAs('reviewer', evidencePath(key)));
    assert.equal(audit.current, true);
    assert.deepEqual(audit.edit.humanContributors, ['enabler']);
    assert.equal(audit.edit.run.operator.principalId, 'reviewer');
    assert.equal(audit.edit.run.identityId, 'synthetic-faq-ai');
    assert.equal(audit.edit.run.modelId, 'synthetic-faq-model-v1');
    assert.equal(audit.edit.objectSha256, uploadOne.sha256);
    assert.deepEqual(audit.edit.priorKey, host.candidate.key);
    assert.equal((await host.requestAs('agent', evidencePath(key))).status, 404);

    const page = await samples(key, 'qa-ai-freeze-1');
    assert.equal(page.items.length, 3);
    assert.ok(page.items.every(item => item.entry.answerText.includes('合成 AI 改稿第一轮。')));
    const reviewUrl = `${prefix}/reviews`;
    const request = { runId: 'qa-ai-quality-run-1', key, phase: 'initial',
      selectionManifestHash: page.selectionManifestHash, checks: checkSet(page) };
    assert.equal((await post('enabler', reviewUrl, { ...request, selectionManifestHash: 'f'.repeat(64) }, token)).status, 400);
    assert.equal((await post('enabler', reviewUrl, { ...request, checks: [...request.checks].reverse() }, token)).status, 400);
    assert.equal((await post('enabler', reviewUrl, { ...request, checks: request.checks.slice(1) }, token)).status, 400);
    assert.equal((await post('enabler', reviewUrl, { ...request, key: { ...key, digest: 'f'.repeat(64) } }, token)).status, 409);
    const review = await json(await post('enabler', reviewUrl, request, token));
    assert.equal(review.state, 'passed');
    assert.deepEqual(await json(await post('enabler', reviewUrl, request, token)), review);
    assert.equal((await post('enabler', reviewUrl, { ...request, checks: request.checks.map(check => ({ ...check, reason: '已改变' })) }, token)).status, 409);
    const evidence = await json(await host.requestAs('reviewer', evidencePath(key)));
    assert.equal(evidence.review.state, 'passed');
    assert.equal(evidence.humanQualityState, 'initial_required');
    assert.equal(evidence.review.rounds[0].run.operator.principalId, 'enabler');
    assert.deepEqual(evidence.review.rounds[0].checks, request.checks);
    const url = pathFor(key);
    const old = parseContractSchema('IntakeQualityStatus', await json(await host.requestAs('reviewer', `${url}/quality?digest=${key.digest}`)));
    assert.equal(old.state, 'initial_required');
    assert.equal(old.rounds.length, 0);

    await json(await post('enabler', `${url}/source-confirmation`, { operationId: 'qa-ai-source-1', key, expectedEvidenceVersion: 0,
      confirmedVersionKind: 'opaque', confirmedVersionValue: 'qa-ai-test-export', acquisition: 'controlled-synthetic-export',
      objectSha256: uploadOne.sha256, reason: '合成来源确认' }));
    const publish = { operationId: 'qa-ai-legacy-publish', key, baseReleaseId: 'rel_native_base', sourceEvidenceVersion: 1,
      confirmed: true, title: '合成旧接口发布', summary: '断言新旧审核状态隔离' };
    assert.equal((await post('enabler', `${url}/publish`, publish)).status, 409);
    await json(await post('enabler', `${url}/quality/checks`, { operationId: 'qa-ai-real-human-checks', key, phase: 'initial', checks: request.checks }));
    const withHuman = await json(await host.requestAs('reviewer', evidencePath(key)));
    assert.equal(withHuman.humanQualityState, 'passed');
    assert.equal(withHuman.review.rounds.length, 1);
    assert.equal((await post('enabler', `${url}/publish`, { ...publish, operationId: 'qa-ai-held-legacy-publish' })).status, 409);

    const uploadTwo = await upload('enabler', 'qa-ai-upload-2', { answerSuffix: '\n合成 AI 改稿第二轮。', riskNote: '合成关键风险说明' });
    const second = { ...first, runId: 'qa-ai-edit-run-2', priorKey: key, objectId: uploadTwo.objectId, objectSha256: uploadTwo.sha256 };
    const laterEdit = await json(await post('enabler', editUrl, second, token));
    const critical = parseContractSchema('IntakeCandidateKey', laterEdit.key);
    const criticalEvidence = await json(await host.requestAs('reviewer', evidencePath(critical)));
    assert.deepEqual(criticalEvidence.edit.humanContributors, ['enabler']);
    assert.equal(criticalEvidence.edit.run.operator.principalId, 'enabler');
    assert.deepEqual(criticalEvidence.edit.priorKey, key);
    assert.deepEqual(criticalEvidence.review, { state: 'not_applicable', rounds: [] });
    assert.equal(criticalEvidence.humanQualityState, 'not_frozen');
    const criticalPage = await samples(critical, 'qa-ai-freeze-critical');
    const criticalReview = { ...request, runId: 'qa-ai-quality-critical', key: critical,
      selectionManifestHash: criticalPage.selectionManifestHash, checks: checkSet(criticalPage) };
    assert.equal((await json(await post('reviewer', reviewUrl, criticalReview, token), 409)).error.details.reason, 'HUMAN_REVIEW_REQUIRED');
    const criticalChecks = { operationId: 'qa-ai-critical-human-checks', key: critical, phase: 'initial', checks: criticalReview.checks };
    assert.equal((await json(await post('enabler', `${pathFor(critical)}/quality/checks`, criticalChecks), 409)).error.details.reason, 'HUMAN_REVIEW_REQUIRED');
    assert.equal((await json(await post('reviewer', `${pathFor(critical)}/quality/checks`, criticalChecks))).state, 'passed');
    const criticalReadback = await json(await host.requestAs('reviewer', evidencePath(critical)));
    assert.equal(criticalReadback.humanQualityState, 'passed');
    assert.equal(criticalReadback.review.state, 'not_applicable');
    const uploadThree = await upload('enabler', 'qa-ai-upload-3', { answerSuffix: '\n合成 AI 试图移除风险说明。' });
    const downgrade = { ...first, runId: 'qa-ai-edit-downgrade', priorKey: critical, objectId: uploadThree.objectId, objectSha256: uploadThree.sha256 };
    const rejectedDowngrade = await json(await post('enabler', editUrl, downgrade, token));
    assert.equal(rejectedDowngrade.state, 'failed');
    assert.equal(rejectedDowngrade.key, null);
    assert.equal((await json(await host.requestAs('reviewer', evidencePath(critical)))).current, true);
    const malformed = await upload('enabler', 'qa-ai-upload-malformed', { missingAnswer: true });
    const badEdit = { ...downgrade, runId: 'qa-ai-malformed-edit', objectId: malformed.objectId, objectSha256: malformed.sha256 };
    const failed = await json(await post('enabler', editUrl, badEdit, token));
    assert.equal(failed.state, 'failed');
    assert.equal(failed.key, null);
    assert.equal(typeof failed.reportObjectId, 'string');
    assert.deepEqual(await json(await post('enabler', editUrl, badEdit, token)), failed);
    const originalJob = parseContractSchema('IntakeParseJob', await json(await host.requestAs('enabler', `/v1/intake/parse-jobs/${failed.jobId}`)));
    assert.equal(originalJob.state, 'failed');
    assert.equal(originalJob.reportObjectId, failed.reportObjectId);
    const report = await host.requestAs('enabler', `/v1/intake/parse-jobs/${failed.jobId}/report`);
    assert.equal(report.status, 200);
    const reportRows = await readIssueReport(Buffer.from(await report.arrayBuffer()));
    assert.ok(reportRows.slice(1).some(row => row[0] === 'FAQ' && row[1] === '3' && row[2] === 'C' && row[3] === 'REQUIRED'));
    const historical = await json(await host.requestAs('reviewer', evidencePath(key)));
    assert.equal(historical.current, false);
    assert.deepEqual(historical.review, evidence.review);
    assert.equal((await post('enabler', reviewUrl, { ...request, runId: 'qa-ai-stale-review' }, token)).status, 409);
    await admin.query("UPDATE intake_faq_ai.runners SET valid_until=clock_timestamp()-interval '1 second'");
    assert.equal((await post('enabler', reviewUrl, request, token)).status, 404);
    await assert.rejects(admin.query("UPDATE intake_faq_ai.runs SET model_id='forged'"), { code: 'ZA003' });
    const counts = (await admin.query(`SELECT (SELECT count(*)::integer FROM intake_faq_ai.runs) AS runs,
      (SELECT count(*)::integer FROM intake_faq_ai.edits) AS edits,
      (SELECT count(*)::integer FROM intake_faq_ai.edit_results) AS results,
      (SELECT count(*)::integer FROM intake_faq_ai.reviews) AS reviews,
      (SELECT count(*)::integer FROM content_intake.quality_rounds) AS human`)).rows[0];
    assert.deepEqual(counts, { runs: 5, edits: 4, results: 2, reviews: 1, human: 2 });
    const { publications, currentReleaseId } = await host.status();
    assert.equal(publications, 0);
    assert.equal(currentReleaseId, 'rel_native_base');
    console.info(JSON.stringify({ status: 'PASS', profile: 'synthetic-faq-ai', postgres: 15, edit, review, evidence,
      critical: { key: critical, aiRejected: true, independentHumanPassed: true }, criticalEvidence: criticalReadback, failedEdit: failed, counts, currentReleaseId, publications }));
  } finally {
    await host.close();
    if (credentialFile) assert.equal(existsSync(credentialFile), false);
  }
});

test('the existing synthetic profile does not install or register FAQ AI', { timeout: 60_000 }, async () => {
  let admin: Admin | undefined;
  const host = await createIntakeSyntheticHost({ prepareCandidate: false, profile: 'purpose-runtime',
    configureDatabase: async client => { admin = client; } });
  try {
    assert.ok(admin);
    assert.equal(host.faqAiRunnerCredentialFile, null);
    assert.equal((await admin.query("SELECT to_regnamespace('intake_faq_ai') AS namespace")).rows[0].namespace, null);
    for (const route of [prefix, '/v1/intake/faq-ai']) {
      assert.equal((await fetch(host.apiOrigin + route + '/reviews', { method: 'POST' })).status, 404);
    }
  } finally {
    await host.close();
  }
});
