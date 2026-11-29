#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

const ALL_ACTIONS = Object.freeze([
  'query', 'content-manage', 'import', 'source-confirm', 'review', 'publish', 'candidate-cancel', 'rollback',
]);
const FAQ_ROOT_ACTIONS = Object.freeze(['content-manage', 'import', 'source-confirm', 'review', 'publish']);
const FAQ_DOMAINS = Object.freeze(['presale', 'campaign', 'aftersale', 'product']);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DEFAULT_REASON = '运营主账号的根授权：由受控 bootstrap 写入，用于逐个授权他人。';

export function parseArguments(argv) {
  const options = { dryRun: false, actions: ALL_ACTIONS, scopes: null, sources: null,
    expiresDays: 30, reason: DEFAULT_REASON, principal: null, repairPolicy: null,
    renewQueryRoots: false, renewFaqRoots: false, allowFaqSourceAllocation: false, grantIds: null };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (seen.has(argument)) throw new Error(`duplicate option ${argument}`);
    seen.add(argument);
    if (argument === '--dry-run') { options.dryRun = true; continue; }
    if (argument === '--renew-query-roots') { options.renewQueryRoots = true; continue; }
    if (argument === '--renew-faq-roots') { options.renewFaqRoots = true; continue; }
    if (argument === '--allow-faq-source-allocation') { options.allowFaqSourceAllocation = true; continue; }
    if (!['--principal', '--actions', '--scopes', '--sources', '--expires-days', '--reason', '--repair-query-policy', '--grant-ids'].includes(argument)) {
      throw new Error(`unknown argument ${argument}`);
    }
    const value = argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`${argument} needs a value`);
    if (argument === '--principal') options.principal = value;
    else if (argument === '--expires-days') options.expiresDays = Number(value);
    else if (argument === '--reason') options.reason = value.trim();
    else if (argument === '--repair-query-policy') {
      const versions = /^([1-9][0-9]{0,18}):([1-9][0-9]{0,18})$/.exec(value);
      if (!versions || BigInt(versions[2]) !== BigInt(versions[1]) + 1n || BigInt(versions[2]) > 9_223_372_036_854_775_807n) {
        throw new Error('--repair-query-policy requires consecutive old:current versions');
      }
      options.repairPolicy = { from: versions[1], to: versions[2] };
    }
    else {
      const list = value.split(',').map(item => item.trim());
      if (list.some(item => !IDENTIFIER.test(item))) throw new Error(`invalid list ${argument}`);
      if (argument === '--grant-ids') {
        if (new Set(list).size !== list.length) throw new Error('duplicate grant id');
        options.grantIds = list.sort();
      } else {
        options[argument.slice(2)] = [...new Set(list)].sort();
      }
    }
  }
  if (!options.principal || !IDENTIFIER.test(options.principal)) throw new Error('--principal must be a principal id');
  if (!Number.isInteger(options.expiresDays) || options.expiresDays < 1 || options.expiresDays > 365) {
    throw new Error('--expires-days must be an integer from 1 to 365');
  }
  if (options.actions.some(action => !ALL_ACTIONS.includes(action))) throw new Error('unknown action');
  if ([...options.reason].length < 1 || [...options.reason].length > 512) throw new Error('reason must contain 1 to 512 characters');
  if (options.sources && (!seen.has('--actions') || !seen.has('--scopes'))) {
    throw new Error('--sources requires explicit --actions and --scopes');
  }
  if (options.allowFaqSourceAllocation && !options.renewFaqRoots) {
    throw new Error('--allow-faq-source-allocation requires --renew-faq-roots');
  }
  if (options.renewFaqRoots) {
    if (options.repairPolicy || options.renewQueryRoots || !options.grantIds
      || !['--actions', '--scopes', '--sources', '--expires-days', '--reason'].every(flag => seen.has(flag))
      || options.actions.some(action => !FAQ_ROOT_ACTIONS.includes(action))) {
      throw new Error('FAQ renewal requires exact grant IDs, scopes, FAQ sources and actions, explicit days and a reason');
    }
  } else if (options.repairPolicy || options.renewQueryRoots || options.grantIds) {
    if (Number(Boolean(options.repairPolicy)) + Number(options.renewQueryRoots) !== 1
      || !options.grantIds || !options.sources || !options.scopes
      || options.actions.length !== 1 || options.actions[0] !== 'query'
      || !seen.has('--reason') || seen.has('--expires-days') !== options.renewQueryRoots
      || options.grantIds.length !== options.sources.length) {
      throw new Error('query policy repair or renewal requires exact grant IDs, scopes, sources, query action and a reason; renewal requires explicit days');
    }
  }
  return options;
}

