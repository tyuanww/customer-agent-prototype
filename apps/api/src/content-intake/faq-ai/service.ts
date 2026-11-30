import { authorize, source, type Source } from '../authority.js';
import { candidateContext, receive } from '../candidate.js';
import { parseContractSchema, type components } from '../contract-view.js';
import { canonical, digest } from '../material.js';
import { QUALITY_LIMITS, qualitySubmission, readQuality, type IntakeQualityProgress, type QualityCheck } from '../quality.js';
import { clock, createIntakeTransactions, IntakeRejection, type IntakePool, type IntakeTransaction, type Principal } from '../transaction.js';
import type { AuthenticatedUser } from '../../auth-service.js';
import type { createContentIntakeService } from '../service.js';
import type { FaqAiScope } from '../../runtime-config/faq-ai.js';
import { isActiveFaqAiSource, isFaqAiSource } from './scope.js';

type Key = components['schemas']['IntakeCandidateKey'];
type Edit = { runId: string; priorKey: Key; sourceId: string; sourceVersion: number; baseReleaseId: string | null;
  objectId: string; objectSha256: string };
type EditState = 'reading' | 'parsing' | 'validated' | 'failed' | 'cancelled';
type Phase = 'initial' | 'expanded';
type Review = { runId: string; key: Key; phase: Phase; selectionManifestHash: string; checks: QualityCheck[] };
type QualityState = IntakeQualityProgress['state'];
type Decision = Exclude<QualityState, 'not_frozen' | 'initial_required'>;
type Runner = { identity_id: string; model_id: string; valid_until: Date };
type Run = { runId: string; identityId: string; modelId: string; tenantId: string; appId: string; sourceId: string;
  operator: { principalId: string; factsVersion: number; revocationGeneration: number }; recordedAt: string };
type ReviewRound = { run: Run; phase: Phase; selectionManifestHash: string; checks: QualityCheck[]; state: Decision };

const invalid = (): never => { throw new IntakeRejection('FILE_INVALID', 'VALIDATION'); };
const denied = (): never => { throw new IntakeRejection('SCOPE_DENIED', 'NOT_FOUND'); };
const changed = (): never => { throw new IntakeRejection('MATERIAL_CHANGED'); };

function record(value: unknown, fields: string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) return invalid();
  return (field: string): unknown => Reflect.get(value, field);
}
function editCommand(value: unknown): Edit {
  const get = record(value, ['runId', 'priorKey', 'sourceId', 'sourceVersion', 'baseReleaseId', 'objectId', 'objectSha256']);
  const base = get('baseReleaseId');
  return { runId: parseContractSchema('IntakeId', get('runId')), priorKey: parseContractSchema('IntakeCandidateKey', get('priorKey')),
    sourceId: parseContractSchema('IntakeId', get('sourceId')), sourceVersion: parseContractSchema('IntakeVersion', get('sourceVersion')),
    baseReleaseId: base === null ? null : parseContractSchema('IntakeId', base), objectId: parseContractSchema('IntakeId', get('objectId')),
    objectSha256: sha256(get('objectSha256')) };
}
function sha256(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : invalid();
}
function reviewCommand(value: unknown): Review {
  const get = record(value, ['runId', 'key', 'phase', 'selectionManifestHash', 'checks']);
  const details = qualitySubmission({ operationId: get('runId'), key: get('key'), phase: get('phase'), checks: get('checks') });
  return { runId: details.operationId, key: details.key, phase: details.phase,
    selectionManifestHash: sha256(get('selectionManifestHash')), checks: details.checks };
}

async function runnerFor(client: IntakeTransaction, who: Principal, src: Source, credential: string, action: 'edit' | 'review', binding?: FaqAiScope) {
  if (src.scope.tenantId !== who.tenantId || src.scope.appId !== who.appId || !isFaqAiSource(src, binding)) return denied();
  if (binding && !isActiveFaqAiSource(src, binding)) return denied();
  const runner = (await client.query<Runner>('SELECT * FROM intake_faq_ai.lock_runner($1,$2,$3,$4,$5)', [digest(credential), who.tenantId, who.appId, src.scope.sourceId, action])).rows[0];
  if (!runner || !(runner.valid_until instanceof Date)) return denied();
  const deadline = runner.valid_until.getTime();
  if (!Number.isFinite(deadline) || await clock(client) >= deadline) return denied();
  if (binding) {
    const { rows } = await client.query<{ login: boolean }>(`SELECT
      EXISTS (SELECT 1 FROM content_intake.principals WHERE principal_id=$1)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname::text=$1 AND rolcanlogin) AS login`, [runner.identity_id]);
    if (rows[0]?.login !== false) return denied();
  }
  client.validUntil(deadline);
  return runner;
}

