import type { AccessDecision, QueryId, ReleaseId, ReleaseSnapshot, Scope } from '@customer-agent/unified-contracts';
import type { ContentIndexItem } from '../../src/query/content-pipeline.js';

export const releaseId = 'rel_synthetic_qry_001' as ReleaseId;
export const now = '2026-11-05T00:30:00.000Z';
export const sourceScope = {
  kind: 'source',
  tenantId: 'tenant_synthetic',
  appId: 'app_synthetic',
  brandId: 'brand_synthetic',
  shopId: 'shop_synthetic',
  domain: 'general',
  sourceId: 'source_synthetic',
} as Scope;

export function snapshot(itemCount = 3): ReleaseSnapshot {
  return {
    releaseId,
    sequence: 1,
    publishedAt: '2026-11-05T00:00:00.000Z',
    content: {
      state: 'ready',
      indexId: 'idx_synthetic_content_001',
      indexVersion: 1,
      itemCount,
      indexHash: 'a'.repeat(64),
    },
    sop: { state: 'empty', indexId: null, indexVersion: null, itemCount: 0, indexHash: null },
  };
}

export function item(index: number, overrides: Partial<ContentIndexItem> = {}): ContentIndexItem {
  return {
    releaseId,
    scriptId: `script_synthetic_${String(index).padStart(3, '0')}`,
    scriptVersion: 1,
    contentHash: String(index).repeat(64).slice(0, 64),
    title: `合成发货时效 ${String(index)}`,
    body: `合成发货原文 ${String(index)}`,
    questionTexts: ['什么时候发货', `合成发货 ${String(index)}`],
    platformScope: ['qianniu', 'douyin'],
    productScopeType: 'storewide',
    productScopeRefs: [],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
    scope: sourceScope,
    ...overrides,
  };
}

export function access(overrides: Partial<AccessDecision> = {}): AccessDecision {
  return {
    userId: 'usr_synthetic_agent' as AccessDecision['userId'],
    role: 'agent',
    state: 'allowed',
    allowedScopes: [{
      scope: sourceScope,
      actions: ['query'],
      validUntil: '2026-11-06T01:00:00.000Z',
    }],
    accessRevision: 1,
    factsVersion: 1,
    revocationGeneration: 0,
    policyVersion: 1,
    storeSetVersion: 1,
    resolvedAt: '2026-11-05T00:00:00.000Z',
    expiresAt: '2026-11-06T01:00:00.000Z',
    denyReason: null,
    ...overrides,
  };
}

export const queryId = 'query_synthetic_001' as QueryId;
