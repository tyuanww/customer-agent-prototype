import {
  characterUnigramBigramTerms,
  compactAlphanumeric,
  prepareBm25,
  type PreparedBm25,
  type Bm25Parameters,
} from '@customer-agent/retrieval-core';
import {
  parseQueryOutcome,
  type ContentCandidate,
  type QueryAccessView,
  type QueryId,
  type QueryOutcome,
  type ReleaseId,
  type ReleaseSnapshot,
  type Scope,
} from '@customer-agent/unified-contracts';

/** A publish-time content row. `scope` belongs to the row, not to the query. */
export type ContentIndexItem = Readonly<{
  releaseId: ReleaseId;
  scriptId: string;
  scriptVersion: number;
  contentHash: string;
  title: string;
  body: string;
  questionTexts: readonly string[];
  platformScope: readonly ('qianniu' | 'douyin')[];
  productScopeType: 'storewide' | 'category' | 'sku';
  productScopeRefs: readonly string[];
  effectiveFrom: string;
  effectiveTo: string | null;
  scope: Scope;
}>;

export type ContentPipelineFailureReason =
  | 'cancelled'
  | 'release_mismatch'
  | 'content_empty'
  | 'weak_hit'
  | 'no_match'
  | 'out_of_scope';

export type ContentPipelineResult =
  | Readonly<{
      ok: true;
      content: Extract<QueryOutcome, { kind: 'content' }>;
    }>
  | Readonly<{
      ok: false;
      reason: ContentPipelineFailureReason;
    }>;

export type ContentPipelineQuery = Readonly<{
  queryId: QueryId;
  text: string;
  snapshot: ReleaseSnapshot;
  access: QueryAccessView;
  signal?: AbortSignal;
  platform?: 'qianniu' | 'douyin';
  productContextType?: 'category' | 'sku' | null;
  productContextRef?: string | null;
}>;

export type BoundedEnrichment = Readonly<{
  deadlineMs: number;
  run: (
    input: Readonly<{
      queryId: QueryId;
      text: string;
      deterministic: Readonly<{
        kind: 'content';
        queryId: QueryId;
        releaseId: ReleaseId;
        candidates: readonly Readonly<ContentCandidate>[];
      }>;
    }>,
    signal: AbortSignal,
  ) => Promise<void>;
}>;

export type EnrichmentScheduler = (callback: () => void) => void;

type PreparedDocument = Pick<ContentIndexItem,
  'scriptId' | 'title' | 'body' | 'platformScope' | 'productScopeType' | 'productScopeRefs' | 'scope'
> & Readonly<{
  questionText: string;
  evidenceText: string;
  from: number;
  until: number;
  copyHandle: string;
}>;

type PreparedContentIndex = Readonly<{
  view: PreparedContentIndexView;
  sequence: number;
  index: PreparedBm25;
  documents: readonly PreparedDocument[];
}>;

export type PreparedContentIndexView = Readonly<{
  releaseId: ReleaseId;
  indexId: string;
  indexVersion: number;
  indexHash: string;
  itemCount: number;
  copyHandleFor: (scriptId: string) => string;
}>;

export type ContentPipelineInspection = Readonly<{
  activationCount: number;
  queryCount: number;
  releaseId: ReleaseId | null;
  indexId: string | null;
  itemCount: number;
}>;

const K1 = 1.2;
const B = 0.75;
const MAX_ENRICHMENT_DEADLINE_MS = 5_000;
const FIELD_WEIGHTS = Object.freeze([
  Object.freeze({ field: 'title', weight: 3 }),
  Object.freeze({ field: 'question', weight: 2.5 }),
  Object.freeze({ field: 'body', weight: 1 }),
]);
const BM25_PARAMETERS: Bm25Parameters = Object.freeze({
  k1: K1,
  b: B,
  fieldWeights: FIELD_WEIGHTS,
});
const STOP_BIGRAMS = new Set([
  '什么', '怎么', '可以', '一下', '这个', '那个', '有没', '没有', '是不', '不是',
  '还是', '还有', '一个', '我们', '你们', '亲爱', '的话', '是否', '哪种',
]);
const PLATFORMS = new Set(['qianniu', 'douyin']);
const SCOPE_TYPES = new Set(['storewide', 'category', 'sku']);

