import type { ReleaseId, Scope } from '@customer-agent/unified-contracts';
import type { SopReleaseProjection } from '@customer-agent/content-intake';
import type { LoadedQueryRelease } from '../../src/integration/release.js';
import type { PreparedSearchOperation } from '../../src/search-routes.js';
import { item, snapshot } from '../query/fixtures.js';

export const releaseId = 'rel_int_api_http_001' as ReleaseId;
const scope = {
  kind: 'source',
  tenantId: 'synthetic-tenant',
  appId: 'synthetic-app',
  brandId: 'synthetic-brand',
  shopId: 'synthetic-shop',
  domain: 'product',
  sourceId: 'synthetic-source',
} as Scope;

export function loaded(
  sopProjection: SopReleaseProjection | null = null,
  sopReady = sopProjection !== null,
): LoadedQueryRelease {
  const shipping = item(1, {
    releaseId,
    scriptId: 'synthetic-source:shipping',
    contentHash: 'c'.repeat(64),
    title: '合成发货时效',
    body: '合成回答：今天发货。',
    questionTexts: ['什么时候发货'],
    scope,
  });
  const release = snapshot(1);
  return {
    snapshot: {
      ...release,
      releaseId,
      content: { ...release.content, indexId: `content:${releaseId}` },
      sop: sopReady
        ? { state: 'ready', indexId: `sop:${releaseId}`, indexVersion: 1, itemCount: 1, indexHash: 'b'.repeat(64) }
        : release.sop,
    },
    sourceBindingHash: 'd'.repeat(64),
    items: [shipping],
    candidates: new Map([[
      shipping.scriptId,
      {
        release_id: releaseId,
        script_id: 'shipping',
        script_version: 1,
        content_hash: shipping.contentHash,
        title: shipping.title,
        category: 'product',
        answer_text: shipping.body,
        platform_scope: ['qianniu', 'douyin'],
        product_scope_type: 'storewide',
        product_scope_refs: [],
        effective_from: shipping.effectiveFrom,
        effective_to: null,
        intent_taxonomy_version: 'itax_synthetic_v1',
        intent_id: 'intent_shipping',
        risk_level: 'low',
        risk_categories: [],
        has_conflict: false,
        placeholder_keys: [],
      },
    ]]),
    sourceScopes: [scope],
    sopProjection,
  };
}

export function sopProjection(severityOrder: SopReleaseProjection['severityOrder']): SopReleaseProjection {
  return {
    schemaVersion: 'sop-release-v1',
    releaseId,
    indexHash: 'b'.repeat(64),
    itemCount: 1,
    severityOrder,
    definitions: [{
      sopId: 'synthetic-allergy',
      sceneId: 'synthetic-allergy-scene',
      groupId: 'allergy',
      title: '合成过敏流程',
      entryStepId: 'step1',
      steps: [{
        stepId: 'step1',
        kind: 'instruction',
        sequence: 1,
        text: '合成流程话术',
        media: [],
      }],
      branches: [],
    }],
    searchEntries: [{
      entryId: 'classify-allergy',
      sceneId: 'synthetic-allergy-scene',
      stepId: 'step1',
      purpose: 'classify',
      text: '过敏流程',
      normalizedText: '过敏流程',
    }],
  };
}

export function searchRequest(
  queryText = '什么时候发货',
  userId = 'usr_synthetic_agent',
  platformSource: PreparedSearchOperation['platformSource'] = 'foreground_process',
): PreparedSearchOperation {
  return {
    actor: {
      user_id: userId,
      role: 'agent',
      auth_mode: 'mock',
    },
    requestId: 'request-123',
    queryId: '10000000-0000-4000-8000-000000000001',
    parentQueryId: null,
    interactionReason: 'original',
    collectionMode: 'synthetic',
    detectedPlatform: 'qianniu',
    platformSource,
    search: {
      normalizedQuery: queryText,
      platform: 'qianniu',
      productContextType: null,
      productContextRef: null,
      topK: 3,
    },
    queryTextRedacted: queryText,
    retainQueryText: false,
    redactionPolicyVersion: 'synthetic-redaction-v1',
    queryHash: 'a'.repeat(64),
    queryHashKeyVersion: 'hmac-log-v1',
    productContextRefHash: null,
    requestHashes: {
      currentVersion: 'hmac-idempotency-v1',
      hashes: { 'hmac-idempotency-v1': 'b'.repeat(64) },
    },
    sourceDenial: {
      denialKey: `sda_${'c'.repeat(64)}`,
      actorSubjectHash: 'd'.repeat(64),
      hashKeyVersion: 'hmac-log-v1',
      diagnosticId: `diag_${'e'.repeat(32)}`,
    },
  };
}
