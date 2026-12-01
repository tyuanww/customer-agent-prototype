import path from 'node:path';
import { SOURCE_CONFIRMATION_HEADER, SOURCE_DECLARATION_V1 } from '@customer-agent/content-intake';
import { validateContractSchema } from './contract-view.js';
import { qualityReceipt } from './quality-access.js';
import { QUALITY_LIMITS } from './quality.js';
import type { Readable } from 'node:stream';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ProductAuthService } from '../auth-service.js';
import { CONTENT_UPLOAD_MAX_BYTES, type ContentObjectStore } from '../content-object-store.js';
import { createContentIntakeService } from './service.js';
import { contentIntakeGrantRoutes } from './grants-http.js';
import { seatSelfPasswordRoutes } from './seat-self-password-http.js';
import { contentIntakeSeatRoutes } from './seats-http.js';
import { createSeatServiceFromEnv, seatHome, type SeatService } from './seats.js';
import type { IntakePool } from './transaction.js';
import type { ApprovalAdapter } from './approval-adapter.js';
import type { IntakePrincipalLabels } from './discovery.js';
import { faqAiRoutes } from './faq-ai/http.js';
import type { VerifiedFaqAi } from './faq-ai/startup.js';
import type { FaqAiScope } from '../runtime-config/faq-ai.js';
import { intakeFailure, intakeHttpBoundary, intakePageQuery, materialPageQuery, sendIntake } from './http-boundary.js';
import { policyForRoute } from '../access/policy.js';

const MAX_PENDING_PARSE = 10;