const scheduleMacrotask: EnrichmentScheduler = (callback) => {
  const timer = setTimeout(callback, 0);
  timer.unref?.();
};

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function copyHandleFor(snapshot: ReleaseSnapshot, item: ContentIndexItem): string {
  if (item.releaseId !== snapshot.releaseId) {
    throw new Error(`content candidate release does not match the active release: ${item.scriptId}`);
  }
  if (!isNonEmpty(item.scriptId) || item.scriptId.length > 128) {
    throw new Error('content candidate id is invalid');
  }
  if (!Number.isSafeInteger(item.scriptVersion) || item.scriptVersion < 1) {
    throw new Error(`content candidate version is invalid: ${item.scriptId}`);
  }
  if (!/^[a-f0-9]{64}$/u.test(item.contentHash)) {
    throw new Error(`content candidate hash is invalid: ${item.scriptId}`);
  }
  return `copy:${snapshot.content.indexId}:${item.scriptId}:${String(item.scriptVersion)}:${item.contentHash}`;
}

function candidateQuestions(item: ContentIndexItem): string {
  if (!isNonEmpty(item.title) || !isNonEmpty(item.body)) {
    throw new Error(`content candidate title or body is empty: ${item.scriptId}`);
  }
  if (!Array.isArray(item.questionTexts) || item.questionTexts.some((text) => typeof text !== 'string')) {
    throw new Error(`content candidate questions are invalid: ${item.scriptId}`);
  }
  return item.questionTexts.filter(text => text.length > 0).join(' ');
}

function validateScope(item: ContentIndexItem): void {
  if (!Array.isArray(item.platformScope)
    || item.platformScope.length === 0
    || item.platformScope.some((platform) => !PLATFORMS.has(platform))) {
    throw new Error(`content candidate platform scope is invalid: ${item.scriptId}`);
  }
  if (!SCOPE_TYPES.has(item.productScopeType)
    || !Array.isArray(item.productScopeRefs)
    || item.productScopeRefs.some((value) => typeof value !== 'string')) {
    throw new Error(`content candidate product scope is invalid: ${item.scriptId}`);
  }
  if (item.scope === null || typeof item.scope !== 'object') {
    throw new Error(`content candidate access scope is invalid: ${item.scriptId}`);
  }
}

function prepareDocument(snapshot: ReleaseSnapshot, item: ContentIndexItem): PreparedDocument {
  const copyHandle = copyHandleFor(snapshot, item);
  const questionText = candidateQuestions(item);
  validateScope(item);
  const from = Date.parse(item.effectiveFrom);
  const until = item.effectiveTo === null ? Infinity : Date.parse(item.effectiveTo);
  if (!(from < until)) throw new Error(`content candidate effective window is invalid: ${item.scriptId}`);
  return Object.freeze({
    scriptId: item.scriptId,
    title: item.title,
    body: item.body,
    questionText,
    evidenceText: compactAlphanumeric(`${item.title}\n${questionText}`),
    from,
    until,
    copyHandle,
    platformScope: Object.freeze([...item.platformScope]),
    productScopeType: item.productScopeType,
    productScopeRefs: Object.freeze([...item.productScopeRefs]),
    scope: Object.freeze({ ...item.scope }),
  });
}

function buildPreparedIndex(
  snapshot: ReleaseSnapshot,
  items: readonly ContentIndexItem[],
): PreparedContentIndex {
  const { content } = snapshot;
  const { indexId, indexVersion, indexHash } = content;
  if (content.state !== 'ready' || indexId === null || indexVersion === null || indexHash === null) {
    throw new Error('content release index is not ready');
  }
  if (content.itemCount !== items.length) {
    throw new Error(`content release index item count mismatch: expected ${String(content.itemCount)}, got ${String(items.length)}`);
  }
  const copyHandles = new Map<string, string>();
  const documents = items.map(item => {
    const document = prepareDocument(snapshot, item);
    if (copyHandles.has(item.scriptId)) throw new Error(`duplicate content candidate id: ${item.scriptId}`);
    copyHandles.set(item.scriptId, document.copyHandle);
    return document;
  }).sort((left, right) => left.scriptId.localeCompare(right.scriptId));
  const index = prepareBm25(
    documents.map((document) => ({
      id: document.scriptId,
      fields: [
        { name: 'title', text: document.title },
        { name: 'question', text: document.questionText },
        { name: 'body', text: document.body },
      ],
    })),
    characterUnigramBigramTerms,
    BM25_PARAMETERS,
  );
  const view = Object.freeze({
    releaseId: snapshot.releaseId,
    indexId,
    indexVersion,
    indexHash,
    itemCount: documents.length,
    copyHandleFor(scriptId: string): string {
      const handle = copyHandles.get(scriptId);
      if (handle === undefined) throw new Error(`unknown content candidate: ${scriptId}`);
      return handle;
    },
  });
  return Object.freeze({ view, sequence: snapshot.sequence, index, documents: Object.freeze(documents) });
}