async function qualifiedAdmin(client, id) {
  const { rows } = await client.query(`
    SELECT p.*, f.department_ids, f.job_id, f.valid_until,
      (f.enabled AND f.checked_at<=clock_timestamp() AND clock_timestamp()<f.valid_until) AS fresh,
      post.department_id AS post_department, post.job_id AS post_job,
      content_intake.password_login_allowed(b.binding_id) AS login_allowed,
      ARRAY(SELECT DISTINCT r.role FROM content_intake.role_rules r
        WHERE r.tenant_id=p.tenant_id AND r.app_id=p.app_id
          AND r.department_id=ANY(f.department_ids) AND r.job_id=f.job_id) AS roles
    FROM content_intake.principals p
    JOIN content_intake.principal_facts f
      ON f.principal_id=p.principal_id AND f.facts_version=p.current_facts_version
    JOIN backend_identity.subject_bindings b ON b.user_id=p.user_id
    JOIN public.app_users account ON account.user_id=p.user_id AND account.role='owner' AND account.is_active
    JOIN content_intake.seat_posts post
      ON post.principal_id=p.principal_id AND post.tenant_id=p.tenant_id AND post.app_id=p.app_id
    WHERE p.principal_id=$1 AND p.identity_scope='production-admin'
      AND b.enabled AND b.provider='synthetic' AND b.role='owner'`, [id]);
  const admin = rows[0];
  if (rows.length !== 1 || !admin.login_allowed) throw new Error('unique enabled production-admin and controlled post required');
  if (!admin.fresh) throw new Error('production-admin facts expired or disabled');
  if (admin.roles.length !== 1 || admin.roles[0] !== 'director'
    || admin.post_job !== 'job-master-account' || admin.job_id !== admin.post_job
    || admin.department_ids.length !== 1 || admin.department_ids[0] !== admin.post_department) {
    throw new Error('facts must match the controlled master post');
  }
  return admin;
}

async function planGrant(client, admin, item, at, effective) {
  const { rows } = await client.query(`SELECT *,
      (revoked_at IS NULL AND starts_at<=$5 AND expires_at>$5 AND steward_id IS NOT NULL) AS live
    FROM content_intake.grants
    WHERE recipient_id=$1 AND kind=$2 AND scope_id=$3 AND action=$4
      AND (source_id IS NOT DISTINCT FROM $6 OR ($6::text IS NOT NULL AND source_id IS NULL))
    ORDER BY grant_id`, [admin.principal_id, item.kind, item.scopeId, item.action, at, item.sourceId]);
  const root = rows.find(row => row.parent_grant_id === null && row.live
    && (item.kind !== 'business' || (item.action !== 'query'
      || (row.source_id === item.sourceId && row.policy_version === effective?.policy_version
        && row.store_set_version === effective?.store_set_version))));
  if (root && (item.kind !== 'business' || effective)) {
    return { ...item, decision: 'keep', existingGrantId: root.grant_id,
      existingStartsAt: root.starts_at, existingExpiresAt: root.expires_at };
  }
  if (rows.length) throw new Error(`existing authority requires review: ${item.kind}/${item.scopeId}/${item.sourceId ?? '*'}/${item.action}`);
  if (effective) throw new Error('effective source without a provable root requires review');
  return { ...item, decision: 'create', existingGrantId: null };
}

