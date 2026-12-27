import { contentDeadlineSql, snapshotSql } from './usage-sql.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { intakeView, isContractValidationError, isSopView, parseContractSchema, withIntakeView, type components } from './contract-view.js';
import type { AuthenticatedUser } from '../auth-service.js';
import { canonical, digest, SNAPSHOT_VOCABULARY_LIMIT, snapshotVocabularyKeys } from './material.js';
import { listPreviews, previewApplies, type LinkedPreview } from './linked-preview.js';
import { clock, createIntakeTransactions, lockProductSession, requireFresh, IntakeRejection, type IntakeResult, type IntakeTransaction, type Principal } from './transaction.js';
import { parseSopQueryBundle } from '../sop-unified-query-context.js';
import { SopQueryIntegrityError } from '../sop-unified-query-validation.js';
import { readCurrent, snapshotPage } from './sop-graph.js';

type C = components['schemas'];
export type IntakeSnapshotView = C['IntakeSnapshot'] | import('@customer-agent/contracts').components['schemas']['IntakeSnapshot'];
/** Immutable server-owned context, reconstructed from storage for every page.
 * Main owns its current selection; it never resends selection with pagination. */
type IntakeUsageContext = {
  sessionTokenHash: string; shopId: string; contextGeneration: number;
  productIds: string[]; scenarioIds: string[];
};
/** Internal trusted reader: list metadata only; open exactly one authorized row.
 * The opaque storage value belongs to the adapter and never crosses the wire. */
export type IntakePreviewItem = Omit<LinkedPreview, 'bytes'> & {
  sizeBytes: number; storage: unknown; operation?: string;
  effectiveFrom?: string | null; effectiveTo?: string | null;
};
export type IntakePreviewReader = {
  list(client: IntakeTransaction, context: { principalId: string; entitlementHash: string;
    sessionTokenHash: string; releaseId: string; sourceIds: ReadonlySet<string> }): Promise<readonly IntakePreviewItem[]>;
  read(item: IntakePreviewItem): Promise<Buffer>;
};
const memoryPreviewReader: IntakePreviewReader = {
  async list(_client, context) {
    return listPreviews(context.releaseId, context.sourceIds).map(item => ({ ...item,
      sizeBytes: item.bytes.length, storage: item.bytes }));
  },
  async read(item) {
    if (!Buffer.isBuffer(item.storage)) throw new IntakeRejection('FILE_INVALID', 'VALIDATION');
    return item.storage;
  },
};
type ScopeRow = { source_id: string; scope: C['IntakeSopSourceScope']; generation: string; mode_version: string; mode: string; until: Date | null };
type Lease = { entitlement_hash: string; release_id: string; shop_id: string; context_generation: string;
  contract_view?: 'legacy' | 'graph' | 'resource-disable';
  sop_continuation_hash?: string | null;
  principal_generation: string; issued_at: Date; valid_until: Date; expires_at: Date; client_id: string; source_binding_hash: string;
  product_ids: string[]; scenario_ids: string[] };

async function readLease(client: IntakeTransaction, who: Principal, hash: string, sessionHash: string) {
  const result = await client.query<Lease>({ name: 'intake-read-lease', text: `SELECT e.*,l.client_id,l.expires_at,l.source_binding_hash,c.product_ids,c.scenario_ids
    FROM content_intake.entitlements e JOIN public.snapshot_offline_leases l USING(lease_token_hash)
    JOIN content_intake.entitlement_contexts c USING(entitlement_hash)
    WHERE e.entitlement_hash=$1 AND e.principal_id=$2 AND e.user_id=$3 AND c.session_token_hash=$4` },
  [hash, who.id, who.userId, sessionHash]);
  return result.rows[0];
}

async function validateSelection(client: IntakeTransaction, ctx: IntakeUsageContext, scopes: ScopeRow[]) {
  const selected = [...ctx.productIds.map(id => ({id,kind:'product'})), ...ctx.scenarioIds.map(id => ({id,kind:'scenario'}))];
  if (!selected.length) return;
  const result = await client.query<{ count: string }>(`SELECT count(*) FROM jsonb_to_recordset($1::jsonb) selected(id text,kind text)
    JOIN content_intake.vocabulary v ON v.vocabulary_id=selected.id AND v.kind=selected.kind AND v.active
    JOIN content_intake.scopes s USING(scope_id)
    WHERE (s.shop_id=$2 OR s.shop_id IS NULL) AND EXISTS (SELECT 1 FROM jsonb_to_recordset($3::jsonb)
      allowed("tenantId" text,"appId" text,"brandId" text,domain text)
      WHERE s.tenant_id=allowed."tenantId" AND s.app_id=allowed."appId" AND s.brand_id=allowed."brandId" AND s.domain=allowed.domain)`,
  [JSON.stringify(selected), ctx.shopId, JSON.stringify(scopes.map(s => s.scope))]);
  if (Number(result.rows[0]!.count)!==selected.length) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');
}

// The old lease's opaque client identity is namespaced to this server-owned
// session/selection and the exact source generations. The private session hash
// is persisted only in entitlement_contexts; no bearer/lease token is exposed.
function binding(ctx: IntakeUsageContext, scopes: ScopeRow[]): string {
  return `intake:${digest(canonical({ ...ctx, sources: scopes.map(s =>
    [s.source_id, s.generation, s.mode_version]).sort((a,b) => a[0]! < b[0]! ? -1 : 1) }))}`;
}