function matchesScopeId(allowed: string | undefined, actual: string | undefined): boolean {
  return allowed !== undefined && allowed === actual;
}

function scopeCovers(allowed: Scope, actual: Scope): boolean {
  if (allowed.tenantId !== actual.tenantId || allowed.appId !== actual.appId) return false;
  if (allowed.kind === 'tenant') return true;
  if (!matchesScopeId(allowed.brandId, actual.brandId)) return false;
  if (allowed.kind === 'brand') return true;
  if (!matchesScopeId(allowed.shopId, actual.shopId)) return false;
  if (allowed.kind === 'shop') return true;
  return allowed.domain === actual.domain && allowed.sourceId === actual.sourceId;
}

function matchesProduct(
  item: PreparedDocument,
  type: 'category' | 'sku' | null | undefined,
  ref: string | null | undefined,
): boolean {
  if (type === undefined) return true;
  if (type === null) return item.productScopeType === 'storewide';
  return item.productScopeType === type
    && typeof ref === 'string'
    && item.productScopeRefs.includes(ref);
}

// A grant can cover a release even when time, platform or product excludes every row.
// Only an entirely uncovered nonempty release is out of scope.
function eligibleDocuments(
  documents: readonly PreparedDocument[],
  input: ContentPipelineQuery,
  now: number,
): Uint8Array | null {
  const grants = input.access.scopes.filter(grant => now < Date.parse(grant.validUntil));
  const eligible = new Uint8Array(documents.length);
  let covered = false;
  documents.forEach((doc, index) => {
    if (!grants.some(grant => scopeCovers(grant.scope, doc.scope))) return;
    covered = true;
    if (now >= doc.from && now < doc.until
      && (input.platform === undefined || doc.platformScope.includes(input.platform))
      && matchesProduct(doc, input.productContextType, input.productContextRef)) {
      eligible[index] = 1;
    }
  });
  return covered || documents.length === 0 ? eligible : null;
}

function recall(
  prepared: PreparedContentIndex,
  input: ContentPipelineQuery,
  queryText: string,
  now: number,
): ContentPipelineResult {
  const eligible = eligibleDocuments(prepared.documents, input, now);
  if (eligible === null) return Object.freeze({ ok: false, reason: 'out_of_scope' });
  const queryTerms = characterUnigramBigramTerms(queryText);
  const ranked = prepared.index.rank(queryTerms, index => eligible[index] === 1);

  const evidence = queryTerms.filter(term => term.length >= 2 && !STOP_BIGRAMS.has(term));
  const seenBodies = new Set<string>();
  const selected: ContentCandidate[] = [];
  for (const hit of ranked) {
    const document = prepared.documents[hit.documentIndex]!;
    if (!evidence.some(term => document.evidenceText.includes(term))) continue;
    if (seenBodies.has(document.body)) continue;
    seenBodies.add(document.body);
    selected.push({
      candidateId: document.scriptId,
      title: document.title,
      body: document.body,
      copyHandle: document.copyHandle,
      rank: selected.length + 1,
    });
    if (selected.length === 3) break;
  }
  if (selected.length === 0) {
    return Object.freeze({ ok: false, reason: ranked.length ? 'weak_hit' : 'no_match' });
  }
  const content = parseQueryOutcome({
    kind: 'content',
    queryId: input.queryId,
    releaseId: prepared.view.releaseId,
    candidates: selected,
  });
  if (content.kind !== 'content') throw new Error('content pipeline produced a non-content outcome');
  return Object.freeze({ ok: true, content });
}