async function repairQueryPolicy(client, options, admin, stamp) {
  const { from, to } = options.repairPolicy;
  if (stamp.policy_version !== to) throw new Error('QUERY_POLICY_VERSION_CHANGED');
  const home = [admin.tenant_id, admin.app_id];
  if (!options.dryRun) {
    await client.query(`SELECT grant_id FROM content_intake.grants WHERE grant_id=ANY($1::text[])
      ORDER BY grant_id FOR UPDATE`, [options.grantIds]);
  }
  const { rows } = await client.query(`SELECT g.grant_id, g.source_id, g.policy_version
    FROM content_intake.production_admin_query_roots($1, $2, clock_timestamp()) root
    JOIN content_intake.grants g USING (grant_id)
    WHERE g.grant_id=ANY($3::text[]) AND g.recipient_id=$4
      AND (g.policy_version=$5 OR (g.policy_version=$6 AND EXISTS (
        SELECT 1 FROM content_intake.grant_history h
        WHERE h.grant_id=g.grant_id AND h.version=g.version-1 AND h.record->>'policy_version'=$5::text
      )))`, [...home, options.grantIds, admin.principal_id, from, to]);
  if (rows.length !== options.grantIds.length
    || rows.map(row => row.source_id).sort().some((source, index) => source !== options.sources[index])) {
    throw new Error('QUERY_POLICY_ROOTS_INELIGIBLE');
  }
  const pending = rows.filter(row => row.policy_version === from);
  if (!options.dryRun && pending.length) {
    const updated = await client.query(`UPDATE content_intake.grants g
      SET policy_version=$5, version=g.version+1, last_change_reason=$6
      FROM content_intake.production_admin_query_roots($1, $2, clock_timestamp()) root
      WHERE g.grant_id=root.grant_id AND g.grant_id=ANY($3::text[]) AND g.policy_version=$4`,
    [...home, pending.map(row => row.grant_id), from, to, options.reason]);
    if (updated.rowCount !== pending.length) throw new Error('QUERY_POLICY_ROOTS_INELIGIBLE');
  }
  if (!options.dryRun) {
    const available = await client.query(`SELECT DISTINCT source_id
      FROM content_intake.authorization_sources($1, 'query', clock_timestamp())
      WHERE source_id=ANY($2::text[])`, [admin.principal_id, options.sources]);
    if (available.rowCount !== options.sources.length) throw new Error('QUERY_POLICY_POSTCONDITION_FAILED');
  }
  return {
    status: options.dryRun ? 'DRY_RUN' : 'DONE',
    counts: { selected: rows.length, wouldRestamp: pending.length, restamped: options.dryRun ? 0 : pending.length },
    reason: pending.length === 0 ? 'ALREADY_CURRENT' : options.dryRun ? 'ELIGIBLE' : 'RESTAMPED',
  };
}

async function countEffectiveQuerySources(client, admin, at = null) {
  const { rows } = await client.query(`
    WITH reading AS (SELECT coalesce($2::timestamptz, clock_timestamp()) AS at)
    SELECT a.scope_id, a.source_id, count(*)::int AS total
    FROM reading CROSS JOIN LATERAL content_intake.authorization_sources($1,'query',reading.at) a
    JOIN content_intake.store_set_members m ON m.tenant_id=$3 AND m.app_id=$4
      AND m.version=a.store_set_version AND m.scope_id=a.scope_id AND m.source_id=a.source_id
    WHERE m.content_valid_until>reading.at
    GROUP BY a.scope_id, a.source_id`, [admin.principal_id, at, admin.tenant_id, admin.app_id]);
  return (scopeId, sourceId) => rows.find(row => row.scope_id === scopeId && row.source_id === sourceId)?.total ?? 0;
}

