import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { parseContractSchema, type components } from '../../packages/contracts/dist/index.js';
import { createContractRuntime } from '../../packages/contracts/dist/runtime-engine.js';
import { toRuntimeSchema } from '../../packages/contracts/scripts/generate-contracts.mjs';
import { SOURCE_CONFIRMATION_HEADER, SOURCE_DECLARATION_V1 } from '../../packages/content-intake/dist/workbook.js';
import { installFaqAiContractForSyntheticPg15 } from '../../packages/database/candidates/faq_ai/install.test-only.mjs';
import { verifyDatabaseMigrations } from '../../packages/database/dist/index.js';
import type { Pg15Harness } from '../../packages/database/dist/testkit/index.js';
import { startApi, type StartedApi } from '../../apps/api/dist/server.js';
import { createIntakeSyntheticHost, createIntakeSyntheticWorkbook, INTAKE_SYNTHETIC_FAQ,
  type DesktopSyntheticIdentity } from '../../apps/api/tests/support/intake-synthetic-host.ts';
import { verifyIngestedFaqAiContractSet } from '../customer-agent-contract-set.mjs';

type C = components['schemas'];
const baseReleaseId = 'rel_native_base';
const aiPath = '/v1/intake/faq-ai';
const pathFor = (key: C['IntakeCandidateKey']) => `/v1/intake/candidates/${key.candidateId}/versions/${key.version}`;
const mode = {
  INTAKE_FAQ_AI_MODE: 'managed-menokin-product',
  INTAKE_FAQ_AI_TENANT_ID: 'tenant-a',
  INTAKE_FAQ_AI_APP_ID: 'app-a',
  INTAKE_FAQ_AI_SOURCE_ID: 'source-a',
};
const { path: frozenContract } = verifyIngestedFaqAiContractSet();
const { components: { schemas } } = JSON.parse(readFileSync(path.join(frozenContract, 'openapi.v1.yaml'), 'utf8'));
const schemaId = 'https://test.invalid/customer-agent/frozen-faq-ai';
const wire = createContractRuntime<Record<string, unknown>>({
  id: schemaId,
  names: ['FaqAiEditReceipt', 'FaqAiReviewReceipt', 'FaqAiEvidence', 'IntakeError'],
  document: { $id: schemaId, $defs: Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [name, toRuntimeSchema(schema)]),
  ) },
});

async function reservePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  assert.ok(address && typeof address === 'object');
  return address.port;
}