async function scopesFor(client: IntakeTransaction, actor: Principal, shop: string, hash?: string): Promise<ScopeRow[]> {
  // One PostgreSQL instant for facts and the whole source set. Per-row clocks split
  // expiring grants. Rounding to JS milliseconds can put new facts in the future.
  const stamped = await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
  const at = stamped.rows[0]!.at;
  // A closed facts window is not a missing grant. Raising it here, before the set is read,
  // lets the operator read 资料资格过期了 instead of being told to ask for access.
  requireFresh(actor, Date.parse(at));
  const { rows } = await client.query<ScopeRow>({ name: 'intake-query-scopes', text: `SELECT src.source_id,src.revocation_generation AS generation,src.mode_version,src.mode,
    jsonb_build_object('tenantId',s.tenant_id,'appId',s.app_id,'brandId',s.brand_id,'shopId',s.shop_id,'domain',s.domain,'sourceId',src.source_id) AS scope,
    granted.until
    FROM content_intake.sources src JOIN content_intake.scopes s USING(scope_id)
    JOIN LATERAL (
      SELECT pg_catalog.max(allowed.valid_until) AS until
      FROM content_intake.authorization_sources($1,'query',$6) allowed
      WHERE allowed.scope_id=s.scope_id AND allowed.source_id=src.source_id
    ) granted ON TRUE
    WHERE s.tenant_id=$2 AND s.app_id=$3 AND (s.shop_id=$4 OR s.shop_id IS NULL)
      AND ($7::boolean OR s.domain<>'sop')
      AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM content_intake.entitlement_scopes es WHERE es.entitlement_hash=$5 AND es.source_id=src.source_id))
    ORDER BY src.source_id COLLATE "C"` }, [actor.id, actor.tenantId, actor.appId, shop, hash ?? null, at, intakeView() !== 'legacy']);
  if (hash) {
    const count = await client.query<{ count: string }>('SELECT count(*) FROM content_intake.entitlement_scopes WHERE entitlement_hash=$1', [hash]);
    if (Number(count.rows[0]!.count) !== rows.length || rows.some(s => !s.until || s.mode !== 'v2-preview')) {
      throw new IntakeRejection('PERMISSION_CHANGED', 'FORBIDDEN');
    }
  }
  const authorized = rows.filter(s => s.until && s.mode === 'v2-preview');
  const brands = new Set(authorized.filter(s => s.scope.shopId === shop).map(s => s.scope.brandId));
  if (!brands.size) throw new IntakeRejection('SCOPE_DENIED', 'NOT_FOUND');
  const selected = authorized.filter(s => brands.has(s.scope.brandId));
  if (selected.length !== rows.length && hash) throw new IntakeRejection('PERMISSION_CHANGED', 'FORBIDDEN');
  if (intakeView() === 'unsupported') throw new IntakeRejection('UPGRADE_REQUIRED');
  for (const s of selected) client.validUntil(s.until!.getTime());
  return selected;
}

export type PreparedIntakeSelection = { ctx: IntakeUsageContext; scopes: ScopeRow[]; until: number; binding: string };

/** Resolves live session, selection and the complete current scope projection.
 * It neither selects current content nor issues a lease. Historical SOP use adds
 * its locked, pinned publication checks after this same authority boundary. */
export async function prepareIntakeSelection(client: IntakeTransaction, who: Principal, actor: AuthenticatedUser,
  request: Pick<C['IntakeEntitlementRequest'], 'shopId' | 'contextGeneration' | 'productIds' | 'scenarioIds'>): Promise<PreparedIntakeSelection> {
  const session = await lockProductSession(client, actor);
  const ctx: IntakeUsageContext = { sessionTokenHash: session.hash, shopId: request.shopId,
    contextGeneration: request.contextGeneration, productIds: [...request.productIds].sort(), scenarioIds: [...request.scenarioIds].sort() };
  await client.query("SELECT pg_advisory_xact_lock(hashtext('cs_ai_content_publish'))");
  const scopes = await scopesFor(client, who, ctx.shopId);
  await validateSelection(client, ctx, scopes);
  const until = Math.min(who.validUntil, session.validUntil, await clock(client) + 300_000, ...scopes.map(scope => scope.until!.getTime()));
  client.validUntil(until);
  return { ctx, scopes, until, binding: binding(ctx, scopes) };
}