async function planQueryRenewals(client, options, admin, stamp, signer, sources) {
  const { rows } = await client.query(`
    SELECT g.grant_id, g.scope_id, g.source_id, g.policy_version = $7 AS current_policy,
      m.content_valid_until >= $9 AS covers_term
    FROM content_intake.grants g
    JOIN content_intake.store_set_members m
      ON m.tenant_id=g.tenant_id AND m.app_id=g.app_id AND m.version=g.store_set_version
      AND m.scope_id=g.scope_id AND m.source_id=g.source_id
    WHERE g.grant_id=ANY($1::text[]) AND g.recipient_id=$2 AND g.steward_id=$2 AND g.issuer_id=$3
      AND g.tenant_id=$4 AND g.app_id=$5 AND g.kind='business' AND g.action='query'
      AND g.parent_grant_id IS NULL AND g.roster_job_id IS NULL AND g.revoked_at IS NULL
      AND g.expires_at<=$6 AND g.store_set_version=$8
      AND m.content_valid_until>$6
    ORDER BY g.grant_id${options.dryRun ? '' : ' FOR UPDATE OF g'}`,
  [options.grantIds, admin.principal_id, signer, admin.tenant_id, admin.app_id, stamp.at,
    stamp.policy_version, stamp.store_set_version, stamp.expires_at]);
  const targets = new Map(sources.map(source => [source.source_id, source.scope_id]));
  if (rows.length !== targets.size || new Set(rows.map(row => row.source_id)).size !== targets.size
    || rows.some(row => targets.get(row.source_id) !== row.scope_id)) {
    throw new Error('QUERY_RENEWAL_ROOTS_INELIGIBLE');
  }
  const effectiveCount = await countEffectiveQuerySources(client, admin, stamp.at);
  const plan = [];
  for (const row of rows) {
    const renewalKey = createHash('sha256').update(JSON.stringify([row.grant_id, options.reason, options.expiresDays])).digest('hex');
    const newGrantId = `grant_renew_${renewalKey}`;
    // The expired root stays on its original policy when the live renewal is restamped.
    const existing = await client.query(`
      SELECT g.starts_at, g.expires_at,
        (g.kind='business' AND g.action='query' AND g.issuer_id=$2 AND g.recipient_id=$3
        AND g.steward_id=$3 AND g.scope_id=$4 AND g.source_id=$5 AND g.reason=$6
        AND g.expires_at=g.starts_at+make_interval(days=>$7)
        AND g.policy_version=$8 AND g.store_set_version=$9
        AND g.parent_grant_id IS NULL AND g.roster_job_id IS NULL AND g.revoked_at IS NULL
        AND previous.expires_at<=g.starts_at AND g.starts_at<=$10 AND $10<g.expires_at
        AND initial.record->>'policy_version'=previous.policy_version::text
        AND initial.record->>'store_set_version'=previous.store_set_version::text) AS matches
      FROM content_intake.grants g
      JOIN content_intake.grants previous ON previous.grant_id=$11
      LEFT JOIN content_intake.grant_history initial ON initial.grant_id=g.grant_id AND initial.version=1
      WHERE g.grant_id=$1${options.dryRun ? '' : ' FOR UPDATE OF g'}`,
    [newGrantId, signer, admin.principal_id, row.scope_id, row.source_id, options.reason, options.expiresDays,
      stamp.policy_version, stamp.store_set_version, stamp.at, row.grant_id]);
    const kept = existing.rows[0];
    if (!kept && !row.current_policy) throw new Error('QUERY_RENEWAL_ROOTS_INELIGIBLE');
    if (effectiveCount(row.scope_id, row.source_id) !== (kept ? 1 : 0) || (kept && !kept.matches)) {
      throw new Error('QUERY_RENEWAL_CONFLICT');
    }
    if (!kept && !row.covers_term) throw new Error('QUERY_RENEWAL_SOURCE_WINDOW_TOO_SHORT');
    plan.push({ kind: 'business', action: 'query', scopeId: row.scope_id, sourceId: row.source_id,
      previousGrantId: row.grant_id, newGrantId, decision: kept ? 'keep' : 'create',
      existingGrantId: kept ? newGrantId : null,
      startsAt: kept ? kept.starts_at : stamp.at, expiresAt: kept ? kept.expires_at : stamp.expires_at });
  }
  return plan;
}

function faqRootKey(scopeId, sourceId, action, kind) {
  return [scopeId, sourceId, action, kind].join('/');
}

function canonicalFaqRoot(row, admin, signer) {
  return row.issuer_id === (row.kind === 'business' ? signer : admin.principal_id)
    && row.steward_id === admin.principal_id && row.revoked_at === null
    && row.parent_grant_id === null && row.roster_job_id === null
    && row.policy_version === null && row.store_set_version === null;
}

async function readFaqRoots(client, options, admin, at, ids) {
  return (await client.query(`
    WITH reading AS MATERIALIZED (SELECT coalesce($6::timestamptz, clock_timestamp()) AS at)
    SELECT g.*, g.expires_at<=reading.at AS expired,
      (g.starts_at<=reading.at AND reading.at<g.expires_at) AS live,
      g.expires_at=g.starts_at+make_interval(days=>$8) AS approved_duration
    FROM content_intake.grants g CROSS JOIN reading
    WHERE g.recipient_id=$1 AND g.tenant_id=$2 AND g.app_id=$3 AND g.scope_id=ANY($4::text[])
      AND g.action=ANY($5::text[]) AND g.kind IN ('allocation','business')
      AND (g.source_id IS NULL OR g.source_id=ANY($9::text[]))
      AND (g.grant_id=ANY($7::text[]) OR (g.revoked_at IS NULL AND g.expires_at>reading.at))
    ORDER BY g.grant_id`, [admin.principal_id, admin.tenant_id, admin.app_id, options.scopes,
    options.actions, at, ids, options.expiresDays, options.sources])).rows;
}

function planFaqReplacement(original, current, admin, signer, options, stamp) {
  if (current && (!canonicalFaqRoot(current, admin, signer) || !current.live
    || current.kind !== original.kind || current.scope_id !== original.scope_id
    || current.source_id !== original.source_id || current.action !== original.action
    || current.starts_at < original.expires_at || !current.approved_duration || current.reason !== options.reason)) {
    throw new Error('FAQ_RENEWAL_CONFLICT');
  }
  return { kind: original.kind, action: original.action, scopeId: original.scope_id, sourceId: original.source_id,
    previousGrantId: original.grant_id, decision: current ? 'keep' : 'create',
    existingGrantId: current?.grant_id ?? null, startsAt: current?.starts_at ?? stamp.at,
    expiresAt: current?.expires_at ?? stamp.expires_at };
}

