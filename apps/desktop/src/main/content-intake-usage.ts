import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseContractSchema, type components } from '@customer-agent/contracts';
import { parseContractSchema as parseSopSchema, type components as SopComponents } from '@customer-agent/contracts/sop-resource-disable';
import type { SOP_CANDIDATE_CONTRACT_SET_ID } from '@customer-agent/contracts/sop-candidates';
import { SOP_RESOURCE_CONTRACT } from '../shared/sop-unified';
import type { IntakeQueryInvalidation } from '../shared/content-intake-query';

type C = components['schemas'];
type Selection = Pick<C['IntakeEntitlementRequest'], 'shopId' | 'productIds' | 'scenarioIds'>;
export type IntakeQualification = {
  selection: Selection;
  entitlement: SopComponents['schemas']['IntakeEntitlement'];
  isCurrent(): boolean;
};
/** Structural subset of ProductSession. Tokens and actor identity never cross this port. */
export interface IntakeUsageSession {
  view(): { signedIn: boolean; sessionEpoch: number };
  subscribe(listener: () => void): () => void;
  request(epoch: number, path: string, options: {
    body?: unknown;
    signal: AbortSignal;
    maxResponseBytes?: number;
    headers?: { 'x-intake-contract-set': typeof SOP_RESOURCE_CONTRACT | typeof SOP_CANDIDATE_CONTRACT_SET_ID };
  }): Promise<{value: unknown}>;
}
import { ProductHttpError } from './product-http.ts';

/** The server distinguishes a closed facts window from a missing grant, and the two tell the
 * operator to do different things. Every path that turns a refusal into a local error has to
 * go through this mapping, or the distinction is lost on the way to the window. */
export function intakeAccessDenial(error: unknown): IntakeUsageError | null {
  if (!(error instanceof ProductHttpError)) return null;
  if (error.code === 'GONE' && (error.reason === 'NOT_FOUND' || error.reason === 'SCOPE_DENIED')) {
    return new IntakeUsageError('NO_PRINCIPAL');
  }
  if (error.reason === 'ORG_FACTS_UNAVAILABLE') return new IntakeUsageError('FACTS_EXPIRED');
  // The shop directory rewrites a closed window to its own expiry reason.
  if (error.reason === 'SHOP_DIRECTORY_EXPIRED') return new IntakeUsageError('FACTS_EXPIRED');
  if (error.reason === 'ROLE_CEILING') return new IntakeUsageError('ROLE_UNKNOWN');
  return null;
}

/** Only the reasons that mean "the facts window closed". The catalog refresh must not borrow
 * the principal and session mappings: a 404 on a page is not a missing principal. */
function intakeFactsDenial(error: unknown): IntakeUsageError | null {
  if (!(error instanceof ProductHttpError)) return null;
  if (error.reason === 'ORG_FACTS_UNAVAILABLE' || error.reason === 'SHOP_DIRECTORY_EXPIRED') {
    return new IntakeUsageError('FACTS_EXPIRED');
  }
  return null;
}

export class IntakeUsageError extends Error {
  constructor(readonly code: 'VALIDATION' | 'STALE' | 'EXPIRED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'UNAVAILABLE' | 'LIMIT' | 'CLIPBOARD_FAILED' | 'NO_PRINCIPAL' | 'FACTS_EXPIRED' | 'NO_GRANT' | 'ROLE_UNKNOWN') {
    super(`INTAKE_USAGE_${code}`);
  }
}
type CatalogEvent = IntakeQueryInvalidation | 'updated';
type Row = C['IntakeSnapshot']['faq'][number] & { key: string };
type Scalar = string | number | boolean | null;
const cloneScalars = <T extends Record<string, Scalar>>(fields: T): T => ({ ...fields });
export interface IntakeCatalog {
  /** Main-only handle: read/copy always recheck this exact qualification. No token in the projection. */
  read(): { releaseId: string; contextGeneration: number; validUntil: string; faq: Row[]; scopes: C['IntakeEntitlement']['scopes']; vocabulary: C['IntakeVocabulary'][] } | null;
  isLive(): boolean;
  copy(key: string, options?: { signal?: AbortSignal; stillShown?: () => boolean }): Promise<{ copied: true }>;
  preview(objectId: string): Promise<{ mime: string; bytes: Buffer }>;
}
const MAX_PAGES = 500;
const MAX_BYTES = 32 * 1024 * 1024;
const PAGE_LIMIT = '100';
const COPY_CHECK_TIMEOUT_MS = 5_000;