async function registerIntakeEntitlement(client: IntakeTransaction, who: Principal, prepared: PreparedIntakeSelection,
  lease: { hash: string; releaseId: string; validUntil: number }, continuationHash: string | null = null): Promise<C['IntakeEntitlement']> {
  const { ctx, scopes } = prepared;
  const until = Math.min(prepared.until, lease.validUntil);
  if (until <= await clock(client)) throw new IntakeRejection('LEASE_EXPIRED', 'FORBIDDEN');
  client.validUntil(until);
  const id = `ite_${randomBytes(32).toString('hex')}`, hash = digest(id), graphView = isSopView();
  if (continuationHash && !graphView) throw new IntakeRejection('UPGRADE_REQUIRED');
  // Select the lease's original PostgreSQL issued_at without a Date round trip.
  // Legacy 83 has neither successor column. Its complete old insertion remains
  // valid while graph uses the same context/scope/lease registration owner.
  await client.query(`INSERT INTO content_intake.entitlements(entitlement_hash,principal_id,user_id,lease_token_hash,release_id,
    shop_id,context_generation,principal_generation,release_generation,issued_at,valid_until${graphView ? ',contract_view' : ''}${continuationHash ? ',sop_continuation_hash' : ''})
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,0,issued_at,$9${graphView ? ',$10' : ''}${continuationHash ? ',$11' : ''}
    FROM public.snapshot_offline_leases WHERE lease_token_hash=$4`,
  [hash, who.id, who.userId, lease.hash, lease.releaseId, ctx.shopId, ctx.contextGeneration, who.generation,
    new Date(until), ...(graphView ? [intakeView()] : []), ...(continuationHash ? [continuationHash] : [])]);
  await client.query('INSERT INTO content_intake.entitlement_scopes SELECT $1,unnest($2::text[])', [hash, scopes.map(scope => scope.source_id)]);
  await client.query(`INSERT INTO content_intake.entitlement_contexts(entitlement_hash,session_token_hash,product_ids,scenario_ids)
    VALUES ($1,$2,$3,$4)`, [hash, ctx.sessionTokenHash, ctx.productIds, ctx.scenarioIds]);
  return { entitlementId: id, releaseId: lease.releaseId, shopId: ctx.shopId, contextGeneration: ctx.contextGeneration,
    revocationGeneration: who.generation, validUntil: new Date(until).toISOString(), scopes: scopes.map(scope => scope.scope) };
}

/** The historical lease owner accepts only a locked active hash. It derives the
 * release itself, then this existing usage owner records fresh current scopes. */
export async function issueSopContinuationEntitlement(client: IntakeTransaction, who: Principal, prepared: PreparedIntakeSelection,
  continuationHash: string): Promise<{ kind: 'closed' } | { kind: 'issued'; entitlement: C['IntakeEntitlement'] }> {
  if (!isSopView()) throw new IntakeRejection('UPGRADE_REQUIRED');
  const response = await client.query<{ value: unknown }>(
    'SELECT content_intake.issue_sop_continuation_lease($1,$2,$3,$4,$5) AS value',
    [who.id, prepared.ctx.sessionTokenHash, continuationHash, prepared.binding, new Date(prepared.until)]);
  const value = response.rows[0]?.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
  const lease = value as Record<string, unknown>;
  if (lease.kind === 'closed') return { kind: 'closed' };
  if (lease.kind !== 'issued' || typeof lease.validUntil !== 'string' || !Number.isFinite(Date.parse(lease.validUntil))) {
    throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
  }
  const entitlement = await registerIntakeEntitlement(client, who, prepared, { hash: parseContractSchema('IntakeSopHash', lease.leaseHash),
    releaseId: parseContractSchema('IntakeSopId', lease.releaseId), validUntil: Date.parse(lease.validUntil) }, continuationHash);
  return { kind: 'issued', entitlement };
}

export type PreparedIntakeUsage = PreparedIntakeSelection & { release: string };
export type ExistingEntitlementUse = PreparedIntakeUsage & {
  entitlement: C['IntakeEntitlement'];
  sessionValidUntil: number;
};

/** Reuses the selected ordinary entitlement without issuing another lease. */
export async function readCurrentIntakeEntitlement(client: IntakeTransaction, who: Principal,
  actor: AuthenticatedUser, entitlementId: string): Promise<ExistingEntitlementUse> {
  const session = await lockProductSession(client, actor), hash = digest(entitlementId);
  const lease = await readLease(client, who, hash, session.hash);
  if (!lease || lease.sop_continuation_hash || lease.contract_view !== intakeView()) {
    throw new IntakeRejection('SCOPE_DENIED', 'FORBIDDEN');
  }
  if (Number(lease.principal_generation) !== who.generation) throw new IntakeRejection('PERMISSION_CHANGED', 'FORBIDDEN');
  const ctx: IntakeUsageContext = { sessionTokenHash: session.hash, shopId: lease.shop_id,
    contextGeneration: Number(lease.context_generation), productIds: lease.product_ids, scenarioIds: lease.scenario_ids };
  await client.query("SELECT pg_advisory_xact_lock(hashtext('cs_ai_content_publish'))");
  const scopes = await scopesFor(client, who, ctx.shopId, hash);
  await validateSelection(client, ctx, scopes);
  if (lease.client_id !== binding(ctx, scopes)) throw new IntakeRejection('SCOPE_DENIED', 'FORBIDDEN');
  const current = await client.query<{ current_release_id: string }>('SELECT current_release_id FROM public.content_current WHERE id=1');
  if (current.rows[0]?.current_release_id !== lease.release_id) throw new IntakeRejection('BASE_CHANGED');
  let until = Math.min(lease.valid_until.getTime(), lease.expires_at.getTime(), session.validUntil, who.validUntil,
    ...scopes.map(scope => scope.until!.getTime()));
  if (until <= await clock(client)) throw new IntakeRejection('LEASE_EXPIRED', 'FORBIDDEN');
  until = Math.min(until, await releaseDeadline(client, lease.release_id, who.tenantId),
    await contentDeadline(client, lease.release_id, scopes, ctx, lease.issued_at.getTime()));
  const graph = await client.query<{ until: Date | null }>('SELECT content_intake.read_sop_graph_deadline($1,$2) AS until', [who.id, lease.release_id]);
  until = Math.min(until, graph.rows[0]?.until?.getTime() ?? Infinity);
  client.validUntil(until);
  return { ctx, scopes, until, release: lease.release_id, binding: binding(ctx, scopes),
    sessionValidUntil: session.validUntil, entitlement: {
    entitlementId, releaseId: lease.release_id, shopId: ctx.shopId, contextGeneration: ctx.contextGeneration,
    revocationGeneration: who.generation, validUntil: new Date(until).toISOString(), scopes: scopes.map(scope => scope.scope),
  } };
}

