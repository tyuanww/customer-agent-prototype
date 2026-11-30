import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ProductAuthService } from '../../auth-service.js';
import { intakeFailure, intakeHttpBoundary } from '../http-boundary.js';
import type { createContentIntakeService } from '../service.js';
import { QUALITY_LIMITS } from '../quality.js';
import { intakeView } from '../contract-view.js';
import type { IntakePool } from '../transaction.js';
import { createFaqAiService } from './service.js';
import type { FaqAiScope } from '../../runtime-config/faq-ai.js';

function jsonWrite(request: FastifyRequest) {
  return Object.keys(request.query ?? {}).length === 0
    && request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function runnerCredential(request: FastifyRequest): string | null {
  const headers = request.raw.rawHeaders;
  let value: string | undefined;
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index]?.toLowerCase() !== 'x-faq-ai-runner') continue;
    if (value !== undefined) return null;
    value = headers[index + 1];
  }
  return value !== undefined && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export const faqAiRoutes: FastifyPluginAsync<{
  auth: ProductAuthService; pool: IntakePool; parse: ReturnType<typeof createContentIntakeService>['parse'];
  scope?: FaqAiScope; report: (id: string, failure: unknown) => void;
}> = async (app, { auth, pool, parse, scope, report }) => {
  const actor = intakeHttpBoundary(app, auth, report);
  const service = createFaqAiService(pool, parse, report, scope);
  app.post('/edits', { bodyLimit: QUALITY_LIMITS.commandBytes, config: { intakeFileLimitStatus: 413 } }, async (request, reply) => {
    if (intakeView() !== 'legacy') return intakeFailure(reply, 'CONFLICT', 'UPGRADE_REQUIRED');
    if (!jsonWrite(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const credential = runnerCredential(request);
    if (!credential) return intakeFailure(reply, 'NOT_FOUND', 'SCOPE_DENIED');
    const result = await service.edit(actor(request), credential, request.body);
    if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
    const { state } = result.value;
    return reply.code(state === 'reading' || state === 'parsing' ? 202 : 200).send(result.value);
  });
  app.post('/reviews', { bodyLimit: QUALITY_LIMITS.checksBytes, config: { intakeFileLimitStatus: 413 } }, async (request, reply) => {
    if (intakeView() !== 'legacy') return intakeFailure(reply, 'CONFLICT', 'UPGRADE_REQUIRED');
    if (!jsonWrite(request)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
    const credential = runnerCredential(request);
    if (!credential) return intakeFailure(reply, 'NOT_FOUND', 'SCOPE_DENIED');
    const result = await service.review(actor(request), credential, request.body);
    if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
    return reply.send(result.value);
  });
  app.get<{ Params: { candidateId: string; version: string }; Querystring: { digest?: string } }>(
    '/evidence/:candidateId/:version', { exposeHeadRoute: false }, async (request, reply) => {
      if (intakeView() !== 'legacy') return intakeFailure(reply, 'CONFLICT', 'UPGRADE_REQUIRED');
      const { candidateId, version } = request.params, { digest } = request.query;
      if (Object.keys(request.query).length !== 1 || !/^[1-9][0-9]{0,15}$/.test(version)
        || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return intakeFailure(reply, 'VALIDATION', 'FILE_INVALID');
      const result = await service.evidence(actor(request), { candidateId, version: Number(version), digest });
      if (!result.ok) return intakeFailure(reply, result.code, result.reason, result.diagnosticId);
      return reply.send(result.value);
    });
};