/** Owns current shop/selection, cancellation, complete-page assembly and native copy.
 * Consumed by sealed runners and the intake Query in configured workbench profiles.
 * Legacy announce/current remains a separate contract.
 * A normal new release does not revoke handles already shown in this context;
 * selection/session changes and definitive permission failures revoke them all.
 */
export class ContentIntakeUsage {
  private selection: Selection | null = null;
  private generation = 0;
  private faqCatalogGeneration = 0;
  private epoch: number;
  private request: AbortController | null = null;
  private catalog: IntakeCatalog | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private listeners = new Set<(event: CatalogEvent) => void>();
  private readonly unsubscribe: () => void;
  constructor(private readonly session: IntakeUsageSession, private readonly writeClipboard: (text: string) => void,
    private readonly now: () => number = Date.now, private readonly monotonic: () => number = () => performance.now()) {
    this.epoch = session.view().sessionEpoch;
    this.unsubscribe = session.subscribe(() => {
      const view = session.view();
      if (!view.signedIn || view.sessionEpoch !== this.epoch) {
        this.epoch = view.sessionEpoch; this.selection = null; this.generation++;
        this.invalidate();
      }
    });
  }
  subscribe(listener: (event: CatalogEvent) => void) {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  private emit(event: CatalogEvent) { for (const listener of this.listeners) listener(event); }
  private invalidate(reason: 'invalidated' | 'facts-expired' = 'invalidated') {
    this.faqCatalogGeneration++; this.request?.abort(); this.request = null; this.catalog = null;
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    this.emit(reason);
  }
  /** A selection intent only. Identity, generation and release authority are Main/API owned. */
  select(raw: unknown): number {
    if (this.disposed) throw new IntakeUsageError('STALE');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || Object.keys(raw).sort().join(',') !== 'productIds,scenarioIds,shopId') throw new IntakeUsageError('VALIDATION');
    let req: C['IntakeEntitlementRequest'];
    try { req = parseContractSchema('IntakeEntitlementRequest', { ...raw, contextGeneration: this.generation + 1, releaseId: null }); }
    catch { throw new IntakeUsageError('VALIDATION'); }
    this.generation = req.contextGeneration;
    this.selection = { shopId: req.shopId, productIds: [...req.productIds].sort(), scenarioIds: [...req.scenarioIds].sort() };
    this.invalidate(); return this.generation;
  }
  current(): IntakeCatalog | null {
    if (this.catalog && !this.catalog.isLive()) {
      this.catalog = null; if (this.timer) clearTimeout(this.timer); this.timer = null; this.emit('expired');
    }
    return this.catalog;
  }
  /** Stop incomplete work without extending or revoking completed qualifications. */
  cancelRefresh() { this.request?.abort(); this.request = null; }
  /** Main-only ordinary qualification for the current complete selection. */
  async qualify(signal: AbortSignal, purpose: 'faq' | 'sop' = 'faq'): Promise<IntakeQualification> {
    if (this.disposed || !this.selection) throw new IntakeUsageError('STALE');
    const view = this.session.view();
    if (!view.signedIn) throw new IntakeUsageError('UNAUTHORIZED');
    const epoch = view.sessionEpoch;
    const generation = this.generation;
    const faqGeneration = this.faqCatalogGeneration;
    const selection = structuredClone(this.selection);
    const response = await this.session.request(epoch, '/v1/intake/entitlements', {
      body: { ...selection, contextGeneration: generation, releaseId: null }, signal,
      ...(purpose === 'sop' ? { headers: { 'x-intake-contract-set': SOP_RESOURCE_CONTRACT } } : {}),
    });
    signal.throwIfAborted();
    const entitlement = purpose === 'sop'
      ? parseSopSchema('IntakeEntitlement', response.value)
      : parseContractSchema('IntakeEntitlement', response.value);
    if (entitlement.shopId !== selection.shopId || entitlement.contextGeneration !== generation
      || !entitlement.scopes.some(scope => scope.shopId === selection.shopId || (purpose === 'sop' && scope.shopId === null))
      || entitlement.scopes.some(scope => scope.shopId !== null && scope.shopId !== selection.shopId)) {
      throw new IntakeUsageError('FORBIDDEN');
    }
    const expires = Date.parse(entitlement.validUntil);
    const deadline = this.monotonic() + Math.max(0, expires - this.now());
    const isCurrent = () => {
      const current = this.session.view();
      return !this.disposed && !signal.aborted && current.signedIn && current.sessionEpoch === epoch
        && this.generation === generation
        && (purpose === 'sop' || this.faqCatalogGeneration === faqGeneration)
        && this.now() < expires && this.monotonic() < deadline;
    };
    if (!isCurrent()) throw new IntakeUsageError('STALE');
    return { selection, entitlement, isCurrent };
  }
  /** No partial snapshot escapes. Failure remains visible; an offline failure may
   * retain a previously completed handle only until its original deadline. */
  async refresh(): Promise<IntakeCatalog> {
    if (this.disposed || !this.selection) throw new IntakeUsageError('STALE');
    const view = this.session.view();
    if (!view.signedIn) { this.invalidate(); throw new IntakeUsageError('UNAUTHORIZED'); }
    const epoch = view.sessionEpoch, generation = this.generation, faqGeneration = this.faqCatalogGeneration;
    this.request?.abort(); const controller = new AbortController(); this.request = controller;
    const active = () => {
      const current = this.session.view();
      if (this.disposed || this.generation !== generation || this.faqCatalogGeneration !== faqGeneration
        || current.sessionEpoch !== epoch || !current.signedIn) return false;
      return true;
    };
    const assertRequest = () => {
      if (!active() || controller.signal.aborted || this.request !== controller) throw new IntakeUsageError('STALE');
    };
    try {
      const qualification = await this.qualify(controller.signal);
      const entitlement = parseContractSchema('IntakeEntitlement', qualification.entitlement);
      assertRequest();
      const expires = Date.parse(entitlement.validUntil);
      const monotonicDeadline = this.monotonic() + Math.max(0, expires - this.now());
      let expired = false;
      const live = () => {
        expired ||= this.now() >= expires || this.monotonic() >= monotonicDeadline;
        return !expired && active();
      };
      const vocabulary = new Map<string,C['IntakeVocabulary']>();
      const faq: Row[] = [], keys = new Set<string>(), cursors = new Set<string>(), mediaIds = new Set<string>();
      const byKey = new Map<string, { row: Row; cursor: string | null }>();
      const sourceIds = new Set(entitlement.scopes.map(s => s.sourceId));
      let cursor: string | null = null, bytes = 0;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES || bytes >= MAX_BYTES) throw new IntakeUsageError('LIMIT');
        if (!live()) throw new IntakeUsageError('EXPIRED');
        const query = new URLSearchParams({ entitlementId: entitlement.entitlementId, limit: PAGE_LIMIT, ...(cursor === null ? {} : { cursor }) });
        const response = await this.session.request(epoch, `/v1/intake/snapshot?${query}`, {
          signal: controller.signal, maxResponseBytes: MAX_BYTES - bytes,
        });
        assertRequest();
        if (!live()) throw new IntakeUsageError('EXPIRED');
        bytes += Buffer.byteLength(JSON.stringify(response.value) ?? '');
        if (bytes > MAX_BYTES) throw new IntakeUsageError('LIMIT');
        const snapshot = parseContractSchema('IntakeSnapshot', response.value);
        if (snapshot.entitlementId !== entitlement.entitlementId || snapshot.releaseId !== entitlement.releaseId
          || snapshot.contextGeneration !== generation || snapshot.sopNodes.length || snapshot.sopEdges.length
          || snapshot.media.some(item => !/^med_[0-9a-f]{64}$/.test(item.objectId) || !/^[0-9a-f]{64}$/.test(item.sha256))) {
          throw new IntakeUsageError('FORBIDDEN');
        }
        const pageVocabulary = new Map(snapshot.vocabulary.map(term => [JSON.stringify([term.id,term.displayVersion]),term]));
        for (const [id,term] of pageVocabulary) {
          if (!term.active || (vocabulary.has(id) && JSON.stringify(vocabulary.get(id)) !== JSON.stringify(term))) throw new IntakeUsageError('FORBIDDEN');
          vocabulary.set(id,term);
        }
        for (const row of snapshot.faq) {
          for (const ref of [...row.entry.productRefs,...row.entry.scenarioRefs]) {
            if (!pageVocabulary.has(JSON.stringify([ref.id,ref.displayVersion]))) throw new IntakeUsageError('FORBIDDEN');
          }
          const identity = JSON.stringify([row.sourceId, row.entry.businessEntryId]);
          if (!sourceIds.has(row.sourceId) || keys.has(identity)) throw new IntakeUsageError('FORBIDDEN');
          const stored = { ...row, key: randomUUID() };
          keys.add(identity); faq.push(stored); byKey.set(stored.key, { row: stored, cursor });
        }
        for (const item of snapshot.media) mediaIds.add(item.objectId);
        if (snapshot.nextCursor === null) break;
        if (!snapshot.faq.length || cursors.has(snapshot.nextCursor)) throw new IntakeUsageError('FORBIDDEN');
        cursors.add(snapshot.nextCursor); cursor = snapshot.nextCursor;
      }
      assertRequest();
      if (!live()) throw new IntakeUsageError('EXPIRED');
      const expire = () => {
        expired = true;
        if (this.catalog === catalog) {
          this.catalog = null; if (this.timer) clearTimeout(this.timer); this.timer = null; this.emit('expired');
        }
      };
      const assertCopyLive = () => {
        if (live()) return;
        if (active()) { expire(); throw new IntakeUsageError('EXPIRED'); }
        throw new IntakeUsageError('STALE');
      };
      const catalog: IntakeCatalog = {
        isLive: live,
        read: () => live() ? {
          releaseId: entitlement.releaseId,
          contextGeneration: generation,
          validUntil: entitlement.validUntil,
          faq: faq.map(({ entry, ...row }) => ({
            ...row satisfies Record<string, Scalar>,
            entry: {
              ...entry satisfies Record<Exclude<keyof Row['entry'], 'questions' | 'productRefs' | 'scenarioRefs'>, Scalar>,
              questions: entry.questions.map(cloneScalars),
              productRefs: entry.productRefs.map(cloneScalars),
              scenarioRefs: entry.scenarioRefs.map(cloneScalars),
            },
          })),
          scopes: structuredClone(entitlement.scopes),
          vocabulary: structuredClone([...vocabulary.values()]),
        } : null,
        copy: async (key, options) => {
          assertCopyLive();
          const target = byKey.get(key);
          if (!target) throw new IntakeUsageError('VALIDATION');
          if (options?.signal?.aborted || options?.stillShown?.() === false) throw new IntakeUsageError('STALE');
          const controller = new AbortController();
          let timedOut = false;
          const wallStarted = this.now(), monotonicStarted = this.monotonic();
          const deadlinePassed = () => {
            const wallElapsed = this.now() - wallStarted, monotonicElapsed = this.monotonic() - monotonicStarted;
            return timedOut || !Number.isFinite(wallElapsed) || wallElapsed < 0 || wallElapsed >= COPY_CHECK_TIMEOUT_MS
              || !Number.isFinite(monotonicElapsed) || monotonicElapsed < 0 || monotonicElapsed >= COPY_CHECK_TIMEOUT_MS;
          };
          const cancel = () => controller.abort();
          options?.signal?.addEventListener('abort', cancel, { once: true });
          const timer = setTimeout(() => { timedOut = true; controller.abort(); }, COPY_CHECK_TIMEOUT_MS);
          timer.unref?.();
          const interrupted = new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(new IntakeUsageError(timedOut ? 'UNAVAILABLE' : 'STALE')), { once: true });
          });
          try {
            const query = new URLSearchParams({ entitlementId: entitlement.entitlementId, limit: PAGE_LIMIT,
              ...(target.cursor === null ? {} : { cursor: target.cursor }) });
            const response = await Promise.race([
              this.session.request(epoch, `/v1/intake/snapshot?${query}`, { signal: controller.signal, maxResponseBytes: MAX_BYTES }),
              interrupted,
            ]);
            assertCopyLive();
            if (deadlinePassed()) throw new IntakeUsageError('UNAVAILABLE');
            if (controller.signal.aborted || options?.stillShown?.() === false) throw new IntakeUsageError('STALE');
            const snapshot = parseContractSchema('IntakeSnapshot', response.value);
            if (snapshot.entitlementId !== entitlement.entitlementId || snapshot.releaseId !== entitlement.releaseId
              || snapshot.contextGeneration !== generation || snapshot.sopNodes.length || snapshot.sopEdges.length || snapshot.media.length) {
              throw new IntakeUsageError('FORBIDDEN');
            }
            const matching = snapshot.faq.filter(row => row.sourceId === target.row.sourceId
              && row.entry.businessEntryId === target.row.entry.businessEntryId);
            const terms = new Set(snapshot.vocabulary.map(term => JSON.stringify([term.id, term.displayVersion])));
            if (matching.length !== 1 || !isDeepStrictEqual(matching[0]!.entry, target.row.entry)
              || snapshot.vocabulary.some(term => !term.active) || terms.size !== snapshot.vocabulary.length
              || [...target.row.entry.productRefs, ...target.row.entry.scenarioRefs]
                .some(ref => !terms.has(JSON.stringify([ref.id, ref.displayVersion])))) throw new IntakeUsageError('FORBIDDEN');
            // No asynchronous work between the final context check and the native write.
            assertCopyLive();
            if (controller.signal.aborted || options?.stillShown?.() === false) throw new IntakeUsageError('STALE');
            if (deadlinePassed()) throw new IntakeUsageError('UNAVAILABLE');
            try { this.writeClipboard(target.row.entry.answerText); } catch { throw new IntakeUsageError('CLIPBOARD_FAILED'); }
            return { copied: true };
          } catch (error) {
            // A cancelled or superseded copy must not invalidate a newer context.
            if (error instanceof IntakeUsageError && error.code === 'EXPIRED' && active()) throw error;
            if (!active() || options?.signal?.aborted || options?.stillShown?.() === false) throw new IntakeUsageError('STALE');
            assertCopyLive();
            if (deadlinePassed()) throw new IntakeUsageError('UNAVAILABLE');
            if (error instanceof IntakeUsageError && ['STALE', 'UNAVAILABLE', 'CLIPBOARD_FAILED'].includes(error.code)) throw error;
            const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
            const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : null;
            if (code === 'FORBIDDEN' && reason === 'LEASE_EXPIRED') { expire(); throw new IntakeUsageError('EXPIRED'); }
            if (code === 'UNAVAILABLE' || code === 'OVERLOADED' || code === 'RATE_LIMITED') throw new IntakeUsageError('UNAVAILABLE');
            const denial = intakeFactsDenial(error);
            this.invalidate(denial ? 'facts-expired' : 'invalidated');
            if (denial) throw denial;
            throw new IntakeUsageError(code === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'FORBIDDEN');
          } finally {
            clearTimeout(timer); options?.signal?.removeEventListener('abort', cancel);
          }
        },
        preview: async objectId => {
          if (!live()) throw new IntakeUsageError('STALE');
          // The active snapshot contract cannot list media. When it does, only those ids are local.
          if (!/^med_[0-9a-f]{64}$/.test(objectId) || (mediaIds.size > 0 && !mediaIds.has(objectId))) throw new IntakeUsageError('FORBIDDEN');
          const response = await this.session.request(epoch, `/v1/intake/preview?entitlementId=${entitlement.entitlementId}&objectId=${objectId}`, { signal: controller.signal });
          if (!live()) throw new IntakeUsageError('STALE');
          const value = response.value as { mime?: unknown; sha256?: unknown; bytesBase64?: unknown; url?: unknown };
          if (typeof value.mime !== 'string' || typeof value.sha256 !== 'string' || typeof value.bytesBase64 !== 'string' || 'url' in value) throw new IntakeUsageError('FORBIDDEN');
          const bytes = Buffer.from(value.bytesBase64, 'base64');
          if (bytes.toString('base64') !== value.bytesBase64) throw new IntakeUsageError('FORBIDDEN');
          return { mime: value.mime, bytes };
        },
      };
      this.catalog = catalog;
      if (this.timer) clearTimeout(this.timer);
      // Expiry belongs to this qualification, not to another in-flight refresh
      // or an older handle whose independent deadline is still valid.
      this.timer = setTimeout(expire, Math.max(0, expires - this.now()));
      this.timer.unref?.();
      this.emit('updated'); return catalog;
    } catch (error) {
      // A superseded request must not revoke the newer context when it returns late.
      if (!active() || controller.signal.aborted || this.request !== controller) throw new IntakeUsageError('STALE');
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : null;
      if (error instanceof IntakeUsageError && error.code === 'EXPIRED') throw error;
      // The server can observe this qualification's deadline before Main does.
      // Only that exact refusal is local; permission/session failures still revoke all handles.
      if (code === 'FORBIDDEN' && reason === 'LEASE_EXPIRED') throw new IntakeUsageError('EXPIRED');
      if (code === 'UNAVAILABLE' || code === 'OVERLOADED' || code === 'RATE_LIMITED') throw new IntakeUsageError('UNAVAILABLE');
      // Keep the server's reason before the generic fallback flattens it.
      const denial = intakeFactsDenial(error);
      if (denial) { this.invalidate('facts-expired'); throw denial; }
      this.invalidate();
      if (error instanceof IntakeUsageError) throw error;
      throw new IntakeUsageError(code === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'FORBIDDEN');
    } finally { if (this.request === controller) this.request = null; }
  }
  dispose() {
    this.disposed = true; this.unsubscribe(); this.invalidate(); this.listeners.clear();
  }
}