function faqSuccessorId(kind, previousGrantId) {
  return `grant_${kind}_${createHash('sha256').update(previousGrantId).digest('hex')}`;
}

function planFaqSourceAllocation(business, current, scopeRoot, admin, signer, options) {
  if (current && (!canonicalFaqRoot(current, admin, signer) || !current.live || !current.approved_duration
    || current.kind !== 'allocation' || current.scope_id !== business.scopeId || current.source_id !== business.sourceId
    || current.action !== business.action || current.reason !== options.reason
    || current.starts_at.getTime() !== business.startsAt.getTime()
    || current.expires_at.getTime() !== business.expiresAt.getTime())) {
    throw new Error('FAQ_RENEWAL_CONFLICT');
  }
  return { kind: 'allocation', action: business.action, scopeId: business.scopeId, sourceId: business.sourceId,
    previousGrantId: null, basisBusinessGrantId: business.previousGrantId, overlappingScopeAllocationId: scopeRoot?.grant_id ?? null,
    newGrantId: faqSuccessorId('faq_source_allocation', business.previousGrantId),
    decision: current ? 'keep' : 'create', existingGrantId: current?.grant_id ?? null,
    startsAt: business.startsAt, expiresAt: business.expiresAt };
}

async function planFaqRenewals(client, options, admin, stamp, signer, sources) {
  // The older SOP alias shares the FAQ scope, template and rule, but has its own mapping marker.
  if (sources.some(source => !FAQ_DOMAINS.includes(source.domain) || !['v2-preview', 'v2-active'].includes(source.mode)
    || source.template_version !== 'faq-p1.1'
    || source.rule_version !== 'intake-p1.1' || source.mapping_version === 'sop-not-imported')) {
    throw new Error('FAQ_RENEWAL_SOURCE_INELIGIBLE');
  }
  // Each expired root has one successor. A later approval must name the latest expired root.
  const ids = options.grantIds.flatMap(id => [id, faqSuccessorId('renew_faq', id), faqSuccessorId('faq_source_allocation', id)]);
  const rows = await readFaqRoots(client, options, admin, stamp.at, ids);
  const byId = new Map(rows.map(row => [row.grant_id, row]));
  const originals = new Map();
  for (const id of options.grantIds) {
    const row = byId.get(id);
    if (!row?.source_id || !row.expired || !canonicalFaqRoot(row, admin, signer)) {
      throw new Error('FAQ_RENEWAL_ROOTS_INELIGIBLE');
    }
    const key = faqRootKey(row.scope_id, row.source_id, row.action, row.kind);
    if (originals.has(key)) throw new Error('FAQ_RENEWAL_ROOTS_INELIGIBLE');
    originals.set(key, row);
  }
  const replacement = original => {
    const newGrantId = faqSuccessorId('renew_faq', original.grant_id);
    return { ...planFaqReplacement(original, byId.get(newGrantId), admin, signer, options, stamp), newGrantId };
  };

  const plan = [];
  for (const {scope_id: scopeId, source_id: sourceId} of sources) {
    for (const action of options.actions) {
      const original = kind => originals.get(faqRootKey(scopeId, sourceId, action, kind));
      const matches = rows.filter(row => row.scope_id === scopeId && row.action === action
        && (row.source_id === sourceId || row.source_id === null));
      const businessRoot = original('business');
      const allocationRoot = original('allocation');
      if (!businessRoot) throw new Error('FAQ_RENEWAL_ROOTS_INELIGIBLE');
      const business = replacement(businessRoot);
      let allocation;
      if (allocationRoot) {
        allocation = replacement(allocationRoot);
      } else {
        const scopeRoots = matches.filter(row => row.kind === 'allocation' && row.source_id === null
          && row.live && canonicalFaqRoot(row, admin, signer));
        const [scopeRoot] = scopeRoots;
        const exact = byId.get(faqSuccessorId('faq_source_allocation', business.previousGrantId));
        if (scopeRoots.length > 1 || (!scopeRoot && !(options.allowFaqSourceAllocation && exact))) {
          throw new Error('FAQ_RENEWAL_ROOTS_INELIGIBLE');
        }
        if (options.allowFaqSourceAllocation && (exact || scopeRoot.expires_at < business.expiresAt)) {
          // A short scope allocation may already have children in other sources. Leave it intact.
          allocation = planFaqSourceAllocation(business, exact, scopeRoot, admin, signer, options);
        } else {
          allocation = { kind: 'allocation', action, scopeId, sourceId: null, coveredSourceId: sourceId,
            previousGrantId: null, newGrantId: null, decision: 'keep', existingGrantId: scopeRoot.grant_id,
            startsAt: scopeRoot.starts_at, expiresAt: scopeRoot.expires_at };
        }
      }
      if (allocation.startsAt > business.startsAt || allocation.expiresAt < business.expiresAt) {
        throw new Error('FAQ_RENEWAL_ALLOCATION_WINDOW_TOO_SHORT');
      }
      for (const item of [allocation, business]) {
        if (matches.some(row => row.kind === item.kind && row.grant_id !== item.existingGrantId
          && row.grant_id !== item.overlappingScopeAllocationId
          && row.revoked_at === null && !row.expired && row.starts_at < business.expiresAt)) {
          throw new Error('FAQ_RENEWAL_CONFLICT');
        }
        plan.push(item);
      }
    }
  }
  if (plan.filter(item => item.previousGrantId !== null).length !== originals.size) {
    throw new Error('FAQ_RENEWAL_ROOTS_INELIGIBLE');
  }
  return plan;
}