async function runAlreadyRecorded(client: IntakeTransaction, who: Principal, src: Source, runner: Runner, runId: string, payload: string) {
  const row = (await client.query<{ identity_id: string; model_id: string; operator_id: string; tenant_id: string; app_id: string; source_id: string; payload_sha256: string }>(
    'SELECT identity_id,model_id,operator_id,tenant_id,app_id,source_id,payload_sha256 FROM intake_faq_ai.runs WHERE run_id=$1', [runId])).rows[0];
  if (!row) return false;
  if (row.identity_id !== runner.identity_id || row.model_id !== runner.model_id || row.operator_id !== who.id || row.tenant_id !== who.tenantId
    || row.app_id !== who.appId || row.source_id !== src.scope.sourceId || row.payload_sha256 !== payload) {
    throw new IntakeRejection('IDEMPOTENCY_CONFLICT');
  }
  return true;
}
async function insertRun(client: IntakeTransaction, who: Principal, src: Source, runner: Runner, runId: string, payload: string) {
  await client.query(`INSERT INTO intake_faq_ai.runs(run_id,identity_id,tenant_id,app_id,source_id,model_id,operator_id,facts_version,revocation_generation,payload_sha256)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [runId, runner.identity_id, who.tenantId, who.appId, src.scope.sourceId, runner.model_id, who.id, who.factsVersion, who.generation, payload]);
}
function editAdmission(value: unknown) {
  const get = record(value, ['jobId', 'state', 'key', 'reportObjectId']);
  const key = get('key'), state = get('state'), report = get('reportObjectId');
  if (state !== 'reading' && state !== 'parsing' && state !== 'validated' && state !== 'failed' && state !== 'cancelled') return changed();
  if ((state === 'validated') !== (key !== null)) return changed();
  return { jobId: parseContractSchema('IntakeId', get('jobId')), state,
    key: key === null ? null : parseContractSchema('IntakeCandidateKey', key),
    reportObjectId: report === null ? null : parseContractSchema('IntakeId', report) };
}
function canReviewWithAi(material: components['schemas']['IntakeMaterial']) {
  return material.canonicalEncodingVersion === 'candidate-p1.1' && material.risk.level === 'routine'
    && material.entries.length > 0 && material.entries.every(entry => entry.operation === 'upsert');
}

const keyParams = ({ candidateId, version, digest }: Key) => [candidateId, version, digest];
const storedRun = `jsonb_build_object('runId',r.run_id,'identityId',r.identity_id,'modelId',r.model_id,'tenantId',r.tenant_id,'appId',r.app_id,'sourceId',r.source_id,
  'operator',jsonb_build_object('principalId',r.operator_id,'factsVersion',r.facts_version,'revocationGeneration',r.revocation_generation),
  'recordedAt',r.recorded_at)`;

async function durableEdit(client: IntakeTransaction, runId: string) {
  const row = (await client.query<{ job_id: string; state: EditState; key: Key | null; report_object_id: string | null }>(`SELECT e.job_id,j.state,j.report_object_id,
    CASE WHEN v.run_id IS NOT NULL THEN jsonb_build_object('candidateId',v.candidate_id,'version',v.candidate_version,'digest',v.candidate_digest) END AS key
    FROM intake_faq_ai.edits e JOIN content_intake.parse_jobs j USING(job_id) LEFT JOIN intake_faq_ai.edit_results v USING(run_id)
    WHERE e.run_id=$1`, [runId])).rows[0];
  if (!row) return changed();
  return { jobId: row.job_id, state: row.state, key: row.key, reportObjectId: row.report_object_id };
}

async function reviewRounds(client: IntakeTransaction, key: Key) {
  return (await client.query<ReviewRound>(`SELECT ${storedRun} AS run,q.phase,q.selection_sha256 AS "selectionManifestHash",q.checks,q.decision AS state
    FROM intake_faq_ai.reviews q JOIN intake_faq_ai.runs r USING(run_id)
    WHERE (q.candidate_id,q.candidate_version,q.candidate_digest)=($1,$2,$3) ORDER BY q.phase DESC`, keyParams(key))).rows;
}
function decide(plan: NonNullable<IntakeQualityProgress['plan']>, { phase, checks }: Review): Decision {
  const defects = checks.filter(check => check.defect).length;
  const target = phase === 'initial' ? plan.initialTarget : plan.expandedTarget;
  if (defects * 20 > target) return 'blocked';
  if (phase === 'initial' && plan.ordinaryCount > 500 && defects * 50 > target) return 'expansion_required';
  return defects > 0 ? 'revision_required' : 'passed';
}
function verifyChecks(plan: NonNullable<IntakeQualityProgress['plan']>, request: Review, rounds: ReviewRound[]) {
  const expected = request.phase === 'initial' ? plan.initialScriptIds : plan.expandedScriptIds;
  const population = new Map(plan.population.map(row => [row.script_id, row.content_hash]));
  const previous = new Map(rounds.flatMap(round => round.checks).map(check => [check.scriptId, canonical(check)]));
  if (request.selectionManifestHash !== plan.selectionManifestHash || request.checks.length !== expected.length ||
    request.checks.some((check, index) => check.scriptId !== expected[index] || population.get(check.scriptId) !== check.contentHash
      || (previous.has(check.scriptId) && previous.get(check.scriptId) !== canonical(check)))) return invalid();
}

export function createFaqAiService(pool: IntakePool, parse: ReturnType<typeof createContentIntakeService>['parse'],
  report: (id: string, error: unknown) => void, binding?: FaqAiScope) {
  const run = createIntakeTransactions(pool, report, { requireProductSession: true,
    ...(binding ? { faqAiPublication: binding } : {}) });
  const checked = <T>(value: T) => value;
  const matchesActor = (who: Principal) => !binding || (who.tenantId === binding.tenantId && who.appId === binding.appId);
  return {
    async edit(actor: AuthenticatedUser, credential: string, raw: unknown) {
      const started = await run(actor, 'faq-ai-edit-admit', null, null, async (client, who) => {
        const edit = editCommand(raw);
        if (!matchesActor(who) || (binding && edit.sourceId !== binding.sourceId)) return denied();
        const src = await source(client, edit.sourceId);
        await authorize(client, who, 'import', src);
        const runner = await runnerFor(client, who, src, credential, 'edit', binding);
        const payload = digest(canonical(['faq-ai-edit-v1', edit]));
        const current = await runAlreadyRecorded(client, who, src, runner, edit.runId, payload);
        if (current) return durableEdit(client, edit.runId);
        const { material } = await candidateContext(client, who, edit.priorKey, 'import', true, binding?.sourceId);
        if (material.scope.sourceId !== edit.sourceId || material.sourceVersion !== edit.sourceVersion
          || material.baseReleaseId !== edit.baseReleaseId || material.canonicalEncodingVersion !== 'candidate-p1.1') return changed();
        const object = (await client.query<{ sha256: string }>(`SELECT sha256 FROM content_intake.objects
          WHERE object_id=$1 AND source_id=$2 AND actor_id=$3 AND purpose='input'`, [edit.objectId, edit.sourceId, who.id])).rows[0];
        if (object?.sha256 !== edit.objectSha256 || material.object.sha256 === edit.objectSha256) return changed();
        const historical = (await client.query<{ human_contributors: string[] }>(`SELECT e.human_contributors
          FROM intake_faq_ai.edit_results v JOIN intake_faq_ai.edits e USING(run_id)
          WHERE (v.candidate_id,v.candidate_version,v.candidate_digest)=($1,$2,$3)`, keyParams(edit.priorKey))).rows[0];
        const humanContributors = historical?.human_contributors ?? material.contributors;
        const preparer = humanContributors[0];
        if (!preparer) return changed();
        const job = await receive(client, who, edit.sourceId, {
          operationId: edit.runId, objectId: edit.objectId, sourceVersion: edit.sourceVersion, baseReleaseId: edit.baseReleaseId,
          expectedPriorKey: edit.priorKey, contributorDeclaration: {
            preparerPrincipalId: preparer, editorPrincipalIds: humanContributors.slice(1), confirmed: true,
          },
        });
        await insertRun(client, who, src, runner, edit.runId, payload);
        await client.query(`INSERT INTO intake_faq_ai.edits(run_id,job_id,prior_id,prior_version,prior_digest,source_id,object_id,object_sha256,human_contributors)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [edit.runId, job.jobId, ...keyParams(edit.priorKey), edit.sourceId, edit.objectId, edit.objectSha256, humanContributors]);
        return { jobId: job.jobId, state: 'reading', key: null, reportObjectId: null };
      }, editAdmission);
      if (!started.ok || (started.value.state !== 'reading' && started.value.state !== 'parsing')) return started;
      const completed = await parse(actor, started.value.jobId);
      return run(actor, 'faq-ai-edit-result', null, null, async (client, who) => {
        const edit = editCommand(raw);
        if (!matchesActor(who) || (binding && edit.sourceId !== binding.sourceId)) return denied();
        const src = await source(client, edit.sourceId);
        await authorize(client, who, 'import', src);
        await runnerFor(client, who, src, credential, 'edit', binding);
        const receipt = await durableEdit(client, edit.runId);
        if (receipt.jobId !== started.value.jobId || (completed.ok && canonical(receipt.key) !== canonical(completed.value.key))) return changed();
        return receipt;
      }, editAdmission);
    },
    review(actor: AuthenticatedUser, credential: string, raw: unknown) {
      return run(actor, 'faq-ai-review', null, null, async (client, who) => {
        const request = reviewCommand(raw);
        if (!matchesActor(who)) return denied();
        const { material, src } = await candidateContext(client, who, request.key, 'review', false, binding?.sourceId);
        const runner = await runnerFor(client, who, src, credential, 'review', binding);
        const payload = digest(canonical(['faq-ai-review-v1', request]));
        const rounds = await reviewRounds(client, request.key);
        if (await runAlreadyRecorded(client, who, src, runner, request.runId, payload)) {
          const previous = rounds.find(round => round.run.runId === request.runId);
          if (!previous) return changed();
          return { runId: request.runId, key: request.key, phase: previous.phase, state: previous.state };
        }
        if (!canReviewWithAi(material)) throw new IntakeRejection('HUMAN_REVIEW_REQUIRED');
        const quality = await readQuality(client, who, request.key);
        const active = rounds.at(-1)?.state ?? 'initial_required';
        if (!quality.plan || active !== (request.phase === 'initial' ? 'initial_required' : 'expansion_required')) return changed();
        verifyChecks(quality.plan, request, rounds);
        const encoded = JSON.stringify(request.checks);
        const bytes = (await client.query<{ bytes: number }>('SELECT octet_length($1::jsonb::text) AS bytes', [encoded])).rows[0]?.bytes;
        if (bytes === undefined || bytes > QUALITY_LIMITS.checksBytes) throw new IntakeRejection('FILE_LIMIT', 'VALIDATION');
        const state = decide(quality.plan, request);
        await insertRun(client, who, src, runner, request.runId, payload);
        await client.query(`INSERT INTO intake_faq_ai.reviews(run_id,candidate_id,candidate_version,candidate_digest,phase,selection_sha256,checks,decision)
          VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`, [request.runId, ...keyParams(request.key), request.phase, request.selectionManifestHash, encoded, state]);
        return { runId: request.runId, key: request.key, phase: request.phase, state };
      }, checked);
    },
    evidence(actor: AuthenticatedUser, address: unknown) {
      return run(actor, 'faq-ai-evidence', null, null, async (client, who) => {
        const key = parseContractSchema('IntakeCandidateKey', address);
        if (!matchesActor(who)) return denied();
        const { view, material, src } = await candidateContext(client, who, key, 'review', false, binding?.sourceId);
        if (!isFaqAiSource(src, binding)) return denied();
        const edit = (await client.query<{
          run: Run; priorKey: Key; objectId: string; objectSha256: string; humanContributors: string[];
        }>(`SELECT ${storedRun} AS run, jsonb_build_object('candidateId',e.prior_id,'version',e.prior_version,'digest',e.prior_digest) AS "priorKey",
          e.object_id AS "objectId",e.object_sha256 AS "objectSha256",e.human_contributors AS "humanContributors"
          FROM intake_faq_ai.edit_results v JOIN intake_faq_ai.edits e USING(run_id) JOIN intake_faq_ai.runs r USING(run_id)
          WHERE (v.candidate_id,v.candidate_version,v.candidate_digest)=($1,$2,$3)`, keyParams(key))).rows[0] ?? null;
        const human = (await client.query<{ state: QualityState }>(
          'SELECT content_intake.quality_state($1,$2) AS state', [key.candidateId, key.version])).rows[0];
        if (!human) return changed();
        const rounds = await reviewRounds(client, key);
        const state = canReviewWithAi(material)
          ? rounds.at(-1)?.state ?? (human.state === 'not_frozen' ? 'not_frozen' : 'initial_required')
          : 'not_applicable';
        const current = ['awaiting-evidence', 'ready'].includes(view.state)
          && !view.readinessReasons.some(reason => ['SOURCE_MISMATCH', 'BASE_CHANGED'].includes(reason));
        return { key, current, edit, review: { state, rounds }, humanQualityState: human.state };
      }, checked);
    },
  };
}