for (const critical of [false, true]) test(`managed API startup publishes an AI-attributed ${critical ? 'critical' : 'routine'} FAQ using its applicable review`, {
  timeout: 120_000,
}, async () => {
  let admin: Awaited<ReturnType<Pg15Harness['connect']>> | undefined;
  let harness: Pg15Harness | undefined;
  let started: StartedApi | undefined;
  const authorization = new Map<DesktopSyntheticIdentity, string>();
  const fixture = await createIntakeSyntheticHost({ profile: 'purpose-runtime', includeLegacySearch: false,
    configureDatabase: async (client, pg) => { admin = client; harness = pg; },
    observeSyntheticRequest: (identity, headers) => {
      const token = headers.get('authorization');
      if (token) authorization.set(identity, token);
    },
  });
  try {
    assert.ok(admin && harness);
    for (const identity of ['enabler', 'reviewer', 'agent'] as const) {
      assert.equal((await fixture.requestAs(identity, '/v1/auth/me')).status, 200);
      assert.match(authorization.get(identity) ?? '', /^Bearer \S+$/u);
    }
    await admin.query(`CREATE ROLE stack_runtime LOGIN; GRANT app_runtime TO stack_runtime;
      CREATE ROLE stack_content_admin LOGIN; GRANT app_content_admin TO stack_content_admin`);
    const databasePort = (await admin.query<{ port: string }>('SHOW port')).rows[0]!.port;
    const database = (await admin.query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name;
    const connect = (user: string) => `postgresql://${user}@localhost/${database}?${new URLSearchParams({
      host: path.join(fixture.root, 'socket'), port: databasePort,
    })}`;
    const environment = {
      CUSTOMER_AGENT_PROFILE: 'production', AUTH_MODE: 'feishu', AUTH_SESSION_MODE: 'product',
      CUSTOMER_AGENT_QUERY_MODE: 'intake-compat', CUSTOMER_AGENT_API_PORT: String(await reservePort()),
      FEISHU_APP_ID: 'cli_aaaaaaaaaaaaaaaa', FEISHU_APP_SECRET: 'synthetic-faq-proof-feishu-secret',
      FEISHU_REDIRECT_URI: 'https://oauth.test.invalid/v1/auth/callback',
      SYNTHETIC_IDENTITY_PROVIDER_ORIGIN: fixture.identityOrigin,
      DATABASE_URL: connect('stack_runtime'), CONTENT_ADMIN_DATABASE_URL: connect('stack_content_admin'),
      AUTH_DATABASE_URL: connect('stack_backend_auth'), INTAKE_BUSINESS_DATABASE_URL: connect('synthetic_business'),
      INTAKE_USAGE_DATABASE_URL: connect('synthetic_usage'), INTAKE_WORKER_DATABASE_URL: connect('synthetic_worker'),
      CONTENT_OBJECT_STORE_DIR: path.join(fixture.root, 'objects'),
      IDEMPOTENCY_HMAC_KEYS: JSON.stringify({ 'hmac-idempotency-v1': 'synthetic-faq-ai-proof-idempotency-0001' }),
      IDEMPOTENCY_HMAC_CURRENT_VERSION: 'hmac-idempotency-v1',
      LOG_HASH_KEY: 'synthetic-faq-ai-proof-log-hash-0001', LOG_HASH_KEY_VERSION: 'hmac-log-v1',
    };
    const managed = { ...environment, ...mode };
    if (!critical) await assert.rejects(startApi({ environment: managed }), { code: 'FAQ_AI_CONTRACT_MISMATCH' });
    await installFaqAiContractForSyntheticPg15(admin, harness);
    assert.equal((await verifyDatabaseMigrations(admin)).migrationCount, 92);
    if (!critical) {
      started = await startApi({ environment });
      assert.equal((await fetch(started.address + aiPath + '/reviews', { method: 'POST' })).status, 404);
      await started.close();
      started = undefined;
      await admin.query('CREATE ROLE synthetic_no_worker LOGIN NOINHERIT; GRANT intake_usage TO synthetic_no_worker');
      await assert.rejects(startApi({ environment: { ...managed, INTAKE_WORKER_DATABASE_URL: connect('synthetic_no_worker') } }),
        { code: 'FAQ_AI_PURPOSE_UNAVAILABLE' });
      await assert.rejects(startApi({ environment: { ...managed, INTAKE_FAQ_AI_SOURCE_ID: 'unregistered-source' } }),
        { code: 'FAQ_AI_SOURCE_UNAVAILABLE' });
      await admin.query('ALTER TABLE content_intake.parse_jobs DISABLE TRIGGER faq_ai_edit_result');
      await assert.rejects(startApi({ environment: managed }), { code: 'FAQ_AI_CONTRACT_MISMATCH' });
      await admin.query('ALTER TABLE content_intake.parse_jobs ENABLE TRIGGER faq_ai_edit_result');
    }
    started = await startApi({ environment: managed });
    const apiOrigin = started.address;
    const host = { apiOrigin, candidate: fixture.candidate, status: fixture.status,
      requestAs(identity: DesktopSyntheticIdentity, route: string, options: RequestInit = {}) {
        const headers = new Headers(options.headers);
        headers.set('authorization', authorization.get(identity)!);
        return fetch(apiOrigin + route, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
      },
    };
    const runner = randomBytes(32).toString('base64url');
    const credentialSha = createHash('sha256').update(runner).digest('hex');
    await admin.query(`INSERT INTO intake_faq_ai.runners
      (identity_id,tenant_id,app_id,source_id,model_id,credential_sha256,can_edit,can_review,valid_until)
      VALUES ('synthetic-managed-faq-ai','tenant-a','app-a','source-a','synthetic-faq-ai-model',$1,true,true,
              clock_timestamp()+interval '5 minutes')`, [credentialSha]);
    const post = (identity: DesktopSyntheticIdentity, path: string, value: unknown, ai = false) => host.requestAs(identity, path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(ai ? { 'x-faq-ai-runner': runner } : {}) },
      body: JSON.stringify(value),
    });
    async function json(response: Response, expected = 200) {
      const value = await response.json();
      assert.equal(response.status, expected, JSON.stringify(value));
      return value;
    }
    const edit = async (priorKey: C['IntakeCandidateKey'], label: string, riskNote = '') => {
      const suffix = `\n合成正文 ${label}`;
      const workbook = await createIntakeSyntheticWorkbook({ answerSuffix: suffix, riskNote });
      const file = new Blob([new Uint8Array(workbook)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const upload = new FormData();
      upload.set('operationId', `upload-${label}`);
      upload.set('file', file, 'synthetic-ai-publication.xlsx');
      const object = parseContractSchema('IntakeObject', await json(await host.requestAs('enabler',
        '/v1/intake/sources/source-a/objects', { method: 'POST', body: upload }), 201));
      const command = {
        runId: `edit-${label}`, priorKey, sourceId: object.sourceId, sourceVersion: 1, baseReleaseId,
        objectId: object.objectId, objectSha256: object.sha256,
      };
      const submit = async () => json(await post('enabler', `${aiPath}/edits`, command, true));
      const [edited, replay] = await Promise.all([submit(), submit()]);
      assert.deepEqual(replay, edited);
      wire.parse('FaqAiEditReceipt', edited);
      assert.equal(edited.state, 'validated');
      const key = parseContractSchema('IntakeCandidateKey', edited.key);
      assert.equal(key.version, priorKey.version+1);
      return { key, object, suffix };
    };
    const confirm = async ({ key, object }: Awaited<ReturnType<typeof edit>>, label: string) => {
      const route = `${pathFor(key)}/source-confirmation`;
      const source = {
        key, operationId: `source-${label}`, expectedEvidenceVersion: 0, confirmedVersionKind: 'opaque',
        confirmedVersionValue: `synthetic-${label}`, acquisition: 'controlled-synthetic-export',
        objectSha256: object.sha256, reason: '合成来源核对',
      };
      assert.equal((await json(await post('enabler', route, source), 409)).error.details.reason, 'UPGRADE_REQUIRED');
      await json(await host.requestAs('enabler', route, {
        method: 'POST', headers: { 'content-type': 'application/json', [SOURCE_CONFIRMATION_HEADER]: SOURCE_DECLARATION_V1 },
        body: JSON.stringify(source),
      }));
    };
    const readCandidate = async (key: C['IntakeCandidateKey']) => parseContractSchema('IntakeCandidate',
      await json(await host.requestAs('enabler', pathFor(key))));
    const humanQuality = async (key: C['IntakeCandidateKey']) => parseContractSchema('IntakeQualityStatus',
      await json(await host.requestAs('reviewer', `${pathFor(key)}/quality?digest=${key.digest}`)));
    const freeze = async (key: C['IntakeCandidateKey'], label: string) => {
      await json(await post('reviewer', `${pathFor(key)}/quality/freeze`, { key, operationId: `freeze-${label}` }));
      const status = await humanQuality(key);
      const query = new URLSearchParams({ digest: key.digest, viewHash: status.viewHash, phase: 'initial', limit: '100' });
      const page = parseContractSchema('IntakeQualitySamplePage',
        await json(await host.requestAs('reviewer', `${pathFor(key)}/quality/samples?${query}`)));
      assert.equal(page.nextCursor, null);
      assert.equal(page.items.length, INTAKE_SYNTHETIC_FAQ.length);
      return {
        phase: 'initial' as const, key, selectionManifestHash: page.selectionManifestHash,
        checks: page.items.map(({ scriptId, contentHash }) => ({ scriptId, contentHash, defect: false, reason: '' })),
      };
    };
    const publishRequest = (key: C['IntakeCandidateKey'], label: string): C['IntakePublish'] => ({
      key, operationId: `publish-${label}`, baseReleaseId, sourceEvidenceVersion: 1, confirmed: true,
      title: '合成发布回执', summary: '验证资料审核与发布事务使用同一质量判断',
    });
    const publish = (key: C['IntakeCandidateKey'], label: string, identity: DesktopSyntheticIdentity = 'enabler') =>
      post(identity, `${pathFor(key)}/publish`, publishRequest(key, label));
    const readAi = async (key: C['IntakeCandidateKey']) => {
      const response = await json(await host.requestAs('reviewer', `${aiPath}/evidence/${key.candidateId}/${key.version}?digest=${key.digest}`));
      wire.parse('FaqAiEvidence', response);
      return response;
    };

    let prior = host.candidate.key;
    if (!critical) {
      const defect = await edit(prior, 'defect');
      await confirm(defect, 'defect');
      const frozen = await freeze(defect.key, 'defect');
      const defects = frozen.checks.map((item, index) => index === 0 ? { ...item, defect: true, reason: '合成正文缺项' } : item);
      assert.equal((await json(await post('reviewer', `${aiPath}/reviews`,
        { ...frozen, runId: 'review-defect', checks: defects }, true))).state, 'blocked');
      await json(await post('reviewer', `${pathFor(defect.key)}/quality/checks`, {
        key: defect.key, phase: 'initial', checks: frozen.checks, operationId: 'human-defect',
      }));
      assert.equal((await humanQuality(defect.key)).state, 'passed');
      assert.ok((await readCandidate(defect.key)).readinessReasons.includes('QUALITY_NOT_PASSED'));
      assert.equal((await json(await publish(defect.key, 'blocked'), 409)).error.details.reason, 'MATERIAL_CHANGED');
      assert.equal((await host.status()).publications, 0);
      prior = defect.key;
    }

    const current = await edit(prior, 'current', critical ? '合成关键提示' : '');
    const { key } = current;
    const samples = await freeze(key, 'current');
    assert.equal((await fetch(host.apiOrigin + '/dev/intake/faq-ai/reviews', { method: 'POST' })).status, 404);
    assert.equal((await fetch(host.apiOrigin + `${aiPath}/reviews`, { method: 'POST' })).status, 401);
    const reviewRequest = { ...samples, runId: 'review-current' };
    wire.parse('IntakeError', await json(await post('reviewer', `${aiPath}/reviews`, reviewRequest), 404));
    if (!critical) {
      const wrongRunner = randomBytes(32).toString('base64url');
      await admin.query(`INSERT INTO intake_faq_ai.runners
        (identity_id,tenant_id,app_id,source_id,model_id,credential_sha256,can_edit,can_review,valid_until)
        VALUES ('synthetic-other-source','tenant-a','app-a','source-b','synthetic-faq-ai-model',$1,true,true,
                clock_timestamp()+interval '5 minutes')`, [createHash('sha256').update(wrongRunner).digest('hex')]);
      assert.equal((await host.requestAs('reviewer', `${aiPath}/reviews`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-faq-ai-runner': wrongRunner },
        body: JSON.stringify(reviewRequest),
      })).status, 404);
      await admin.query('UPDATE intake_faq_ai.runners SET can_review=false WHERE credential_sha256=$1', [credentialSha]);
      assert.equal((await post('reviewer', `${aiPath}/reviews`, reviewRequest, true)).status, 404);
      await admin.query('UPDATE intake_faq_ai.runners SET can_review=true WHERE credential_sha256=$1', [credentialSha]);
      const humanToken = randomBytes(32).toString('base64url');
      await admin.query(`INSERT INTO intake_faq_ai.runners
        (identity_id,tenant_id,app_id,source_id,model_id,credential_sha256,can_edit,can_review,valid_until)
        VALUES ('reviewer','tenant-a','app-a','source-a','synthetic-faq-ai-model',$1,true,true,
                clock_timestamp()+interval '5 minutes')`, [createHash('sha256').update(humanToken).digest('hex')]);
      wire.parse('IntakeError', await json(await host.requestAs('reviewer', `${aiPath}/reviews`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-faq-ai-runner': humanToken },
        body: JSON.stringify(reviewRequest),
      }), 404));
      await admin.query("UPDATE intake_faq_ai.runners SET valid_until=clock_timestamp()-interval '1 second' WHERE credential_sha256=$1", [credentialSha]);
      assert.equal((await post('reviewer', `${aiPath}/reviews`, reviewRequest, true)).status, 404);
      await admin.query("UPDATE intake_faq_ai.runners SET valid_until=clock_timestamp()+interval '5 minutes' WHERE credential_sha256=$1", [credentialSha]);
    }
    const ai = await post('reviewer', `${aiPath}/reviews`, reviewRequest, true);
    if (critical) {
      const rejected = await json(ai, 409);
      wire.parse('IntakeError', rejected);
      assert.equal(rejected.error.details.reason, 'HUMAN_REVIEW_REQUIRED');
    } else {
      const accepted = await json(ai);
      wire.parse('FaqAiReviewReceipt', accepted);
      assert.equal(accepted.state, 'passed');
      assert.ok((await readCandidate(key)).readinessReasons.includes('SOURCE_CONFIRMATION_REQUIRED'));
      assert.equal((await json(await publish(key, 'missing-source'), 409)).error.details.reason, 'SOURCE_MISMATCH');
    }
    await confirm(current, 'current');
    if (critical) {
      assert.ok((await readCandidate(key)).readinessReasons.includes('QUALITY_NOT_PASSED'));
      assert.equal((await publish(key, 'missing-human')).status, 409);
      const submission = { key, phase: samples.phase, checks: samples.checks, operationId: 'independent-human-review' };
      assert.equal((await json(await post('enabler', `${pathFor(key)}/quality/checks`, submission), 409)).error.details.reason, 'HUMAN_REVIEW_REQUIRED');
      assert.equal((await json(await post('reviewer', `${pathFor(key)}/quality/checks`, submission))).state, 'passed');
    }
    const quality = await humanQuality(key);
    assert.equal(quality.rounds.length, critical ? 1 : 0);
    const aiEvidence = await readAi(key);
    assert.equal(aiEvidence.review.state, critical ? 'not_applicable' : 'passed');
    assert.equal(aiEvidence.edit.run.identityId, 'synthetic-managed-faq-ai');
    assert.equal(aiEvidence.edit.run.operator.principalId, 'enabler');
    assert.equal((await readCandidate(key)).state, 'ready');
    const wrongKey = { ...key, digest: '0'.repeat(64) };
    assert.equal((await publish(wrongKey, 'wrong-key')).status, 409);
    assert.ok([403, 404].includes((await publish(key, 'no-permission', 'agent')).status));
    assert.equal((await host.status()).publications, 0);

    const published = parseContractSchema('IntakeReceipt', await json(await publish(key, 'verified'), 202));
    assert.equal(published.state, 'published');
    assert.deepEqual(published.key, key);
    assert.deepEqual(await json(await publish(key, 'verified'), 202), published);
    assert.deepEqual(await json(await host.requestAs('enabler', '/v1/intake/operations/publish-verified?action=publish')), published);
    const publishedEvidence = await readAi(key);
    assert.deepEqual(publishedEvidence, { ...aiEvidence, current: false });
    const entitlement = parseContractSchema('IntakeEntitlement', await json(await post('agent', '/v1/intake/entitlements', {
      shopId: 'shop-a', productIds: [], scenarioIds: [], contextGeneration: 1, releaseId: null,
    })));
    const snapshot = parseContractSchema('IntakeSnapshot', await json(await host.requestAs('agent',
      `/v1/intake/snapshot?entitlementId=${entitlement.entitlementId}&limit=100`)));
    assert.equal(snapshot.releaseId, published.releaseId);
    assert.equal(snapshot.nextCursor, null);
    assert.deepEqual(snapshot.faq.map(row => row.entry.answerText).sort(), INTAKE_SYNTHETIC_FAQ.map(row => row.answer+current.suffix).sort());
    assert.ok(snapshot.faq.every(row => !('internalNote' in row.entry)));
    const status = await host.status();
    assert.equal(status.currentReleaseId, published.releaseId);
    assert.equal(status.publications, 1);
    const ready = await fetch(`${apiOrigin}/ready`);
    assert.equal(ready.status, 200);
    console.info(JSON.stringify({
      scenario: critical ? 'critical-independent-human' : 'routine-ai', key, receipt: published,
      apiPrefix: aiPath, startup: 'startApi', productionSourceDeclarationChecked: true,
      frozenOpenApiResponseChecked: true, baselineMigrationCount: 92, concurrentEditReplayChecked: true,
      startupGuards: critical ? [] : ['missing-contract', 'default-disabled', 'wrong-purpose', 'wrong-source', 'contract-drift'],
      runnerGuards: critical ? ['missing'] : ['missing', 'wrong-source', 'wrong-capability', 'interactive-identity', 'expired'],
      aiState: publishedEvidence.review.state, humanRounds: quality.rounds.length, aiEvidence: publishedEvidence,
      ordinarySeat: { releaseId: snapshot.releaseId, entries: snapshot.faq.length, exactAnswerComparison: true },
      publications: status.publications,
    }));
  } finally {
    try { await started?.close(); }
    finally { await fixture.close(); }
  }
});