async function assertFaqRenewal(client, options, admin, signer, plan) {
  const ids = plan.map(item => item.existingGrantId ?? item.newGrantId);
  const persisted = new Map((await readFaqRoots(client, options, admin, null, ids)).map(row => [row.grant_id, row]));
  const effective = (await client.query(`
    WITH reading AS MATERIALIZED (SELECT clock_timestamp() AS at)
    SELECT requested.action, a.scope_id, a.source_id FROM reading
    CROSS JOIN unnest($2::text[]) requested(action)
    CROSS JOIN LATERAL content_intake.authorization_sources($1,requested.action,reading.at) a
    WHERE a.source_id=ANY($3::text[])`, [admin.principal_id, options.actions, options.sources])).rows;
  if (plan.some((item, index) => {
    const row = persisted.get(ids[index]);
    return !row?.live || !canonicalFaqRoot(row, admin, signer)
      || row.kind !== item.kind || row.action !== item.action
      || row.scope_id !== item.scopeId || row.source_id !== item.sourceId
      || row.starts_at.getTime() !== item.startsAt.getTime() || row.expires_at.getTime() !== item.expiresAt.getTime()
      || ((item.previousGrantId !== null || item.basisBusinessGrantId) && (!row.approved_duration || row.reason !== options.reason))
      || (item.kind === 'business' && effective.filter(a =>
        a.action === item.action && a.scope_id === item.scopeId && a.source_id === item.sourceId).length !== 1);
  })) throw new Error('FAQ_RENEWAL_POSTCONDITION_FAILED');
}