function scheduleEnrichment(
  enrichment: BoundedEnrichment | undefined,
  query: ContentPipelineQuery,
  deterministic: Extract<QueryOutcome, { kind: 'content' }>,
  schedule: EnrichmentScheduler,
): void {
  if (enrichment === undefined || query.signal?.aborted) return;
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  query.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, enrichment.deadlineMs);
  timer.unref?.();
  const cleanup = (): void => {
    clearTimeout(timer);
    query.signal?.removeEventListener('abort', cancel);
  };
  const frozen = Object.freeze({
    kind: 'content' as const,
    queryId: deterministic.queryId,
    releaseId: deterministic.releaseId,
    candidates: Object.freeze(deterministic.candidates.map((candidate) => Object.freeze({
      candidateId: candidate.candidateId,
      title: candidate.title,
      body: candidate.body,
      copyHandle: candidate.copyHandle,
      rank: candidate.rank,
    }))),
  });
  try {
    schedule(() => {
      if (controller.signal.aborted) {
        cleanup();
        return;
      }
      try {
        const work = enrichment.run({
          queryId: query.queryId,
          text: query.text,
          deterministic: frozen,
        }, controller.signal);
        void Promise.resolve(work).catch(() => undefined).finally(cleanup);
      } catch {
        cleanup();
      }
    });
  } catch {
    cleanup();
  }
}

function preparedMatchesSnapshot(
  prepared: PreparedContentIndex,
  snapshot: ReleaseSnapshot,
): boolean {
  return prepared.view.releaseId === snapshot.releaseId
    && prepared.sequence === snapshot.sequence
    && prepared.view.indexId === snapshot.content.indexId
    && prepared.view.indexVersion === snapshot.content.indexVersion
    && prepared.view.indexHash === snapshot.content.indexHash
    && prepared.view.itemCount === snapshot.content.itemCount;
}

/**
 * Owns ordinary content recall, fusion, admission and hydration. Ranking is
 * synchronous over the activation-time index; no request path rebuilds BM25.
 */
export class ContentPipeline {
  private prepared: PreparedContentIndex | null = null;
  private activationCount = 0;
  private queryCount = 0;
  private readonly now: () => Date;
  private readonly schedule: EnrichmentScheduler;
  private readonly enrichment: BoundedEnrichment | undefined;

  constructor(
    options: Readonly<{
      now?: () => Date;
      enrichment?: BoundedEnrichment;
      schedule?: EnrichmentScheduler;
    }> = {},
  ) {
    if (options.enrichment !== undefined
      && (!Number.isSafeInteger(options.enrichment.deadlineMs)
        || options.enrichment.deadlineMs < 1
        || options.enrichment.deadlineMs > MAX_ENRICHMENT_DEADLINE_MS)) {
      throw new Error('content enrichment deadline must be between 1 and 5000ms');
    }
    this.now = options.now ?? (() => new Date());
    this.schedule = options.schedule ?? scheduleMacrotask;
    this.enrichment = options.enrichment;
  }

  activate(
    snapshot: ReleaseSnapshot,
    items: readonly ContentIndexItem[],
  ): PreparedContentIndexView {
    this.prepared = buildPreparedIndex(snapshot, items);
    this.activationCount += 1;
    return this.prepared.view;
  }

  deactivate(): void {
    this.prepared = null;
  }

  inspect(): ContentPipelineInspection {
    const prepared = this.prepared;
    return Object.freeze({
      activationCount: this.activationCount,
      queryCount: this.queryCount,
      releaseId: prepared?.view.releaseId ?? null,
      indexId: prepared?.view.indexId ?? null,
      itemCount: prepared?.view.itemCount ?? 0,
    });
  }

  async query(input: ContentPipelineQuery): Promise<ContentPipelineResult> {
    this.queryCount += 1;
    if (input.signal?.aborted) return Object.freeze({ ok: false, reason: 'cancelled' });
    const prepared = this.prepared;
    if (prepared === null || !preparedMatchesSnapshot(prepared, input.snapshot)) {
      return Object.freeze({ ok: false, reason: 'release_mismatch' });
    }
    if (input.snapshot.content.state !== 'ready') {
      return Object.freeze({ ok: false, reason: 'content_empty' });
    }
    const text = input.text.trim();
    if (!text) return Object.freeze({ ok: false, reason: 'no_match' });
    const result = recall(prepared, input, text, this.now().valueOf());
    if (result.ok) scheduleEnrichment(this.enrichment, input, result.content, this.schedule);
    return result;
  }
}
