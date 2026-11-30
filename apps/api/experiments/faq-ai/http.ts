import type { FastifyPluginAsync } from 'fastify';
import { faqAiRoutes } from '../../dist/content-intake/faq-ai/http.js';
import { createContentIntakeService } from '../../dist/content-intake/service.js';
import type { ProductAuthService } from '../../dist/auth-service.js';
import type { ContentObjectStore } from '../../dist/content-object-store.js';
import type { IntakePool } from '../../dist/content-intake/transaction.js';

export const faqAiDevelopmentRoutes: FastifyPluginAsync<{
  auth: ProductAuthService; pool: IntakePool; store: ContentObjectStore;
  terminalPool?: IntakePool; report: (id: string, error: unknown) => void;
}> = async (app, { auth, pool, store, terminalPool, report }) => {
  const service = createContentIntakeService(pool, store, report, undefined, {
    requireProductSession: true, ...(terminalPool ? { terminalPool } : {}),
  });
  await app.register(faqAiRoutes, { prefix: '/dev/intake/faq-ai', auth, pool, parse: service.parse, report });
};
