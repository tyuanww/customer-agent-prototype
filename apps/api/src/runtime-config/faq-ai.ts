import { exactEnvironmentValue, issue, type ApiConfigIssue, type ApiRuntimeEnvironment } from './issues.js';

export type FaqAiScope = Readonly<{ tenantId: string; appId: string; sourceId: string }>;
export type ManagedFaqAiBootstrap = Readonly<{ kind: 'managed-menokin-product' } & FaqAiScope>;

export const FAQ_AI_MODE_FIELD = 'INTAKE_FAQ_AI_MODE';
export const FAQ_AI_MANAGED_MODE = 'managed-menokin-product';
const SCOPE_FIELDS = ['INTAKE_FAQ_AI_TENANT_ID', 'INTAKE_FAQ_AI_APP_ID', 'INTAKE_FAQ_AI_SOURCE_ID'] as const;

export function parseManagedFaqAi(
  environment: ApiRuntimeEnvironment, issues: ApiConfigIssue[],
): ManagedFaqAiBootstrap | undefined {
  const mode = exactEnvironmentValue(environment, FAQ_AI_MODE_FIELD, issues);
  if (mode !== FAQ_AI_MANAGED_MODE) {
    if (mode !== undefined || (environment[FAQ_AI_MODE_FIELD] === undefined
      && SCOPE_FIELDS.some(field => environment[field] !== undefined))) {
      issues.push(issue(FAQ_AI_MODE_FIELD, mode === undefined ? 'missing' : 'invalid'));
    }
    return undefined;
  }

  const [tenantId, appId, sourceId] = SCOPE_FIELDS.map(field => {
    const value = environment[field];
    if (value === undefined) issues.push(issue(field, 'missing'));
    else if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) issues.push(issue(field, 'invalid'));
    else return value;
    return undefined;
  });
  if (tenantId === undefined || appId === undefined || sourceId === undefined) return undefined;
  return Object.freeze({ kind: FAQ_AI_MANAGED_MODE, tenantId, appId, sourceId });
}

export const FAQ_AI_STARTUP_CAUSES = {
  FAQ_AI_PURPOSE_UNAVAILABLE: 'faq_ai_purpose_unavailable',
  FAQ_AI_CONTRACT_MISMATCH: 'faq_ai_contract_mismatch',
  FAQ_AI_SOURCE_UNAVAILABLE: 'faq_ai_source_unavailable',
} as const;

export type FaqAiStartupCode = keyof typeof FAQ_AI_STARTUP_CAUSES;

export function faqAiStartupCause(code: string): string | undefined {
  return Object.entries(FAQ_AI_STARTUP_CAUSES).find(([key]) => key === code)?.[1];
}