/** Owns the complete transaction. Call on an idle database-owner connection. */
export async function bootstrapIssuerAuthority(client, argv) {
  const options = parseArguments(argv);
  const renewal = options.renewQueryRoots || options.renewFaqRoots;
  await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${options.dryRun ? ' READ ONLY' : ''}`);
  try {
    const owner = await client.query(`SELECT current_user=pg_get_userbyid(datdba) AS allowed
      FROM pg_database WHERE datname=current_database()`);
    if (!owner.rows[0]?.allowed) throw new Error('database owner required');
    await client.query("SET LOCAL lock_timeout='10s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query('SELECT backend_review.lock_content()');
    if (!options.dryRun) await client.query(`LOCK TABLE backend_identity.subject_bindings, public.app_users,
      content_intake.principals, content_intake.principal_facts, content_intake.seat_posts,
      content_intake.role_rules, content_intake.policy_versions, content_intake.scopes,
      content_intake.sources, content_intake.source_mappings, content_intake.store_set_current,
      content_intake.store_set_members IN SHARE MODE`);
    if (options.renewFaqRoots && !options.dryRun) {
      // Keep direct grant writers from introducing an overlapping root between planning and commit.
      await client.query('LOCK TABLE content_intake.grants IN SHARE ROW EXCLUSIVE MODE');
    }
    const admin = await qualifiedAdmin(client, options.principal);
    const home = [admin.tenant_id, admin.app_id];
    const stamp = (await client.query(`SELECT pol.version AS policy_version, cur.version AS store_set_version,
      reading.at, reading.at+make_interval(days=>$3) AS expires_at
      FROM content_intake.policy_versions pol
      LEFT JOIN content_intake.store_set_current cur USING(tenant_id,app_id)
      CROSS JOIN (SELECT clock_timestamp() AS at) reading
      WHERE pol.tenant_id=$1 AND pol.app_id=$2`, [...home, options.expiresDays])).rows[0];
    if (!stamp) throw new Error('current policy required');
    const ceiling = await client.query(`SELECT action FROM unnest($1::text[]) action
      WHERE NOT content_intake.role_allows($2,action) OR NOT content_intake.role_may_allocate($2)`,
    [options.actions, admin.roles[0]]);
    if (ceiling.rows.length) throw new Error('requested actions exceed role ceiling');
    const scopes = (await client.query(`SELECT scope_id FROM content_intake.scopes
      WHERE tenant_id=$1 AND app_id=$2 AND ($3::text[] IS NULL OR scope_id=ANY($3)) ORDER BY scope_id`,
    [...home, options.scopes])).rows.map(row => row.scope_id);
    if (!scopes.length || options.scopes?.some(scope => !scopes.includes(scope))) throw new Error('scope outside principal home');
    const sources = options.sources ? (await client.query(`SELECT src.source_id,src.scope_id,
      s.domain,src.mode,m.template_version,m.rule_version,m.mapping_version
      FROM content_intake.sources src JOIN content_intake.source_mappings m
        ON m.source_id=src.source_id AND m.version=src.current_mapping_version
      JOIN content_intake.scopes s ON s.scope_id=src.scope_id
      WHERE src.source_id=ANY($1::text[]) AND src.scope_id=ANY($2::text[]) ORDER BY src.source_id`,
    [options.sources, scopes])).rows : [];
    if (options.sources && (sources.length !== options.sources.length
      || scopes.some(scope => !sources.some(source => source.scope_id === scope)))) {
      throw new Error('every source must belong to a selected scope and every scope must be used');
    }
    if (options.repairPolicy) {
      const result = await repairQueryPolicy(client, options, admin, stamp);
      await client.query(options.dryRun ? 'ROLLBACK' : 'COMMIT');
      return result;
    }
    let signer = null;
    if (options.sources) {
      const signers = (await client.query(`SELECT p.principal_id FROM content_intake.principals p
        JOIN backend_identity.subject_bindings b ON b.user_id=p.user_id
        WHERE p.tenant_id=$1 AND p.app_id=$2 AND p.identity_scope='content-intake-system'
          AND p.person_key='query-signer'
          AND p.principal_id=left('sys_query_'||encode(sha256(convert_to($1||':'||$2,'UTF8')),'hex'),72)
          AND b.enabled AND b.provider='synthetic' AND b.role='owner'`, home)).rows;
      if (signers.length !== 1) throw new Error('existing system signer required; bootstrap does not create identities');
      signer = signers[0].principal_id;
      if (options.actions.includes('query')) {
        const members = (await client.query(`SELECT source_id FROM content_intake.store_set_members
          WHERE tenant_id=$1 AND app_id=$2 AND version=$3 AND source_id=ANY($4::text[])
            AND content_valid_until>clock_timestamp()`, [...home, stamp.store_set_version, options.sources])).rows;
        if (!stamp.store_set_version || members.length !== options.sources.length) throw new Error('current nonexpired store membership required');
      }
    }
    let plan = [];
    if (options.renewQueryRoots) plan = await planQueryRenewals(client, options, admin, stamp, signer, sources);
    if (options.renewFaqRoots) plan = await planFaqRenewals(client, options, admin, stamp, signer, sources);
    for (const action of renewal ? [] : options.actions) {
      const effective = (await client.query(`SELECT * FROM content_intake.authorization_sources($1,$2,$3)`,
        [admin.principal_id, action, stamp.at])).rows;
      const targets = options.sources ? sources : scopes.map(scope_id => ({ scope_id, source_id: null }));
      for (const target of targets) {
        const item = { action, scopeId: target.scope_id, sourceId: target.source_id };
        plan.push(await planGrant(client, admin, { ...item, kind: 'allocation' }, stamp.at));
        if (options.sources) plan.push(await planGrant(client, admin, { ...item, kind: 'business' }, stamp.at,
          effective.find(row => row.scope_id === item.scopeId && row.source_id === item.sourceId)));
      }
    }
    const creates = plan.filter(item => item.decision === 'create');
    if (!options.dryRun) {
      for (const item of creates) {
        const { rows } = await client.query(`INSERT INTO content_intake.grants(
          grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
          starts_at,expires_at,reason,steward_id,parent_grant_id,policy_version,store_set_version)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$4,NULL,$13,$14)
          RETURNING grant_id, starts_at, expires_at`,
        [item.newGrantId ?? `grant_${randomUUID()}`, item.kind, item.kind === 'business' ? signer : admin.principal_id,
          admin.principal_id, ...home, item.scopeId, item.sourceId, item.action, stamp.at, stamp.expires_at,
          options.reason, item.kind === 'business' && item.action === 'query' ? stamp.policy_version : null,
          item.kind === 'business' && item.action === 'query' ? stamp.store_set_version : null]);
        if (options.renewQueryRoots) {
          const persisted = rows[0];
          if (persisted?.grant_id !== item.newGrantId) throw new Error('QUERY_RENEWAL_POSTCONDITION_FAILED');
          item.startsAt = persisted.starts_at;
          item.expiresAt = persisted.expires_at;
        }
      }
      if (creates.length) await client.query(`UPDATE content_intake.principals
        SET revocation_generation=revocation_generation+1 WHERE principal_id=$1`, [admin.principal_id]);
      await qualifiedAdmin(client, admin.principal_id);
      if (options.renewQueryRoots) {
        const effectiveCount = await countEffectiveQuerySources(client, admin);
        if (plan.some(item => effectiveCount(item.scopeId, item.sourceId) !== 1)) {
          throw new Error('QUERY_RENEWAL_POSTCONDITION_FAILED');
        }
      }
      if (options.renewFaqRoots) await assertFaqRenewal(client, options, admin, signer, plan);
      for (const action of renewal ? [] : options.actions) {
        if (!options.sources) continue;
        const allowed = (await client.query(`SELECT a.source_id
          FROM content_intake.authorization_sources($1,$2,clock_timestamp()) a
          WHERE $2<>'query' OR EXISTS (SELECT 1 FROM content_intake.store_set_members m
            WHERE m.tenant_id=$3 AND m.app_id=$4 AND m.version=a.store_set_version
              AND m.scope_id=a.scope_id AND m.source_id=a.source_id AND m.content_valid_until>clock_timestamp())`,
          [admin.principal_id, action, ...home])).rows.map(row => row.source_id);
        if (options.sources.some(id => !allowed.includes(id))) throw new Error('postcondition: selected sources are not authorized');
      }
    }
    let expiresAt = stamp.expires_at;
    if (renewal) {
      const terms = options.renewFaqRoots ? plan.filter(item => item.previousGrantId !== null) : plan;
      expiresAt = terms[0].expiresAt;
      if (terms.some(item => item.expiresAt.getTime() !== expiresAt.getTime())) expiresAt = null;
    }
    await client.query(options.dryRun ? 'ROLLBACK' : 'COMMIT');
    return { status: options.dryRun ? 'DRY_RUN' : 'DONE', principal: admin.principal_id,
      factsValidUntil: admin.valid_until, expiresAt, policyVersion: stamp.policy_version,
      storeSetVersion: stamp.store_set_version, created: options.dryRun ? 0 : creates.length,
      wouldCreate: creates.length, kept: plan.length - creates.length, plan };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const options = parseArguments(argv);
  if ((options.repairPolicy || options.renewQueryRoots) && !process.env.CUSTOMER_AGENT_STACK_ROOT) {
    throw new Error('query policy repair or renewal requires an explicit stack profile');
  }
  if (options.renewFaqRoots && !process.env.CUSTOMER_AGENT_STACK_ROOT) {
    throw new Error('FAQ renewal requires an explicit stack profile');
  }
  const root = process.env.CUSTOMER_AGENT_STACK_ROOT ?? '/srv/customer-agent/stack';
  const profile = JSON.parse(readFileSync(path.join(root, 'profile.json'), 'utf8'));
  if (typeof profile.databaseName !== 'string' || !IDENTIFIER.test(profile.databaseName)
    || typeof profile.pgSocketDirectory !== 'string' || !path.isAbsolute(profile.pgSocketDirectory)
    || !Number.isInteger(profile.pgPort) || profile.pgPort < 1 || profile.pgPort > 65535) {
    throw new Error('profile requires databaseName, absolute pgSocketDirectory and numeric pgPort');
  }
  const client = new pg.Client({ host: profile.pgSocketDirectory, port: profile.pgPort,
    database: profile.databaseName, user: 'stack_owner', application_name: 'issuer-authority-bootstrap' });
  await client.connect();
  try { console.info(JSON.stringify(await bootstrapIssuerAuthority(client, argv), null, 2)); }
  finally { await client.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`FATAL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
