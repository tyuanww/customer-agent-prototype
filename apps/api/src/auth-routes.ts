import type { FastifyInstance } from 'fastify';
import { parseContractSchema, validateContractSchema } from '@customer-agent/contracts';
import {
  bearerToken,
  type AuthenticatedUser,
  type AuthService,
} from './auth-service.js';
import { requestActor } from './access/context.js';
import {
  sendOverloaded,
  sendUnauthorized,
  sendValidationError,
} from './contract-http-errors.js';
import { jobForToken } from './feishu-job-snapshot.js';
import { composeRosterJob, NO_AUTHORIZATION_ACTIONS, type AuthorizationActions, type RosterJobResponse, type StoredRosterPermission } from './project-roster-login.js';

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return keys.length === sortedExpected.length
    && keys.every((key, index) => key === sortedExpected[index]);
}

export function registerAuthRoutes(
  app: FastifyInstance,
  authService: AuthService,
  readPermission?: (userId: string) => Promise<StoredRosterPermission | null>,
  readActions?: (user: AuthenticatedUser) => Promise<AuthorizationActions>,
): void {
  if (authService.kind === 'mock') app.post('/v1/auth/mock-login', async (request, reply) => {
    if (!hasExactKeys(request.body, ['user_id', 'role'])) return sendValidationError(reply);
    const requestContract = validateContractSchema('MockLoginRequest', request.body);
    if (!requestContract.ok) return sendValidationError(reply);

    const session = authService.createMockSession(requestContract.value);
    const payload = parseContractSchema('MockLoginResponse', {
      token: session.token,
      user: {
        user_id: session.user.user_id,
        role: session.user.role,
      },
    });
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get('/v1/auth/me', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const user = await requestActor(request, authService);
    if (user === null) return sendUnauthorized(reply);

    const payload = parseContractSchema('CurrentUserResponse', {
      user_id: user.user_id,
      role: user.role,
      auth_mode: user.auth_mode,
    });
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get('/v1/auth/job', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const user = await requestActor(request, authService);
    if (user === null) return sendUnauthorized(reply);
    const token = bearerToken(request.headers.authorization);
    const snapshot = token ? jobForToken(token) : null;
    try {
      const stored = readPermission ? await readPermission(user.user_id) : null;
      const actions = readActions ? await readActions(user) : NO_AUTHORIZATION_ACTIONS;
      const job: RosterJobResponse | null = composeRosterJob(snapshot, stored, readPermission !== undefined, actions);
      if (!job) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '职务未识别' } });
      return job;
    } catch {
      request.log.warn('[api] job and authorization projection unavailable');
      return sendOverloaded(reply);
    }
  });
}
