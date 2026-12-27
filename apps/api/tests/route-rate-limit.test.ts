import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerAnnounceRoutes } from '../src/announce-routes.js';
import { createMockAuthService, type AuthService } from '../src/auth-service.js';
import { registerContentImportRoutes } from '../src/content-import-routes.js';
import { registerContentReleaseRoutes } from '../src/content-release-routes.js';

type RouteLimitCase = {
  name: string;
  register: (app: FastifyInstance, auth: AuthService) => void;
  maximum: number;
  request: InjectOptions;
  sharedOperation?: InjectOptions;
  otherOperation: InjectOptions;
};

const routeLimits: RouteLimitCase[] = [
  {
    name: 'announcement',
    register: registerAnnounceRoutes,
    maximum: 60,
    request: { url: '/v1/announce/current', headers: { 'x-client-id': 'synthetic-client' } },
    otherOperation: {
      url: '/v1/announce/snapshot?release_id=synthetic-release',
      headers: { 'x-client-id': 'synthetic-client', 'x-snapshot-lease': `osl_${'ab'.repeat(32)}` },
    },
  },
  {
    name: 'content import',
    register: registerContentImportRoutes,
    maximum: 120,
    request: { url: '/v1/content/import/synthetic-batch' },
    otherOperation: {
      method: 'POST', url: '/v1/content/import/synthetic-batch/cancel',
      headers: { 'idempotency-key': 'synthetic-cancel' },
      payload: { reason: null },
    },
  },
  {
    name: 'content release',
    register: registerContentReleaseRoutes,
    maximum: 5,
    request: {
      method: 'POST', url: '/v1/content/rollback-previous',
      headers: { 'idempotency-key': 'synthetic-rollback-previous' },
    },
    sharedOperation: {
      method: 'POST', url: '/v1/content/rollback',
      headers: { 'idempotency-key': 'synthetic-rollback' },
      payload: { target_release_id: 'synthetic-release', title: null, summary: null },
    },
    otherOperation: {
      method: 'POST', url: '/v1/content/publish',
      headers: { 'idempotency-key': 'synthetic-publish' },
      payload: { import_batch_id: 'synthetic-batch', title: 'Synthetic release', summary: null },
    },
  },
];

const ownerHeaders = { 'x-mock-role': 'owner', 'x-mock-user': 'usr_synthetic_owner' };

function injectAsOwner(app: FastifyInstance, request: InjectOptions, owner = ownerHeaders['x-mock-user']) {
  return app.inject({ ...request, headers: { ...request.headers, ...ownerHeaders, 'x-mock-user': owner } });
}

describe('route-local rate limits', () => {
  it.each(routeLimits)('preserves the $name 60s window and 429 response', async ({
    register, maximum, request, sharedOperation, otherOperation,
  }) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const auth = createMockAuthService();
    const app = Fastify();
    const otherApp = Fastify();
    try {
      register(app, auth);
      register(otherApp, auth);
      expect((await app.inject(request)).statusCode).toBe(401);
      for (let count = 0; count < maximum; count += 1) {
        expect((await injectAsOwner(app, request)).statusCode).toBe(503);
      }

      clock.mockReturnValue(60_999);
      const limitedRequest = sharedOperation ?? request;
      const response = await injectAsOwner(app, limitedRequest, 'usr_synthetic_other_owner');
      expect(response.statusCode).toBe(429);
      expect(response.headers).toMatchObject({ 'retry-after': '1', 'cache-control': 'no-store' });
      expect(response.json()).toEqual({
        error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试', details: { retry_after_sec: 1 } },
      });
      expect((await injectAsOwner(app, otherOperation)).statusCode).toBe(503);
      expect((await injectAsOwner(otherApp, request)).statusCode).toBe(503);

      clock.mockReturnValue(61_000);
      expect((await injectAsOwner(app, limitedRequest)).statusCode).toBe(503);
    } finally {
      clock.mockRestore();
      await Promise.all([app.close(), otherApp.close()]);
      auth.close();
    }
  });
});
