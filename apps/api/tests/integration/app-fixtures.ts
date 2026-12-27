import type { ServiceRepository } from '../../src/service-repository.js';
import { parseApiRuntimeConfig } from '../../src/runtime-config.js';
import { unavailableContentImportRepository } from '../../src/content-import-repository.js';

export function repository(): ServiceRepository {
  return {
    readiness: async () => ({
      database: 'ok',
      schema: 'ok',
      auth: 'ok',
      storage: 'not_ready',
      content: 'not_ready',
    }),
    readPolicyFlags: async () => null,
    searchCandidates: async () => ({ ok: false, code: 'SOURCE_GATE_NOT_READY' }),
    executeSearch: async () => ({ ok: false, code: 'OVERLOADED' }),
    recordAdoption: async () => ({ ok: false, code: 'OVERLOADED' }),
    recordEscalation: async () => ({ ok: false, code: 'OVERLOADED' }),
    contentImport: unavailableContentImportRepository(),
    close: async () => undefined,
  };
}

export function config(version = '0.3.0-int-api-test') {
  return parseApiRuntimeConfig({
    CUSTOMER_AGENT_PROFILE: 'test',
    AUTH_MODE: 'mock',
    CUSTOMER_AGENT_API_PORT: '0',
    CUSTOMER_AGENT_BUILD_VERSION: version,
  });
}