/** Environment-based seat wiring requires both a configured home and an absolute stack root. */
function seatHomeConfigured(): boolean {
  try { seatHome(process.env); return true; } catch { return false; }
}
const noQuery = (request: FastifyRequest) => Object.keys(request.query as object).length === 0;
const params = (request: FastifyRequest) => request.params as Record<string, string>;
function version(request: FastifyRequest): number {
  const raw = params(request).version!;
  return /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : NaN;
}
function candidateCommand(request: FastifyRequest): boolean {
  if (!noQuery(request) || (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/json') return false;
  const body = request.body;
  if (!body || typeof body !== 'object' || !('key' in body) || !body.key || typeof body.key !== 'object') return false;
  // Never let a valid body authorize a different path. Leave the complete body
  // untouched for the service's strict frozen-schema validation.
  return 'candidateId' in body.key && body.key.candidateId === params(request).candidateId
    && 'version' in body.key && body.key.version === version(request);
}

type ManagementDependencies = {
  auth: ProductAuthService; pool: IntakePool; store: ContentObjectStore;
  approval?: ApprovalAdapter;
  principalLabels?: IntakePrincipalLabels;
  terminalPool?: IntakePool;
  requireSourceDeclaration?: boolean;
  faqAi?: { kind: 'managed'; verified: VerifiedFaqAi } | { kind: 'synthetic'; scope: FaqAiScope };
  seatService?: SeatService;
  report?: (diagnosticId: string, error: unknown) => void;
};

/** Both management paths serialize work through the same parser and settle on close. */
export const contentIntakeManagementRoutes: FastifyPluginAsync<ManagementDependencies> = async (app, options) => {
  const { auth, pool, store, approval, principalLabels, terminalPool, requireSourceDeclaration, faqAi, seatService, report } = options;
  const publicationScope = faqAi?.kind === 'managed' ? faqAi.verified.scope : faqAi?.scope;
  const service = createContentIntakeService(pool, store, report, approval,
    { requireProductSession: true, ...(requireSourceDeclaration ? { requireSourceDeclaration } : {}),
      ...(principalLabels ? { principalLabels } : {}), ...(terminalPool ? { terminalPool } : {}),
      ...(publicationScope ? { faqAiPublication: publicationScope } : {}) });
  const stopping = new AbortController();
  const queuedParses = new Map<string, ReturnType<typeof service.parse>>();
  let tail = Promise.resolve();
  const parse: typeof service.parse = (actor, jobId) => {
    const queued = queuedParses.get(jobId);
    if (queued) return queued;
    const task = tail.then(() => service.parse(actor, jobId, stopping.signal))
      .finally(() => { queuedParses.delete(jobId); });
    queuedParses.set(jobId, task);
    tail = task.then(() => undefined, error => {
      try { report?.('intake_parse_queue', error); } catch { /* Keep draining after a diagnostic sink failure. */ }
    });
    return task;
  };
  app.addHook('onClose', async () => { stopping.abort(); await tail; });
  await app.register(managementRoutes, { auth, pool, service, parse, stopping: stopping.signal,
    ...(seatService ? { seatService } : {}), ...(report ? { report } : {}),
  });
  if (faqAi?.kind === 'managed') {
    await app.register(faqAiRoutes, {
      prefix: '/v1/intake/faq-ai', auth, pool, scope: faqAi.verified.scope, parse,
      report: report ?? (() => undefined),
    });
  }
};

const managementRoutes: FastifyPluginAsync<Pick<ManagementDependencies, 'auth' | 'pool' | 'seatService' | 'report'> & {
  service: ReturnType<typeof createContentIntakeService>;
  parse: ReturnType<typeof createContentIntakeService>['parse'];
  stopping: AbortSignal;
}> = async (app, { auth, pool, seatService, report, service, parse, stopping }) => {
  const actor = intakeHttpBoundary(app, auth, report, (who, request) => {
    const route = request.routeOptions.url ?? '', resource = params(request), policy = policyForRoute(request.method, route, 'product');
    return service.negotiate(who, { ...(resource.sourceId ? { sourceId: resource.sourceId } : {}),
      ...(resource.candidateId ? { candidateId: resource.candidateId, version: version(request) } : {}),
      ...(resource.operationId ? { operationId: resource.operationId, operationAction: Reflect.get(request.query as object, 'action'),
        qualityOperation: route.includes('/quality/operations/') } : {}),
      ...(resource.jobId ? { jobId: resource.jobId } : {}), ...(policy.kind === 'requires' ? { action: policy.anyOf[0] } : {}) });
  });
  app.get('/v1/intake/policy', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service.policy(actor(request)), 'IntakePolicy');
  });
  await app.register(contentIntakeGrantRoutes, { auth, service, ...(report ? { report } : {}) });

  // Production fallback needs the stack root and home. The isolated host injects an already
  // configured service because its temporary stack does not use process environment.
  const seatStackRoot = process.env.CUSTOMER_AGENT_STACK_ROOT;
  const seats: SeatService | null = seatService
    ?? (seatStackRoot && path.isAbsolute(seatStackRoot) && seatHomeConfigured()
      ? createSeatServiceFromEnv(pool, seatStackRoot, process.env) : null);
  if (seats) await app.register(contentIntakeSeatRoutes, { auth, seats, ...(report ? { report } : {}) });
  if (seats?.selfPassword) await app.register(seatSelfPasswordRoutes, {
    auth, service: seats.selfPassword, ...(report ? { report } : {}),
  });
  app.get('/v1/intake/sources/:sourceId/management-context', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) {
      return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    }
    return sendIntake(reply, await service.managementContext(actor(request), params(request).sourceId!), 'IntakeManagementContext');
  });
  app.get('/v1/intake/principals', { exposeHeadRoute: false }, async (request, reply) => {
    return sendIntake(reply, await service.principals(actor(request), intakePageQuery(request)), 'IntakePrincipalPage');
  });
  app.get('/v1/intake/candidates', { exposeHeadRoute: false }, async (request, reply) =>
    sendIntake(reply, await service.candidates(actor(request), intakePageQuery(request)), 'IntakeCandidateList'));
  let pending = 0;
  const jobs = new Set<string>();
  app.addContentTypeParser('multipart/form-data', (_request, payload, done) => done(null, payload));
  app.post('/v1/intake/sources/:sourceId/objects', { bodyLimit: CONTENT_UPLOAD_MAX_BYTES + 16 * 1024 }, async (request, reply) => {
    if (!noQuery(request) || !(request.headers['content-type'] ?? '').toLowerCase().startsWith('multipart/form-data;')) {
      return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    }
    return sendIntake(reply, await service.upload(actor(request), params(request).sourceId!, request.body as Readable,
      request.headers['content-type']!), 'IntakeObject', 201);
  });
  app.post('/v1/intake/sources/:sourceId/candidates', { bodyLimit: 65_536 }, async (request, reply) => {
    if (!noQuery(request) || (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    }
    if (stopping.aborted || pending >= MAX_PENDING_PARSE) return intakeFailure(reply, 'OVERLOADED', 'QUOTA_EXCEEDED');
    pending++;
    let queued = false;
    try {
      const who = actor(request);
      const result = await service.receive(who, params(request).sourceId!, request.body);
      if (result.ok && !jobs.has(result.value.jobId)) {
        const id = result.value.jobId;
        jobs.add(id); queued = true;
        const settled = () => { jobs.delete(id); pending--; };
        void parse(who, id).then(settled, settled);
      }
      return sendIntake(reply, result, 'IntakeParseJob', 202);
    } finally { if (!queued) pending--; }
  });
  app.get('/v1/intake/parse-jobs/:jobId', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service.job(actor(request), params(request).jobId!), 'IntakeParseJob');
  });
  app.get('/v1/intake/parse-jobs/:jobId/report', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const result = await service.issueReport(actor(request), params(request).jobId!);
    if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
    return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', 'attachment; filename="intake-issues.xlsx"').send(result.value);
  });
  app.delete('/v1/intake/sop/candidates/:candidateId/versions/:version/rows/:rowId', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const result = await service.deleteUnusedSopRow(actor(request), params(request).candidateId!, version(request), params(request).rowId!);
    if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
    return reply.code(204).send();
  });
  app.get('/v1/intake/candidates/:candidateId/versions/:version', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service.candidate(actor(request), params(request).candidateId!, version(request)), 'IntakeCandidate');
  });
  app.get('/v1/intake/candidates/:candidateId/versions/:version/material', { exposeHeadRoute: false }, async (request, reply) => {
    const result = await service.material(actor(request), params(request).candidateId!, version(request), materialPageQuery(request));
    if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
    const { page, confirmation } = result.value;
    if (confirmation) reply.header(SOURCE_CONFIRMATION_HEADER, `${confirmation.version}:${confirmation.acquisition}`);
    return sendIntake(reply, { ok: true, value: page }, 'IntakeCandidatePage');
  });
  app.get('/v1/intake/candidates/:candidateId/versions/:version/sop/media/:mediaObjectId', { exposeHeadRoute: false }, async (request, reply) =>
    sendIntake(reply, await service.candidateMedia(actor(request), params(request).candidateId!, version(request), params(request).mediaObjectId!, request.query), 'IntakeSopCandidateMediaPayload'));
  app.post('/v1/intake/candidates/:candidateId/versions/:version/source-confirmation', { bodyLimit: 65_536 }, async (request, reply) => {
    if (!candidateCommand(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const declared = request.headers[SOURCE_CONFIRMATION_HEADER] === SOURCE_DECLARATION_V1;
    return sendIntake(reply, await service.confirmSource(actor(request), request.body, declared), 'IntakeCandidate');
  });
  for (const [path, method, schema, status] of [
    ['review', 'requestReview', 'IntakeReview', 202],
    ['review/refresh', 'refreshReview', 'IntakeReview', 202],
    ['publish', 'publish', 'IntakeReceipt', 202],
    ['cancel', 'cancel', 'IntakeReceipt', 200],
  ] as const) app.post(`/v1/intake/candidates/:candidateId/versions/:version/${path}`, { bodyLimit: 65_536 }, async (request, reply) => {
    if (!candidateCommand(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service[method](actor(request), request.body), schema, status);
  });
  app.get('/v1/intake/candidates/:candidateId/versions/:version/review', { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const candidate = await service.candidate(actor(request), params(request).candidateId!, version(request));
    if (!candidate.ok) return intakeFailure(reply, candidate.code, candidate.reason, candidate.diagnosticId);
    // Versioned material is immutable. Both reads authorize independently; this
    // address-to-key lookup cannot carry authority across a logout/revocation.
    return sendIntake(reply, await service.review(actor(request), candidate.value.key), 'IntakeReview');
  });
  for (const [suffix, method, schema] of [
    ['', 'qualityStatus', 'IntakeQualityStatus'],
    ['/samples', 'qualitySamples', 'IntakeQualitySamplePage'],
  ] as const) app.get(`/v1/intake/candidates/:candidateId/versions/:version/quality${suffix}`, { exposeHeadRoute: false }, async (request, reply) =>
    sendIntake(reply, await service[method](actor(request), params(request).candidateId!, version(request), intakePageQuery(request)), schema));
  for (const [suffix, method, schema, action, bodyLimit] of [
    ['freeze', 'freezeQuality', 'IntakeQualityCommand', 'quality-freeze', QUALITY_LIMITS.commandBytes],
    ['checks', 'checkQuality', 'IntakeQualitySubmission', 'quality-check', QUALITY_LIMITS.checksBytes],
  ] as const) app.post(`/v1/intake/candidates/:candidateId/versions/:version/quality/${suffix}`, { bodyLimit, config: { intakeFileLimitStatus: 413 } }, async (request, reply) => {
    if (!candidateCommand(request) || request.headers['content-encoding'] !== undefined) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const parsed = validateContractSchema(schema, request.body);
    if (!parsed.ok) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const result = await service[method](actor(request), parsed.value);
    return sendIntake(reply, result.ok ? { ok: true, value: qualityReceipt(parsed.value.operationId, action, result.value) } : result, 'IntakeQualityReceipt');
  });
  app.get('/v1/intake/quality/operations/:operationId', { exposeHeadRoute: false }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).length !== 1 || !('action' in query)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service.qualityOperationReceipt(actor(request), params(request).operationId!, query.action), 'IntakeQualityReceipt');
  });
  for (const [suffix,method,schema,status] of [
    ['/preview','rollbackPreview','IntakeRollbackImpact',200],
    ['','rollback','IntakeRollbackReceipt',202],
  ] as const) app.post(`/v1/intake/rollback${suffix}`,{bodyLimit:65_536},async(request,reply)=>{
    if(!noQuery(request)||(request.headers['content-type']??'').split(';')[0]?.trim().toLowerCase()!=='application/json')return intakeFailure(reply,'VALIDATION','FILE_INVALID');
    return sendIntake(reply,await service[method](actor(request),request.body),schema,status);
  });
  for (const [suffix,method] of [['','requestRollbackReview'],['/refresh','refreshRollbackReview']] as const)
    app.post(`/v1/intake/rollback/:rollbackPlanId/review${suffix}`,{bodyLimit:65_536},async(request,reply)=>{
      if(!noQuery(request)||(request.headers['content-type']??'').split(';')[0]?.trim().toLowerCase()!=='application/json')return intakeFailure(reply,'VALIDATION','FILE_INVALID');
      return sendIntake(reply,await service[method](actor(request),params(request).rollbackPlanId!,request.body),'IntakeRollbackReview',202);
    });
  app.get('/v1/intake/rollback/:rollbackPlanId/review',{exposeHeadRoute:false},async(request,reply)=>{
    if(!noQuery(request))return intakeFailure(reply,'VALIDATION','FILE_INVALID');
    return sendIntake(reply,await service.rollbackReview(actor(request),params(request).rollbackPlanId!),'IntakeRollbackReview');
  });
  app.get('/v1/intake/operations/:operationId', { exposeHeadRoute: false }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).length !== 1 || !('action' in query)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    return sendIntake(reply, await service.operationReceipt(actor(request), params(request).operationId!, query.action), 'IntakeOperationReceipt');
  });
};