/** Current query preparation adds the existing whole-release gates to the
 * shared live selection. A historical continuation never enters this gate. */
export async function prepareIntakeUsage(client: IntakeTransaction, who: Principal, actor: AuthenticatedUser,
  request: C['IntakeEntitlementRequest']): Promise<PreparedIntakeUsage> {
  const prepared = await prepareIntakeSelection(client, who, actor, request);
  const current = await client.query<{ current_release_id: string }>('SELECT current_release_id FROM public.content_current WHERE id=1');
  const release = current.rows[0]?.current_release_id;
  if (!release) throw new IntakeRejection('SCOPE_DENIED', 'NOT_FOUND');
  if (request.releaseId !== null && request.releaseId !== release) throw new IntakeRejection('BASE_CHANGED');
  let until = Math.min(prepared.until, await releaseDeadline(client, release, who.tenantId),
    await contentDeadline(client, release, prepared.scopes, prepared.ctx, await clock(client)));
  if (isSopView()) {
    const graph = await client.query<{ until: Date | null }>('SELECT content_intake.read_sop_graph_deadline($1,$2) AS until', [who.id, release]);
    until = Math.min(until, graph.rows[0]!.until?.getTime() ?? Infinity);
  }
  client.validUntil(until);
  return { ...prepared, release, until };
}

export async function issuePreparedIntakeEntitlement(client: IntakeTransaction, who: Principal,
  prepared: PreparedIntakeUsage): Promise<C['IntakeEntitlement']> {
  const lease = await client.query<{ offline_lease_token: string; lease_expires_at: Date; release_id: string }>(
    'SELECT * FROM public.issue_snapshot_offline_lease($1,$2,300)', [prepared.binding, who.userId]);
  const issued = lease.rows[0]!;
  if (issued.release_id !== prepared.release) throw new IntakeRejection('BASE_CHANGED');
  return registerIntakeEntitlement(client, who, prepared, { hash: digest(issued.offline_lease_token),
    releaseId: issued.release_id, validUntil: issued.lease_expires_at.getTime() });
}

/** Whole-release approval dependencies are checked even when some sources are
 * outside this shop. A revoked inherited approval invalidates the whole release.
 * This only consumes local facts; refresh/remote I/O belongs to evidence.ts. */
