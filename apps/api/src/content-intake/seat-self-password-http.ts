import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthService } from '../auth-service.js';
import { intakeHttpBoundary } from './http-boundary.js';
import type { SeatSelfPassword } from './seat-self-password.js';

const PATH = '/v1/intake/seat-self/password';
const OPERATION_HEADER = 'x-seat-self-password-operation';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const noQuery = (request: FastifyRequest) => Object.keys(request.query as object).length === 0;

function operationId(request: FastifyRequest): string | null {
  const value = request.headers[OPERATION_HEADER];
  return typeof value === 'string' && value.length === 36 && UUID_V4.test(value) ? value.toLowerCase() : null;
}

function failure(reply: FastifyReply, status: number, code: string, reason: string) {
  return reply.code(status).send({ error: { code, message: reason, details: { reason, diagnosticId: randomUUID() } } });
}

export const seatSelfPasswordRoutes: FastifyPluginAsync<{
  auth: AuthService;
  service: SeatSelfPassword;
  report?: (diagnosticId: string, error: unknown) => void;
}> = async (app, { auth, service, report }) => {
  const actor = intakeHttpBoundary(app, auth, report);

  app.get(PATH, { exposeHeadRoute: false }, async (request, reply) => {
    if (!noQuery(request) || request.headers[OPERATION_HEADER] !== undefined) {
      return failure(reply, 400, 'VALIDATION', 'SEAT_SELF_INPUT_INVALID');
    }
    return { available: await service.available(actor(request)) };
  });

  app.post(PATH, { bodyLimit: 8_192 }, async (request, reply) => {
    const id = operationId(request);
    const contentType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    const body = request.body;
    if (!id || !noQuery(request) || contentType !== 'application/json'
      || !body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2
      || !('currentPassword' in body) || !('newPassword' in body)
      || typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
      return failure(reply, 400, 'VALIDATION', 'SEAT_SELF_INPUT_INVALID');
    }
    const result = await service.change(actor(request), body.currentPassword, body.newPassword, id);
    switch (result) {
      case 'changed': return { status: 'changed' };
      case 'invalid-current': return failure(reply, 400, 'VALIDATION', 'SEAT_SELF_CURRENT_PASSWORD_INVALID');
      case 'invalid-new': return failure(reply, 400, 'VALIDATION', 'SEAT_SELF_NEW_PASSWORD_INVALID');
      case 'forbidden': return failure(reply, 403, 'FORBIDDEN', 'SEAT_SELF_FORBIDDEN');
      case 'superseded': return failure(reply, 409, 'CONFLICT', 'SEAT_SELF_SUPERSEDED');
      case 'rate-limited': return failure(reply, 429, 'RATE_LIMITED', 'SEAT_SELF_RATE_LIMITED');
      case 'not-written': return failure(reply, 500, 'INTERNAL_ERROR', 'SEAT_SELF_NOT_WRITTEN');
      case 'unknown': return failure(reply, 500, 'INTERNAL_ERROR', 'SEAT_SELF_RESULT_UNKNOWN');
    }
  });

  app.get(`${PATH}/receipt`, { exposeHeadRoute: false }, async (request, reply) => {
    const id = operationId(request);
    if (!id || !noQuery(request)) return failure(reply, 400, 'VALIDATION', 'SEAT_SELF_INPUT_INVALID');
    return { status: await service.receipt(actor(request), id) };
  });
};