export async function releaseDeadline(client: Pick<IntakeTransaction, 'query'>, releaseId: string, tenant: string): Promise<number> {
  const release = await client.query<{ ready: boolean; revoked: boolean }>({ name: 'intake-release-ready', text: `SELECT
    (gate.source_gate_ready AND public.owner_acceptance_release_content_ready(c.release_id)) AS ready,
    EXISTS (SELECT 1 FROM content_intake.release_revocations r WHERE r.release_id=c.release_id) AS revoked
    FROM content_intake.release_catalogs c JOIN public.content_releases cr USING(release_id)
    JOIN public.v_release_source_gate gate USING(release_id) WHERE c.release_id=$1 AND cr.tenant_id=$2` }, [releaseId, tenant]);
  if (!release.rows[0]) throw new IntakeRejection('SCOPE_DENIED', 'NOT_FOUND');
  if (release.rows[0].revoked) throw new IntakeRejection('APPROVAL_REVOKED', 'FORBIDDEN');
  if (!release.rows[0].ready) throw new IntakeRejection('SOURCE_MISMATCH', 'FORBIDDEN');
  // Current source bindings and immutable material remain mandatory for both
  // policies. A new lease cannot make an old mapping current again merely because
  // direct publication no longer has a short-lived approval observation.
  const provenance = await client.query({ name: 'intake-release-provenance', text: `SELECT 1 FROM (
      SELECT DISTINCT l.source_id,l.candidate_id,l.candidate_version FROM content_intake.release_lineage l WHERE l.release_id=$1
    ) l
    JOIN content_intake.candidate_versions c ON c.candidate_id=l.candidate_id AND c.version=l.candidate_version
    JOIN content_intake.sources s ON s.source_id=l.source_id
    LEFT JOIN content_intake.source_confirmations sc ON sc.candidate_id=c.candidate_id AND sc.candidate_version=c.version
      AND sc.evidence_version=c.source_evidence_version
    WHERE s.mode<>'v2-preview' OR s.current_mapping_version<>c.source_version OR c.state<>'published'
      OR sc.candidate_digest IS DISTINCT FROM c.digest OR sc.object_sha256 IS DISTINCT FROM c.file_sha256 LIMIT 1` }, [releaseId]);
  if (provenance.rowCount) throw new IntakeRejection('SOURCE_MISMATCH', 'FORBIDDEN');
  // Shared with both publication writers: old catalogs cannot bypass the full
  // family/root proof simply because their candidate predates this reader.
  try {
    await client.query('SELECT content_intake.assert_family_catalog($1::text)', [releaseId]);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ZA003' && error.message === 'SOURCE_MISMATCH') {
      throw new IntakeRejection('SOURCE_MISMATCH', 'FORBIDDEN');
    }
    throw error;
  }
  const facts = await client.query<{ invalid: boolean; until: Date | null }>({ name: 'intake-release-facts', text: `SELECT
    coalesce(bool_or(f.state IS DISTINCT FROM 'approved' OR f.checked_at>clock_timestamp()
      OR f.valid_until<=clock_timestamp() OR f.package_verified_sha256 IS DISTINCT FROM r.package_sha256),false) AS invalid,
    min(f.valid_until) AS until FROM (
      SELECT review_request_id FROM content_intake.release_lineage WHERE release_id=$1 AND publication_policy='approval-v1'
      UNION SELECT review_request_id FROM content_intake.release_rollback_lineage WHERE release_id=$1
    ) l
    LEFT JOIN content_intake.review_bindings r USING(review_request_id)
    LEFT JOIN content_intake.approval_current cur USING(review_request_id)
    LEFT JOIN content_intake.approval_facts f ON f.review_request_id=cur.review_request_id AND f.facts_version=cur.facts_version
    ` }, [releaseId]);
  if (facts.rows[0]!.invalid) throw new IntakeRejection('APPROVAL_UNAVAILABLE', 'FORBIDDEN');
  const owners = await client.query<{ until: Date | null }>({ name: 'intake-release-owners', text: `SELECT min(public.owner_acceptance_instant(a.record->'expires_at')) AS until
    FROM public.release_items i JOIN public.content_releases r USING(release_id)
    JOIN public.owner_acceptance_records a ON a.tenant_id=r.tenant_id AND a.record_sha256=i.owner_acceptance_record_sha256
    WHERE i.release_id=$1 AND i.review_mode='owner_acceptance'` }, [releaseId]);
  return Math.min(facts.rows[0]!.until?.getTime() ?? Infinity, owners.rows[0]!.until?.getTime() ?? Infinity);
}

async function contentDeadline(client: IntakeTransaction, release: string, scopes: ScopeRow[], ctx: IntakeUsageContext, now: number): Promise<number> {
  const { rows } = await client.query<{ until: Date | null }>({ name: 'intake-content-deadline', text: contentDeadlineSql },
  [release, scopes.map(s => s.source_id), new Date(now), ctx.productIds, ctx.scenarioIds]);
  // Include starts/ends of currently hidden overrides: a lease must expire
  // before its shop choice would switch to/from the generic family root.
  return rows[0]!.until?.getTime() ?? Infinity;
}

type Page = { entitlementId: string; cursor?: string; limit: number };
function page(raw: unknown): Page {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !['entitlementId','cursor','limit'].includes(k))) {
    throw new IntakeRejection('FILE_INVALID', 'VALIDATION');
  }
  const v = raw as Record<string,unknown>;
  const limit = v.limit === undefined ? 50 : v.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100
    || (v.cursor !== undefined && (typeof v.cursor !== 'string' || !v.cursor.length || v.cursor.length > 512))) {
    throw new IntakeRejection('FILE_INVALID', 'VALIDATION');
  }
  return { entitlementId: parseContractSchema('IntakeId',v.entitlementId), limit,
    ...(v.cursor === undefined ? {} : { cursor: v.cursor as string }) };
}
function cursor(raw: string | undefined, hash: string): [string,string] {
  if (raw === undefined) return ['',''];
  try {
    const decoded: unknown = JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length!==3 || decoded[0]!==hash
      || Buffer.from(JSON.stringify(decoded)).toString('base64url')!==raw) throw new Error('CURSOR_BINDING');
    return [parseContractSchema('IntakeId',decoded[1]),parseContractSchema('IntakeId',decoded[2])];
  } catch { throw new IntakeRejection('FILE_INVALID','VALIDATION'); }
}

function decodePreview(value: unknown) {
  const preview = value as { mime?: unknown; sha256?: unknown; bytesBase64?: unknown; url?: unknown; items?: unknown };
  if ('url' in preview) throw new IntakeRejection('FILE_INVALID','VALIDATION');
  if (Array.isArray(preview.items)) {
    if ('bytesBase64' in preview || 'mime' in preview) throw new IntakeRejection('FILE_INVALID','VALIDATION');
    return { items: preview.items.map(item => {
      if (!item || typeof item !== 'object') throw new IntakeRejection('FILE_INVALID','VALIDATION');
      const row = item as { objectId?: unknown; sha256?: unknown; url?: unknown };
      if (typeof row.objectId !== 'string' || !/^med_[0-9a-f]{64}$/.test(row.objectId)
        || typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.sha256) || 'url' in row) {
        throw new IntakeRejection('FILE_INVALID','VALIDATION');
      }
      return { objectId: row.objectId, sha256: row.sha256 };
    }) };
  }
  if (typeof preview.mime !== 'string' || typeof preview.sha256 !== 'string' || typeof preview.bytesBase64 !== 'string') {
    throw new IntakeRejection('FILE_INVALID','VALIDATION');
  }
  return { mime: preview.mime, sha256: preview.sha256, bytesBase64: preview.bytesBase64 };
}

/** The single usage owner hides deadlines, immutable pagination and white-list
 * projection. It shares the transaction/lease owners; there is no second current,
 * permission cache, remote approval call, legacy read adapter or runtime ACL. */

async function snapshotVocabulary(client: IntakeTransaction, faq: C['IntakeSnapshot']['faq'],
  graphs: Awaited<ReturnType<typeof readCurrent>>['graphs']): Promise<C['IntakeVocabulary'][]> {
  const refs=[...faq.flatMap(f=>[...f.entry.productRefs,...f.entry.scenarioRefs]),
    ...graphs.flatMap(g => [...g.payload.definition.header.applicability.productRefs,...g.payload.definition.header.applicability.scenarioRefs,
      ...g.payload.entries.flatMap(e => [...e.entry.productRefs,...e.entry.scenarioRefs]),
      ...g.payload.media.flatMap(m => [...m.applicability.productRefs,...m.applicability.scenarioRefs])])];
  if (!refs.length) return [];
  const vocabulary=await client.query<{ value: C['IntakeVocabulary'] }>(`SELECT DISTINCT jsonb_build_object('id',v.vocabulary_id,
    'kind',v.kind,'displayVersion',d.display_version,'displayName',d.display_name,'meaningDigest',v.meaning_digest,'active',v.active,
    'scope',jsonb_build_object('tenantId',s.tenant_id,'appId',s.app_id,'brandId',s.brand_id,'shopId',s.shop_id,'domain',s.domain,'sourceId',NULL)) AS value
    FROM jsonb_to_recordset($1::jsonb) ref(id text,"displayVersion" bigint)
    JOIN content_intake.vocabulary v ON v.vocabulary_id=ref.id
    JOIN content_intake.vocabulary_displays d ON d.vocabulary_id=ref.id AND d.display_version=ref."displayVersion"
    JOIN content_intake.scopes s USING(scope_id) ORDER BY value`,[JSON.stringify(refs)]);
  const expected=new Set(refs.map(r=>`${r.id}:${r.displayVersion}`));
  if (vocabulary.rows.length!==expected.size || vocabulary.rows.some(v=>!v.value.active)) throw new IntakeRejection('SOURCE_MISMATCH','FORBIDDEN');
  return vocabulary.rows.map(row => row.value);
}
export function createIntakeUsage(run: ReturnType<typeof createIntakeTransactions>, previewReader: IntakePreviewReader = memoryPreviewReader) {
  async function selectPreview(client: IntakeTransaction, who: Principal, actor: AuthenticatedUser, raw: unknown) {
    const query = raw as { entitlementId?: unknown; objectId?: unknown };
    const entitlementId = parseContractSchema('IntakeId', query.entitlementId);
    if (query.objectId !== undefined && (typeof query.objectId !== 'string' || !/^med_[0-9a-f]{64}$/.test(query.objectId))) {
      throw new IntakeRejection('FILE_INVALID','VALIDATION');
    }
    const hash = digest(entitlementId), {hash:sessionTokenHash,validUntil:sessionUntil}=await lockProductSession(client,actor);
    const lease = await readLease(client, who, hash, sessionTokenHash);
    if (!lease) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');
    if (lease.sop_continuation_hash) throw new IntakeRejection('SCOPE_DENIED', 'NOT_FOUND');
    const ctx: IntakeUsageContext={sessionTokenHash,shopId:lease.shop_id,contextGeneration:Number(lease.context_generation),
      productIds:lease.product_ids,scenarioIds:lease.scenario_ids};
    if (Number(lease.principal_generation)!==who.generation) throw new IntakeRejection('PERMISSION_CHANGED','FORBIDDEN');
    if (Math.min(lease.valid_until.getTime(),lease.expires_at.getTime())<=await clock(client)) throw new IntakeRejection('LEASE_EXPIRED','FORBIDDEN');
    const scopes=await scopesFor(client,who,ctx.shopId,hash);
    if (lease.client_id!==binding(ctx,scopes)) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cs_ai_content_publish'))");
    const until=Math.min(lease.valid_until.getTime(),lease.expires_at.getTime(),sessionUntil,who.validUntil,
      ...scopes.map(scope => scope.until!.getTime()),await releaseDeadline(client,lease.release_id,who.tenantId),
      await contentDeadline(client,lease.release_id,scopes,ctx,lease.issued_at.getTime()));
    client.validUntil(until);
    const sourceIds=new Set(scopes.map(scope=>scope.source_id));
    const at = lease.issued_at.getTime();
    const visible = (await previewReader.list(client, { principalId: who.id, entitlementHash: hash,
      sessionTokenHash, releaseId: lease.release_id, sourceIds })).filter(item => sourceIds.has(item.sourceId)
        && (item.operation === undefined || item.operation === 'upsert')
        && (item.effectiveFrom == null || Date.parse(item.effectiveFrom) <= at)
        && (item.effectiveTo == null || Date.parse(item.effectiveTo) > at)
        && previewApplies(item, ctx, scopes.some(scope => scope.source_id === item.sourceId && scope.scope.shopId === null)));
    // Applicability belongs to a row. Deduplicate shared bytes only after all
    // row filters; an invisible first row must not hide another visible row.
    const linked = new Map<string, IntakePreviewItem>();
    for (const item of visible) {
      const previous = linked.get(item.objectId);
      if (previous && (previous.sha256 !== item.sha256 || previous.mime !== item.mime || previous.sizeBytes !== item.sizeBytes)) {
        throw new IntakeRejection('FILE_INVALID', 'VALIDATION');
      }
      linked.set(item.objectId, item);
    }
    if (query.objectId === undefined) return { kind: 'list' as const, value: decodePreview({ items: [...linked.values()].map(({ objectId, sha256 }) => ({ objectId, sha256 })) }) };
    const item = linked.get(query.objectId);
    if (!item) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');
    return { kind: 'item' as const, item, validUntil: until };
  }
  return {
    issueEntitlement(actor: AuthenticatedUser, raw: unknown) {
      return run(actor,'entitlement',null,null,async (client,who) => {
        const req=parseContractSchema('IntakeEntitlementRequest',raw);
        const prepared = await prepareIntakeUsage(client, who, actor, req);
        return issuePreparedIntakeEntitlement(client, who, prepared);
      },v=>parseContractSchema('IntakeEntitlement',v));
    },
    async snapshot(actor: AuthenticatedUser, raw: unknown): Promise<IntakeResult<IntakeSnapshotView>> {
      const result = await run(actor,'snapshot',null,null,async (client,who) => {
        const req=page(raw), hash=digest(req.entitlementId), {hash:sessionTokenHash}=await lockProductSession(client,actor);
        const lease = await readLease(client, who, hash, sessionTokenHash);
        if (!lease) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');

        const ctx: IntakeUsageContext={sessionTokenHash,shopId:lease.shop_id,contextGeneration:Number(lease.context_generation),
          productIds:lease.product_ids,scenarioIds:lease.scenario_ids};
        if (Number(lease.principal_generation)!==who.generation) throw new IntakeRejection('PERMISSION_CHANGED','FORBIDDEN');
        if (Math.min(lease.valid_until.getTime(),lease.expires_at.getTime())<=await clock(client)) throw new IntakeRejection('LEASE_EXPIRED','FORBIDDEN');
        const leaseView = lease.contract_view ?? 'legacy';
        const scopes=await withIntakeView(leaseView, () => scopesFor(client,who,ctx.shopId,hash));
        if (lease.client_id!==binding(ctx,scopes)) throw new IntakeRejection('SCOPE_DENIED','NOT_FOUND');
        if (leaseView !== intakeView()) throw new IntakeRejection('UPGRADE_REQUIRED');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('cs_ai_content_publish'))");
        if (lease.sop_continuation_hash) {
          const until = Math.min(lease.valid_until.getTime(), lease.expires_at.getTime(), who.validUntil,
            ...scopes.map(scope => scope.until!.getTime()));
          client.validUntil(until);
          const rows = await client.query<{ value: unknown }>(
            'SELECT content_intake.read_sop_action_bundle($1,$2,$3,NULL::jsonb,$4,$5,false,$6) AS value',
            [who.id, sessionTokenHash, lease.sop_continuation_hash, hash, ctx.contextGeneration, new Date(until)]);
          const envelope = rows.rows[0]?.value;
          if (!envelope || typeof envelope !== 'object') throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
          if ('kind' in envelope && (envelope.kind === 'closed' || envelope.kind === 'expired')) return { kind: envelope.kind };
          if (!('kind' in envelope) || envelope.kind !== 'bundle' || !('bundle' in envelope)) throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
          let selected: ReturnType<typeof parseSopQueryBundle>;
          try { selected = parseSopQueryBundle(envelope.bundle); }
          catch (error) {
            if (error instanceof SopQueryIntegrityError || isContractValidationError(error)) throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
            throw error;
          }
          client.validUntil(selected.validUntil);
          if (selected.graphs.length !== 1 || selected.graphs[0]?.facts?.kind !== 'ready') throw new IntakeRejection('SOP_SNAPSHOT_INVALID');
          const graphs = selected.graphs.map(item => ({ graphDigest: item.graphDigest,
            payload: { ...item.graph, media: item.selectedMedia } }));
          const vocabulary = await snapshotVocabulary(client, [], graphs);
          return snapshotPage({ releaseId: lease.release_id, entitlementId: req.entitlementId, contextGeneration: ctx.contextGeneration,
            faq: [], vocabulary, graphs }, req.cursor, req.limit);
        }
        const until=Math.min(lease.valid_until.getTime(),lease.expires_at.getTime(),await releaseDeadline(client,lease.release_id,who.tenantId));
        const successor = isSopView();
        const after=successor ? ['',''] : cursor(req.cursor,hash);
        type Item = { source_id: string; business_entry_id: string; e: C['IntakeEntry'] & { operation: 'upsert' } };
        type PageRow = (Item | { e: null }) & { until: Date | null };
        const result = await client.query<PageRow>({ name: 'intake-page', text: snapshotSql }, [
          lease.release_id, scopes.map(s => s.source_id), lease.issued_at, ctx.productIds, ctx.scenarioIds,
          ...after, successor ? 5001 : req.limit + 1,
        ]);
        client.validUntil(Math.min(until, result.rows[0]!.until?.getTime() ?? Infinity));
        const items = result.rows.filter(row => row.e !== null);
        const rows=items.slice(0,successor ? 5000 : req.limit);
        let hasRefs=false;
        if (!successor) {
          const keys=new Set<string>();
          for (const [i,{e}] of rows.entries()) {
            if (!e.productRefs.length && !e.scenarioRefs.length) continue;
            for (const key of snapshotVocabularyKeys(e)) keys.add(key);
            if (keys.size>SNAPSHOT_VOCABULARY_LIMIT) {
              if (!i) throw new IntakeRejection('FILE_LIMIT','VALIDATION');
              rows.length=i;
              break;
            }
            hasRefs=true;
          }
        }
        const project = (e: Item['e']) => ({
          businessEntryId:e.businessEntryId,scriptVersion:e.scriptVersion,operation:e.operation,title:e.title,answerText:e.answerText,
          questions:e.questions.filter(q=>q.active),productRefs:e.productRefs,scenarioRefs:e.scenarioRefs,
          effectiveFrom:e.effectiveFrom,effectiveTo:e.effectiveTo,applicabilityNote:e.applicabilityNote,
          familySourceId:e.familySourceId,familyBusinessEntryId:e.familyBusinessEntryId,brandNonOverridable:e.brandNonOverridable,
          category:e.category,riskNote:e.riskNote,
        });
        const base={releaseId:lease.release_id,entitlementId:req.entitlementId,contextGeneration:ctx.contextGeneration};
        if (successor) {
          // SOP paginates after projection. Check even the entries outside the returned page.
          const faq=rows.map(({source_id,e})=>({sourceId:source_id,entry:parseContractSchema('IntakePublishedEntry',project(e))}));
          const graphs=(await readCurrent(client,who,hash)).graphs;
          const vocabulary=await snapshotVocabulary(client,faq,graphs);
          if (items.length > 5000) throw new IntakeRejection('FILE_LIMIT','VALIDATION');
          return snapshotPage({...base,faq,vocabulary,graphs},req.cursor,req.limit);
        }
        const last=rows.at(-1);
        const snapshot={...base,
          faq:rows.map(({source_id,e})=>({sourceId:source_id,entry:project(e)})),
          sopNodes:[],sopEdges:[],media:[],vocabulary:[],
          nextCursor:items.length>rows.length && last ? Buffer.from(JSON.stringify([hash,last.source_id,last.business_entry_id])).toString('base64url') : null };
        // All pages decode before commit. Validate earlier only when refs reach SQL.
        if (!hasRefs) return snapshot;
        const checked=parseContractSchema('IntakeSnapshot',snapshot);
        return {...checked,vocabulary:await snapshotVocabulary(client,checked.faq,[])};
      }, (value) => {
        if (value && typeof value === 'object' && 'kind' in value && (value.kind === 'closed' || value.kind === 'expired')) return { kind: value.kind };
        return parseContractSchema('IntakeSnapshot', value);
      });
      if (!result.ok) return result;
      if ('kind' in result.value) return { ok: false, code: 'CONFLICT', commit: 'committed',
        reason: result.value.kind === 'closed' ? 'SOP_RELEASE_CHANGED' : 'LEASE_EXPIRED', diagnosticId: `intake_${randomUUID()}` };
      return { ok: true, value: result.value };
    },
    async preview(actor: AuthenticatedUser, raw: unknown) {
      const selected = await run(actor,'preview',null,null,
        (client,who) => selectPreview(client,who,actor,raw), value => value as Awaited<ReturnType<typeof selectPreview>>);
      if (!selected.ok) return selected;
      if (selected.value.kind === 'list') return { ok: true as const, value: selected.value.value };
      const original = selected.value;
      // No database transaction or global content lock is held during file I/O.
      // Keep errors for the final transaction owner to normalize consistently.
      let read: { ok: true; bytes: Buffer } | { ok: false; error: unknown };
      try { read = { ok: true, bytes: await previewReader.read(original.item) }; }
      catch (error) { read = { ok: false, error }; }
      return run(actor,'preview',null,null,async (client,who) => {
        if (await clock(client) >= original.validUntil) throw new IntakeRejection('PERMISSION_CHANGED','FORBIDDEN');
        client.validUntil(original.validUntil);
        const current = await selectPreview(client,who,actor,raw);
        if (current.kind !== 'item' || current.item.objectId !== original.item.objectId
          || current.item.sourceId !== original.item.sourceId || current.item.sha256 !== original.item.sha256
          || current.item.mime !== original.item.mime || current.item.sizeBytes !== original.item.sizeBytes) {
          throw new IntakeRejection('MATERIAL_CHANGED');
        }
        if (!read.ok) throw read.error;
        const { bytes } = read, { item } = current;
        if (bytes.length !== item.sizeBytes || bytes.length > 5 * 1024 * 1024 || digest(bytes) !== item.sha256) {
          throw new IntakeRejection('FILE_INVALID','VALIDATION');
        }
        return { mime: item.mime, sha256: item.sha256, bytesBase64: bytes.toString('base64') };
      }, decodePreview);
    },
  };
}
