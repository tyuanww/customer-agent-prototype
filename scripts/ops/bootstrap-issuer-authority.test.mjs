import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Pg15Harness } from '../../packages/database/dist/testkit/index.js';
import { applyDatabaseMigrations, applyMigrationPrefix } from '../../packages/database/dist/index.js';
import { createGrants, changeGrant } from '../../apps/api/dist/content-intake/authority.js';
import { principal } from '../../apps/api/dist/content-intake/transaction.js';
import { bootstrapIssuerAuthority, parseArguments } from './bootstrap-issuer-authority.mjs';

const signer = `sys_query_${createHash('sha256').update('tenant-test:app-test').digest('hex')}`.slice(0,72);
const command = ['--principal', 'admin', '--actions', 'query', '--scopes', 'scope-one', '--sources', 'source-one', '--expires-days', '1'];
let harness;
let database;

before(async () => {
  harness = new Pg15Harness();
  harness.start();
  database = harness.createDatabase('issuer_bootstrap');
  const client = await harness.connect(database.config);
  try {
    await applyDatabaseMigrations(client);
    await client.query('CREATE ROLE stack_owner SUPERUSER LOGIN');
  } finally { await client.end(); }
}, { timeout: 120000 });
after(() => harness?.stop());

async function seed(client) {
  await client.query(`TRUNCATE content_intake.principals, content_intake.scopes,
    content_intake.policy_versions, content_intake.role_rules, content_intake.store_sets CASCADE`);
  await client.query(`DELETE FROM public.app_users;
    DELETE FROM backend_identity.subject_bindings`);
  await client.query('BEGIN');
  try {
    await client.query(`
      INSERT INTO content_intake.policy_versions VALUES ('tenant-test','app-test',1);
      INSERT INTO content_intake.role_rules VALUES
        ('tenant-test','app-test','dept-candidate','job-candidate',1,'agent');
      INSERT INTO content_intake.scopes(scope_id,tenant_id,app_id,brand_id,shop_id,domain) VALUES
        ('scope-one','tenant-test','app-test','brand-one','shop-one','product'),
        ('scope-other','tenant-test','app-test','brand-one','shop-two','product'),
        ('scope-foreign','tenant-other','app-test','brand-one','shop-one','product');
      INSERT INTO content_intake.sources(source_id,scope_id,current_mapping_version,mode) VALUES
        ('source-one','scope-one',1,'v2-preview'), ('source-two','scope-one',1,'v2-preview'),
        ('source-other','scope-other',1,'v2-preview'), ('source-foreign','scope-foreign',1,'v2-preview');
      INSERT INTO content_intake.source_mappings(source_id,version,template_version,rule_version,mapping_version,structure_digest)
        SELECT source_id,1,'faq-p1.1','intake-p1.1','mapping-p1.1',repeat('a',64) FROM content_intake.sources;
      INSERT INTO content_intake.store_sets(tenant_id,app_id,version,approved_at,provenance)
        VALUES ('tenant-test','app-test',1,clock_timestamp(),'bootstrap-test');
      INSERT INTO content_intake.store_set_current VALUES ('tenant-test','app-test',1);
      INSERT INTO content_intake.store_set_members(tenant_id,app_id,version,scope_id,source_id,content_valid_until)
        SELECT 'tenant-test','app-test',1,scope_id,source_id,clock_timestamp()+interval '3 days'
        FROM content_intake.sources WHERE source_id IN ('source-one','source-two','source-other');
      INSERT INTO backend_identity.subject_bindings(binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role) VALUES
        ('binding-admin','synthetic','tenant-test','admin','user-admin',repeat('a',64),true,'owner'),
        ('binding-signer','synthetic','tenant-test','signer','user-signer',repeat('b',64),true,'owner');
      INSERT INTO public.app_users(user_id,display_name,role,is_active) VALUES ('user-admin','测试主账号','owner',true);
      INSERT INTO content_intake.principals(principal_id,user_id,tenant_id,app_id,identity_scope,person_key,current_facts_version) VALUES
        ('admin','user-admin','tenant-test','app-test','production-admin','admin',1),
        ('${signer}','user-signer','tenant-test','app-test','content-intake-system','query-signer',1);
      INSERT INTO content_intake.principal_facts(principal_id,facts_version,department_ids,job_id,enabled,checked_at,valid_until,facts_digest)
        SELECT principal_id,1,ARRAY['dept-old'],'job-old',true,clock_timestamp()-interval '1 minute',
          clock_timestamp()+interval '1 hour',repeat('c',64) FROM content_intake.principals;
    `);
    assert.equal((await client.query("SELECT backend_identity.configure_production_admin_post('admin','dept-master','test') AS status")).rows[0].status, 'configured');
    assert.equal((await client.query("SELECT content_intake.project_seat_login('binding-admin') AS status")).rows[0].status, 'projected');
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

async function fixture(work) {
  const client = await harness.connect(database.config);
  try { await seed(client); await work(client); }
  finally { await client.end(); }
}

async function state(client) {
  return (await client.query(`SELECT
    (SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY grant_id),'[]') FROM content_intake.grants g) AS grants,
    (SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY grant_id,version),'[]') FROM content_intake.grant_history h) AS history,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY principal_id) FROM content_intake.principals p) AS principals,
    (SELECT jsonb_agg(to_jsonb(f) ORDER BY principal_id,facts_version) FROM content_intake.principal_facts f) AS facts`)).rows[0];
}
async function deniedUnchanged(client, argv, pattern) {
  const before = await state(client);
  await assert.rejects(bootstrapIssuerAuthority(client, argv), pattern);
  assert.deepEqual(await state(client), before);
}
async function allowed(client, person = 'admin', action = 'query') {
  return (await client.query('SELECT source_id FROM content_intake.authorization_sources($1,$2,clock_timestamp()) ORDER BY source_id',
    [person, action])).rows.map(row => row.source_id);
}

function newFacts(values = {}, id = 'admin') {
  return `WITH moved AS (
    UPDATE content_intake.principals SET current_facts_version=current_facts_version+1
      WHERE principal_id='${id}' RETURNING principal_id,current_facts_version
  ) INSERT INTO content_intake.principal_facts
    SELECT f.principal_id,m.current_facts_version,${values.departments ?? 'f.department_ids'},
      ${values.job ?? 'f.job_id'},${values.enabled ?? 'f.enabled'},${values.checked ?? 'f.checked_at'},
      ${values.until ?? 'f.valid_until'},f.facts_digest
    FROM moved m JOIN content_intake.principal_facts f ON f.principal_id=m.principal_id
      AND f.facts_version=m.current_facts_version-1`;
}

test('requires explicit source/action/scope selections and finite input', () => {
  for (const args of [
    ['--principal','admin','--sources','source-one'],
    [...command,'--actions','review'],
    command.map(v => v === 'query' ? 'query,' : v),
    command.map(v => v === '1' ? 'Infinity' : v),
    command.map(v => v === 'source-one' ? '*' : v),
    [...command, '--grant-ids', 'grant-one'],
    [...command, '--repair-query-policy', '32:33'],
    repairCommand('grant-one').map(v => v === '32:33' ? '31:33' : v),
    repairCommand('grant-one,grant-one'),
    repairCommand('grant-one,grant-two'),
  ]) assert.throws(() => parseArguments(args));
});

test('creates only selected roots; repeat keeps ids, deadlines and generations unchanged', () => fixture(async client => {
  assert.deepEqual(await allowed(client), []);
  const result = await bootstrapIssuerAuthority(client, command);
  assert.equal(result.created, 2);
  assert.deepEqual(await allowed(client), ['source-one']);
  const before = await state(client);
  assert.equal(before.grants.every(g => g.recipient_id === 'admin' && g.parent_grant_id === null && g.source_id === 'source-one'), true);
  assert.equal(before.grants.find(g => g.kind === 'business').issuer_id, signer);
  assert.equal((await bootstrapIssuerAuthority(client, command.map(v => v === '1' ? '30' : v))).created, 0);
  assert.deepEqual(await state(client), before);
}));

test('legacy allocation-only invocation remains allocation-only and source mode reuses its root', () => fixture(async client => {
  const allocation = command.slice(0,6);
  assert.equal((await bootstrapIssuerAuthority(client, allocation)).created, 1);
  assert.deepEqual(await allowed(client), []);
  assert.equal((await bootstrapIssuerAuthority(client, command)).created, 1);
  assert.equal((await state(client)).grants.length, 2);
}));

test('all supported actions use existing grant constraints without granting another principal', () => fixture(async client => {
  const actions = 'query,content-manage,import,source-confirm,review,publish,candidate-cancel,rollback';
  assert.equal((await bootstrapIssuerAuthority(client, command.map(v => v === 'query' ? actions : v))).created, 16);
  for (const action of actions.split(',')) assert.deepEqual(await allowed(client, 'admin', action), ['source-one']);
  assert.deepEqual(await allowed(client, signer), []);
}));

test('dry-run reports the complete plan in a read-only transaction and writes nothing', () => fixture(async client => {
  const before = await state(client);
  const result = await bootstrapIssuerAuthority(client, [...command, '--dry-run']);
  assert.equal(result.status, 'DRY_RUN');
  assert.equal(result.created, 0);
  assert.equal(result.wouldCreate, 2);
  assert.deepEqual(await state(client), before);
}));

test('scope mismatch, unknown source and foreign tenant fail closed', () => fixture(async client => {
  for (const replacement of ['source-other', 'source-missing', 'source-foreign']) {
    await deniedUnchanged(client, command.map(v => v === 'source-one' ? replacement : v), /source/);
  }
  await deniedUnchanged(client, command.map(v => v === 'scope-one' ? 'scope-foreign' : v), /scope/);
}));

test('non-owner is rejected even when it is another superuser', () => fixture(async client => {
  await client.query('SET ROLE stack_owner');
  try { await deniedUnchanged(client, command, /database owner/); }
  finally { await client.query('RESET ROLE'); }
}));

test('controlled post, binding, account and current facts are mandatory', () => fixture(async client => {
  for (const mutation of [
    "UPDATE backend_identity.subject_bindings SET enabled=false WHERE binding_id='binding-admin'",
    "UPDATE public.app_users SET is_active=false WHERE user_id='user-admin'",
    "DELETE FROM content_intake.seat_posts WHERE principal_id='admin'",
    newFacts({ checked: "clock_timestamp()-interval '2 hours'", until: "clock_timestamp()-interval '1 hour'" }),
    newFacts({ departments: "ARRAY['dept-other']" }),
    "UPDATE content_intake.role_rules SET role='agent' WHERE job_id='job-master-account'",
  ]) {
    await seed(client);
    await client.query(mutation);
    await deniedUnchanged(client, command, /production-admin|controlled master post/);
  }
}));

test('a second enabled admin fails uniqueness', () => fixture(async client => {
  await client.query('BEGIN');
  await client.query(`
    INSERT INTO backend_identity.subject_bindings(binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role)
      VALUES ('binding-second','synthetic','tenant-test','second','user-second',repeat('e',64),true,'owner');
    INSERT INTO content_intake.principals SELECT 'second','user-second',tenant_id,app_id,identity_scope,'second',current_facts_version,0
      FROM content_intake.principals WHERE principal_id='admin';
    INSERT INTO content_intake.principal_facts SELECT 'second',facts_version,department_ids,job_id,enabled,checked_at,valid_until,facts_digest
      FROM content_intake.principal_facts WHERE principal_id='admin';
  `);
  await client.query('COMMIT');
  await deniedUnchanged(client, command, /unique enabled production-admin/);
}));

test('missing policy, store membership, expired content and absent signer all reject without writes', () => fixture(async client => {
  for (const mutation of [
    'DELETE FROM content_intake.policy_versions',
    'DELETE FROM content_intake.store_set_current',
    "DELETE FROM content_intake.store_set_members WHERE source_id='source-one'",
    "UPDATE content_intake.store_set_members SET content_valid_until=clock_timestamp()-interval '1 minute'",
    "UPDATE backend_identity.subject_bindings SET enabled=false WHERE binding_id='binding-signer'",
  ]) {
    await seed(client);
    await client.query(mutation);
    await deniedUnchanged(client, command, /policy|membership|signer/);
  }
}));

test('an expired initial root is not replaced', () => fixture(async client => {
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
    starts_at,expires_at,reason,steward_id)
    VALUES ('expired-root','allocation','admin','admin','tenant-test','app-test','scope-one','source-one','query',
      clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day','expired initial root','admin')`);
  await deniedUnchanged(client, command, /existing authority/);
}));

const renewalCommand = (ids = 'expired-one', sources = 'source-one') => [
  ...command.map(value => value === 'source-one' ? sources : value),
  '--renew-query-roots', '--grant-ids', ids, '--reason', 'test approval',
];

const faqActions = ['import', 'source-confirm', 'review', 'publish'];
const faqDomains = ['presale', 'campaign', 'aftersale', 'product'];
const faqGrantIds = faqDomains.flatMap(domain => faqActions.flatMap(action =>
  domain === 'product' ? [`faq-${domain}-${action}-business`]
    : [`faq-${domain}-${action}-business`, `faq-${domain}-${action}-allocation`]));
const faqRenewalCommand = [
  '--principal', 'admin', '--renew-faq-roots', '--actions', faqActions.join(','),
  '--scopes', faqDomains.map(domain => `scope-faq-${domain}`).join(','),
  '--sources', faqDomains.map(domain => `source-faq-${domain}`).join(','),
  '--grant-ids', faqGrantIds.join(','), '--expires-days', '1', '--reason', 'FAQ approval',
];

async function seedFaqRenewal(client, { allocationDays = 3, mappingVersion = 'not-imported' } = {}) {
  await client.query('BEGIN');
  try {
    await client.query(`
      INSERT INTO content_intake.scopes(scope_id,tenant_id,app_id,brand_id,shop_id,domain)
        SELECT 'scope-faq-'||domain,'tenant-test','app-test','brand-faq',NULL,domain FROM unnest($1::text[]) domain`,
    [faqDomains]);
    await client.query(`
      INSERT INTO content_intake.sources(source_id,scope_id,current_mapping_version,mode)
        SELECT 'source-faq-'||domain,'scope-faq-'||domain,1,'v2-preview' FROM unnest($1::text[]) domain
        UNION ALL SELECT 'source-sop-alias','scope-faq-product',1,'v2-preview'`, [faqDomains]);
    await client.query(`
      INSERT INTO content_intake.source_mappings(source_id,version,template_version,rule_version,mapping_version,structure_digest)
        SELECT source_id,1,'faq-p1.1','intake-p1.1',
          CASE WHEN source_id='source-sop-alias' THEN 'sop-not-imported' ELSE $1 END,repeat('d',64)
        FROM content_intake.sources WHERE scope_id LIKE 'scope-faq-%'`, [mappingVersion]);
    await client.query(`
      INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
        starts_at,expires_at,reason,steward_id)
        SELECT 'faq-'||domain||'-'||action||'-'||kind,kind,
          CASE kind WHEN 'allocation' THEN 'admin' ELSE $3 END,'admin','tenant-test','app-test','scope-faq-'||domain,
          CASE WHEN reusable THEN NULL ELSE 'source-faq-'||domain END,action,
          clock_timestamp()-interval '2 days',
          clock_timestamp()+(CASE WHEN reusable THEN make_interval(days=>$4) ELSE interval '-1 day' END),
          'prior FAQ approval','admin'
        FROM unnest($1::text[]) domain CROSS JOIN unnest($2::text[]) action
        CROSS JOIN (VALUES ('allocation'),('business')) AS kinds(kind)
        CROSS JOIN LATERAL (SELECT domain='product' AND kind='allocation' AS reusable) shape`,
    [faqDomains, faqActions, signer, allocationDays]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

test('FAQ renewal adds exact source successors, keeps product allocations and leaves history intact on retry', () => fixture(async client => {
  await seedFaqRenewal(client);
  const before = await state(client);
  const preview = await bootstrapIssuerAuthority(client, [...faqRenewalCommand, '--dry-run']);
  assert.equal(preview.status, 'DRY_RUN');
  assert.equal(preview.created, 0);
  assert.equal(preview.wouldCreate, 28);
  assert.equal(preview.kept, 4);
  assert.deepEqual(await state(client), before);

  const result = await bootstrapIssuerAuthority(client, faqRenewalCommand);
  assert.equal(result.created, 28);
  const creates = result.plan.filter(item => item.decision === 'create');
  assert.deepEqual(creates.map(item => item.previousGrantId).sort(), [...faqGrantIds].sort());
  assert.deepEqual(result.plan.filter(item => item.decision === 'keep').map(item => item.existingGrantId).sort(),
    faqActions.map(action => `faq-product-${action}-allocation`).sort());
  assert.deepEqual(creates.map(item => item.newGrantId),
    preview.plan.filter(item => item.decision === 'create').map(item => item.newGrantId));
  await assertRenewalWindows(client, { plan: creates });

  const after = await state(client);
  const ids = new Set(creates.map(item => item.newGrantId));
  assert.deepEqual(after.grants.filter(row => !ids.has(row.grant_id)), before.grants);
  assert.deepEqual(after.history.filter(row => !ids.has(row.grant_id)), before.history);
  assert.equal(after.history.filter(row => ids.has(row.grant_id)).length, 28);
  for (const item of creates) {
    const original = before.grants.find(row => row.grant_id === item.previousGrantId);
    const added = after.grants.find(row => row.grant_id === item.newGrantId);
    for (const field of ['kind','action','tenant_id','app_id','scope_id','source_id','issuer_id','recipient_id',
      'steward_id','parent_grant_id','roster_job_id','policy_version','store_set_version']) assert.equal(added[field], original[field]);
    assert.equal(added.reason, 'FAQ approval');
  }
  for (const action of faqActions) {
    assert.deepEqual(await allowed(client, 'admin', action), faqDomains.map(domain => `source-faq-${domain}`).sort());
  }
  assert.deepEqual(await allowed(client), []);
  const retry = await bootstrapIssuerAuthority(client, faqRenewalCommand);
  assert.equal(retry.created, 0);
  assert.equal(retry.kept, 32);
  assert.deepEqual(await state(client), after);
}));

function withFaqOption(flag, value) {
  const option = faqRenewalCommand.indexOf(flag);
  return [...faqRenewalCommand.slice(0, option), ...(value === null ? [] : [flag, value]),
    ...faqRenewalCommand.slice(option + 2)];
}

test('FAQ renewal requires an explicit plan and cannot combine renewal modes or other actions', () => {
  for (const flag of ['--actions', '--scopes', '--sources', '--expires-days', '--reason', '--grant-ids']) {
    assert.throws(() => parseArguments(withFaqOption(flag, null)));
  }
  for (const action of ['query', 'rollback', 'candidate-cancel']) {
    assert.throws(() => parseArguments(withFaqOption('--actions', `import,${action}`)), /FAQ renewal requires/);
  }
  assert.throws(() => parseArguments([...faqRenewalCommand, '--renew-query-roots']), /FAQ renewal requires/);
  assert.throws(() => parseArguments([...faqRenewalCommand, '--repair-query-policy', '1:2']), /FAQ renewal requires/);
  assert.throws(() => parseArguments([...command, '--allow-faq-source-allocation']), /requires --renew-faq-roots/);
});

test('FAQ renewal supports one selected source and action, leaving every other grant and source untouched', () => fixture(async client => {
  await seedFaqRenewal(client, { mappingVersion: 'mapping-p1.1' });
  const before = await state(client);
  const argv = ['--principal', 'admin', '--renew-faq-roots', '--actions', 'review', '--scopes', 'scope-faq-presale',
    '--sources', 'source-faq-presale', '--grant-ids', 'faq-presale-review-business,faq-presale-review-allocation',
    '--expires-days', '1', '--reason', 'narrow approval'];
  const result = await bootstrapIssuerAuthority(client, argv);
  assert.equal(result.created, 2);
  assert.deepEqual(await allowed(client, 'admin', 'review'), ['source-faq-presale']);
  for (const action of ['import', 'source-confirm', 'publish', 'query']) {
    assert.deepEqual(await allowed(client, 'admin', action), []);
  }
  const after = await state(client);
  const ids = new Set(result.plan.map(item => item.newGrantId));
  assert.deepEqual(after.grants.filter(row => !ids.has(row.grant_id)), before.grants);
  assert.deepEqual(after.history.filter(row => !ids.has(row.grant_id)), before.history);
}));

test('FAQ renewal denies missing or wrongly named roots, the SOP alias and legacy sources', () => fixture(async client => {
  await seedFaqRenewal(client);
  const denied = (flag, value, code) => deniedUnchanged(client, withFaqOption(flag, value), code);
  await denied('--grant-ids', faqGrantIds.slice(1).join(','), /FAQ_RENEWAL_ROOTS_INELIGIBLE/);
  await denied('--grant-ids', [...faqGrantIds, 'missing-grant'].join(','), /FAQ_RENEWAL_ROOTS_INELIGIBLE/);
  await denied('--grant-ids', [...faqGrantIds, 'faq-product-review-allocation'].join(','), /FAQ_RENEWAL_ROOTS_INELIGIBLE/);
  await denied('--sources', 'source-faq-presale,source-faq-campaign,source-faq-aftersale,source-sop-alias',
    /FAQ_RENEWAL_SOURCE_INELIGIBLE/);
  await client.query(`UPDATE content_intake.sources SET mode='legacy',mode_version=mode_version+1
    WHERE source_id='source-faq-product'`);
  await deniedUnchanged(client, faqRenewalCommand, /FAQ_RENEWAL_SOURCE_INELIGIBLE/);
  await client.query(`UPDATE content_intake.sources SET mode='v2-active',mode_version=mode_version+1
    WHERE source_id='source-faq-product'`);
  assert.equal((await bootstrapIssuerAuthority(client, [...faqRenewalCommand, '--dry-run'])).wouldCreate, 28);
  await client.query(`UPDATE content_intake.grants SET version=version+1, revoked_at=clock_timestamp(),
    last_change_reason='withdrawn' WHERE grant_id='faq-presale-review-business'`);
  await deniedUnchanged(client, faqRenewalCommand, /FAQ_RENEWAL_ROOTS_INELIGIBLE/);
}));

test('FAQ renewal fails closed if a scope allocation cannot cover the requested period', () => fixture(async client => {
  await seedFaqRenewal(client, { allocationDays: 1 });
  const argv = withFaqOption('--expires-days', '2');
  await deniedUnchanged(client, [...argv, '--dry-run'], /FAQ_RENEWAL_ALLOCATION_WINDOW_TOO_SHORT/);
  await deniedUnchanged(client, argv, /FAQ_RENEWAL_ALLOCATION_WINDOW_TOO_SHORT/);
}));

test('explicit FAQ source allocation covers 365 days and preserves the shorter scope allocation', () => fixture(async client => {
  await seedFaqRenewal(client, { allocationDays: 1 });
  const select = withFaqOption('--expires-days', '365');
  const product = (flag, value) => { select[select.indexOf(flag) + 1] = value; };
  product('--scopes', 'scope-faq-product');
  product('--sources', 'source-faq-product');
  product('--grant-ids', faqGrantIds.filter(id => id.startsWith('faq-product-')).join(','));
  const argv = [...select, '--allow-faq-source-allocation'];
  const before = await state(client);
  const preview = await bootstrapIssuerAuthority(client, [...argv, '--dry-run']);
  assert.equal(preview.wouldCreate, 8);
  assert.deepEqual(await state(client), before);
  const result = await bootstrapIssuerAuthority(client, argv);
  assert.equal(result.created, 8);
  await assertRenewalWindows(client, result);
  const newIds = new Set(result.plan.map(item => item.newGrantId));
  const after = await state(client);
  assert.deepEqual(after.grants.filter(g => !newIds.has(g.grant_id)), before.grants);
  assert.deepEqual(after.history.filter(h => !newIds.has(h.grant_id)), before.history);
  for (const action of faqActions) {
    assert.deepEqual(await allowed(client, 'admin', action), ['source-faq-product']);
    const parent = result.plan.find(item => item.kind === 'allocation' && item.action === action);
    assert.equal(parent.basisBusinessGrantId, `faq-product-${action}-business`);
    assert.equal(parent.overlappingScopeAllocationId, `faq-product-${action}-allocation`);
  }
  const retry = await bootstrapIssuerAuthority(client, argv);
  assert.equal(retry.created, 0);
  assert.equal(retry.kept, 8);
  assert.equal(retry.expiresAt.toISOString(), result.expiresAt.toISOString());
  assert.deepEqual(await state(client), after);
  product('--sources', 'source-sop-alias');
  await deniedUnchanged(client, [...select, '--allow-faq-source-allocation'], /FAQ_RENEWAL_SOURCE_INELIGIBLE/);
}));

test('FAQ renewal restores content management only in the explicitly approved source', () => fixture(async client => {
  await seedFaqRenewal(client);
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,
    action,starts_at,expires_at,reason,steward_id)
    SELECT grant_id||'-manage',kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,'content-manage',
      starts_at,expires_at,reason,steward_id FROM content_intake.grants
    WHERE grant_id IN ('faq-presale-review-allocation','faq-presale-review-business')`);
  const plan = await bootstrapIssuerAuthority(client, ['--principal', 'admin', '--renew-faq-roots',
    '--actions', 'content-manage', '--scopes', 'scope-faq-presale', '--sources', 'source-faq-presale',
    '--grant-ids', 'faq-presale-review-allocation-manage,faq-presale-review-business-manage',
    '--expires-days', '365', '--reason', 'FAQ content management']);
  assert.equal(plan.created, 2);
  assert.deepEqual(await allowed(client, 'admin', 'content-manage'), ['source-faq-presale']);
  assert.deepEqual(await allowed(client, 'admin', 'review'), []);
}));

test('FAQ renewal denies an overlapping business grant and a changed approval for an already renewed root', () => fixture(async client => {
  await seedFaqRenewal(client);
  await client.query(`
    INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
      starts_at,expires_at,reason,steward_id)
    SELECT 'overlapping-faq-business',kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,NULL,action,
      clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','another approval',steward_id
    FROM content_intake.grants WHERE grant_id='faq-product-review-business'`);
  await deniedUnchanged(client, faqRenewalCommand, /FAQ_RENEWAL_CONFLICT/);
  await client.query(`UPDATE content_intake.grants SET version=version+1, revoked_at=clock_timestamp(),
    last_change_reason='withdrawn' WHERE grant_id='overlapping-faq-business'`);
  assert.equal((await bootstrapIssuerAuthority(client, faqRenewalCommand)).created, 28);
  await deniedUnchanged(client, withFaqOption('--reason', 'different approval'), /FAQ_RENEWAL_CONFLICT/);
}));

test('FAQ renewal rolls back every new root when the postcondition finds a different effective source', () => fixture(async client => {
  await seedFaqRenewal(client);
  await client.query(`
    CREATE FUNCTION pg_temp.redirect_faq_import() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.source_id='source-faq-product' AND NEW.action='import' AND NEW.kind='business'
      THEN NEW.source_id := 'source-sop-alias'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER redirect_faq_import BEFORE INSERT ON content_intake.grants
      FOR EACH ROW EXECUTE FUNCTION pg_temp.redirect_faq_import()`);
  try {
    await deniedUnchanged(client, faqRenewalCommand, /FAQ_RENEWAL_POSTCONDITION_FAILED/);
  } finally {
    await client.query('DROP TRIGGER redirect_faq_import ON content_intake.grants');
  }
}));

async function insertRenewalRoots(client, { active = false, parent = null } = {}) {
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,
    scope_id,source_id,action,starts_at,expires_at,reason,steward_id,policy_version,store_set_version,parent_grant_id)
    SELECT seed.grant_id,'business',$1,'admin','tenant-test','app-test','scope-one',seed.source_id,
      'query',clock_timestamp()-interval '2 days',
      clock_timestamp()+(CASE WHEN $2 THEN interval '1 day' ELSE interval '-1 day' END),
      'prior approval','admin',p.version,1,$3
    FROM content_intake.policy_versions p
    CROSS JOIN (VALUES ('expired-one','source-one'),('expired-two','source-two')) seed(grant_id,source_id)
    WHERE p.tenant_id='tenant-test' AND p.app_id='app-test'`, [signer, active, parent]);
}

async function assertRenewalWindows(client, result) {
  for (const item of result.plan) {
    const { rows: [persisted] } = await client.query(
      'SELECT starts_at, expires_at FROM content_intake.grants WHERE grant_id=$1', [item.newGrantId]);
    assert.deepEqual({ startsAt: item.startsAt, expiresAt: item.expiresAt },
      { startsAt: persisted.starts_at, expiresAt: persisted.expires_at });
  }
}

test('renews only named expired query roots and reports their persisted windows on retries', () => fixture(async client => {
  await insertRenewalRoots(client);
  const renewal = renewalCommand();
  const substitute = renewal.map(value => value === 'expired-one' ? 'expired-two' : value);
  await deniedUnchanged(client, substitute, /QUERY_RENEWAL_ROOTS_INELIGIBLE/);
  const before = await state(client);
  const preview = await bootstrapIssuerAuthority(client, [...renewal, '--dry-run']);
  assert.equal(preview.wouldCreate, 1);
  assert.deepEqual(await state(client), before);
  const result = await bootstrapIssuerAuthority(client, renewal);
  assert.equal(result.created, 1);
  assert.equal(result.plan[0].decision, 'create');
  assert.deepEqual(result.expiresAt, result.plan[0].expiresAt);
  await assertRenewalWindows(client, result);
  assert.deepEqual(await allowed(client), ['source-one']);
  const after = await state(client);
  assert.deepEqual(after.grants.filter(grant => grant.grant_id.startsWith('expired-')), before.grants);
  assert.deepEqual(after.history.filter(row => row.grant_id.startsWith('expired-')), before.history);
  assert.equal(after.grants.filter(grant => grant.kind === 'allocation').length, 0);
  await deniedUnchanged(client, renewal.map(value => value === 'test approval' ? 'another approval' : value),
    /QUERY_RENEWAL_CONFLICT/);
  await client.query('SELECT pg_sleep(0.01)');
  for (const args of [[...renewal, '--dry-run'], renewal]) {
    const retry = await bootstrapIssuerAuthority(client, args);
    assert.equal(retry.kept, 1);
    assert.equal(retry.wouldCreate, 0);
    assert.equal(retry.plan[0].existingGrantId, result.plan[0].newGrantId);
    assert.deepEqual(retry.expiresAt, result.expiresAt);
    await assertRenewalWindows(client, retry);
  }
  assert.deepEqual(await state(client), after);
}));

test('a mixed renewal batch preserves each window and rolls back if a source cannot cover the term', () => fixture(async client => {
  await insertRenewalRoots(client);
  const renewal = renewalCommand('expired-two,expired-one', 'source-two,source-one');
  await client.query(`UPDATE content_intake.store_set_members SET content_valid_until=clock_timestamp()+interval '1 hour'
    WHERE source_id='source-two'`);
  for (const args of [[...renewal, '--dry-run'], renewal]) {
    await deniedUnchanged(client, args, /QUERY_RENEWAL_SOURCE_WINDOW_TOO_SHORT/);
  }

  await bootstrapIssuerAuthority(client, renewalCommand());
  await client.query(`UPDATE content_intake.store_set_members SET content_valid_until=clock_timestamp()+interval '3 days'
    WHERE source_id='source-two'`);
  const preview = await bootstrapIssuerAuthority(client, [...renewal, '--dry-run']);
  assert.deepEqual(preview.plan.map(item => item.decision), ['keep', 'create']);
  await assertRenewalWindows(client, { plan: [preview.plan[0]] });
  assert.equal(preview.expiresAt, null);
  const applied = await bootstrapIssuerAuthority(client, renewal);
  assert.equal(applied.created, 1);
  assert.equal(applied.kept, 1);
  assert.equal(applied.expiresAt, null);
  await assertRenewalWindows(client, applied);
  const after = await state(client);
  const retry = await bootstrapIssuerAuthority(client, renewal);
  assert.equal(retry.kept, 2);
  assert.equal(retry.expiresAt, null);
  await assertRenewalWindows(client, retry);
  assert.deepEqual(await state(client), after);
}));

test('a restamped renewal reads back, but a stale original cannot issue a new grant', () => fixture(async client => {
  await insertRenewalRoots(client);
  const renewal = renewalCommand();
  const applied = await bootstrapIssuerAuthority(client, renewal);
  await client.query('UPDATE content_intake.policy_versions SET version=version+1');
  const after = await state(client);
  assert.equal(after.grants.find(g => g.grant_id === 'expired-one').policy_version, Number(applied.policyVersion));
  for (const args of [[...renewal, '--dry-run'], renewal]) {
    const retry = await bootstrapIssuerAuthority(client, args);
    assert.equal(retry.kept, 1);
    assert.notEqual(retry.policyVersion, applied.policyVersion);
    assert.deepEqual(retry.expiresAt, applied.expiresAt);
    await assertRenewalWindows(client, retry);
  }
  await deniedUnchanged(client, renewalCommand('expired-two', 'source-two'), /QUERY_RENEWAL_ROOTS_INELIGIBLE/);
  assert.deepEqual(await state(client), after);
}));

test('an overlapping live authorization, or a revoked renewal, blocks another execution', () => fixture(async client => {
  await insertRenewalRoots(client);
  const renewal = renewalCommand();
  const applied = await bootstrapIssuerAuthority(client, renewal);
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,
    scope_id,source_id,action,starts_at,expires_at,reason,steward_id,policy_version,store_set_version)
    SELECT 'other-live',kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
      starts_at,expires_at,'separate approval',steward_id,policy_version,store_set_version
    FROM content_intake.grants WHERE grant_id=$1`, [applied.plan[0].newGrantId]);
  assert.deepEqual(await allowed(client), ['source-one', 'source-one']);
  for (const args of [[...renewal, '--dry-run'], renewal]) {
    await deniedUnchanged(client, args, /QUERY_RENEWAL_CONFLICT/);
  }
  await client.query(`UPDATE content_intake.grants SET revoked_at=clock_timestamp(),
    version=version+1,last_change_reason='revoke test'
    WHERE grant_id=ANY($1)`, [[applied.plan[0].newGrantId, 'other-live']]);
  assert.deepEqual(await allowed(client), []);
  await deniedUnchanged(client, renewal, /QUERY_RENEWAL_CONFLICT/);
}));

test('renewal rejects active, revoked and parented originals without writes', () => fixture(async client => {
  const renewal = renewalCommand();
  await insertRenewalRoots(client, { active: true });
  await deniedUnchanged(client, renewal, /QUERY_RENEWAL_ROOTS_INELIGIBLE/);

  await seed(client);
  await insertRenewalRoots(client);
  await client.query(`UPDATE content_intake.grants SET revoked_at=clock_timestamp(),
    version=version+1,last_change_reason='revoke test' WHERE grant_id='expired-one'`);
  await deniedUnchanged(client, renewal, /QUERY_RENEWAL_ROOTS_INELIGIBLE/);

  await seed(client);
  await client.query(newFacts({ departments: "ARRAY['dept-master']", job: "'job-master-account'" }, signer));
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,
    scope_id,action,starts_at,expires_at,reason,steward_id)
    VALUES ('test-parent','allocation',$1,$1,'tenant-test','app-test','scope-one','query',
      clock_timestamp()-interval '3 days',clock_timestamp()+interval '1 day','test parent',$1)`, [signer]);
  await insertRenewalRoots(client, { parent: 'test-parent' });
  await deniedUnchanged(client, renewal, /QUERY_RENEWAL_ROOTS_INELIGIBLE/);
}));

const sourceCommand = (source, scope = 'scope-one') => command
  .map(value => value === 'source-one' ? source : value === 'scope-one' ? scope : value);
const repairCommand = (grantId, source = 'source-one', scope = 'scope-one') => [
  ...sourceCommand(source, scope).slice(0, 8), '--repair-query-policy', '32:33',
  '--grant-ids', grantId, '--reason', '测试审批：恢复已有查询根授权。',
];

async function createFirstSeat(client) {
  return client.query(`SELECT * FROM backend_identity.create_seat(
    'test_seat','首位客服','客服','tenant-test','app-test','dept-first-seat','admin')`);
}

test('the migration 91 database strands roots on policy 32 to 33 and the successor only repairs selected live roots', async () => {
  const legacy = new Pg15Harness();
  legacy.start();
  const client = await legacy.connect(legacy.createDatabase('issuer_bootstrap_policy32').config);
  try {
    await applyMigrationPrefix(client, 91);
    await seed(client);
    await client.query('UPDATE content_intake.policy_versions SET version=32');
    await bootstrapIssuerAuthority(client, command);
    await bootstrapIssuerAuthority(client, sourceCommand('source-two'));
    await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,
      source_id,action,starts_at,expires_at,reason,steward_id,policy_version,store_set_version)
      VALUES ('expired-query','business',$1,'admin','tenant-test','app-test','scope-other','source-other','query',
        clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day','test expired','admin',32,1),
      ('revoked-query','business',$1,'admin','tenant-test','app-test','scope-other','source-other','query',
        clock_timestamp()-interval '2 days',clock_timestamp()+interval '1 day','test revoked','admin',32,1)`, [signer]);
    await client.query(`UPDATE content_intake.grants SET version=2, revoked_at=clock_timestamp(),
      last_change_reason='test revoke' WHERE grant_id='revoked-query'`);
    assert.deepEqual(await allowed(client), ['source-one', 'source-two']);

    await createFirstSeat(client);
    assert.equal((await client.query('SELECT version FROM content_intake.policy_versions')).rows[0].version, '33');
    const stale = await state(client);
    assert.deepEqual(stale.grants.filter(g => g.kind === 'business').map(g => g.policy_version), [32, 32, 32, 32]);
    assert.deepEqual(await allowed(client), []);
    await deniedUnchanged(client, command, /existing authority/);

    const upgraded = await applyDatabaseMigrations(client);
    assert.deepEqual(upgraded.applied.map(migration => migration.id), ['0092_production_admin_query_policy', '0093_access_query_plans', '0094_access_revision_json']);
    const { rows: [{ allowed: helperAllowed }] } = await client.query(`SELECT has_function_privilege(
      'intake_business', 'content_intake.production_admin_query_roots(text,text,timestamptz)', 'EXECUTE') AS allowed`);
    assert.equal(helperAllowed, false);
    assert.deepEqual(await state(client), stale);
    assert.deepEqual(await allowed(client), []);
    await deniedUnchanged(client, repairCommand('expired-query', 'source-other', 'scope-other'), /QUERY_POLICY_ROOTS_INELIGIBLE/);
    await deniedUnchanged(client, repairCommand('revoked-query', 'source-other', 'scope-other'), /QUERY_POLICY_ROOTS_INELIGIBLE/);

    const chosen = stale.grants.find(g => g.kind === 'business' && g.source_id === 'source-one');
    const repair = repairCommand(chosen.grant_id);
    await deniedUnchanged(client, repairCommand(`${chosen.grant_id},expired-query`, 'source-one,source-other', 'scope-one,scope-other'),
      /QUERY_POLICY_ROOTS_INELIGIBLE/);
    await deniedUnchanged(client, repairCommand(chosen.grant_id, 'source-two'), /QUERY_POLICY_ROOTS_INELIGIBLE/);
    await deniedUnchanged(client, repair.map(x => x === '32:33' ? '31:32' : x), /QUERY_POLICY_VERSION_CHANGED/);
    const preview = await bootstrapIssuerAuthority(client, [...repair, '--dry-run']);
    assert.deepEqual(preview, {
      status: 'DRY_RUN', counts: { selected: 1, wouldRestamp: 1, restamped: 0 }, reason: 'ELIGIBLE',
    });
    assert.deepEqual(await state(client), stale);
    assert.deepEqual(await bootstrapIssuerAuthority(client, repair), {
      status: 'DONE', counts: { selected: 1, wouldRestamp: 1, restamped: 1 }, reason: 'RESTAMPED',
    });
    const restored = await state(client);
    assert.deepEqual(restored.grants, stale.grants.map(g => g.grant_id === chosen.grant_id
      ? { ...g, last_change_reason: repair.at(-1), policy_version: 33, version: g.version + 1 } : g));
    assert.deepEqual(restored.history.filter(h => h.grant_id === chosen.grant_id).map(h => h.record.policy_version), [32, 33]);
    assert.deepEqual(restored.principals, stale.principals);
    assert.deepEqual(await allowed(client), ['source-one']);
    assert.deepEqual(await allowed(client, 'seat_test_seat'), []);
    assert.deepEqual(await bootstrapIssuerAuthority(client, repair), {
      status: 'DONE', counts: { selected: 1, wouldRestamp: 0, restamped: 0 }, reason: 'ALREADY_CURRENT',
    });
    assert.deepEqual(await state(client), restored);

    await client.query('UPDATE content_intake.policy_versions SET version=version+1');
    assert.deepEqual(await allowed(client), ['source-one']);
    assert.equal((await state(client)).grants.find(g => g.grant_id === chosen.grant_id).policy_version, 34);
  } finally {
    try { await client.end(); } finally { legacy.stop(); }
  }
});

test('the first seat carries a current root across a policy advance and no same-version retry writes history', () => fixture(async client => {
  await client.query('UPDATE content_intake.policy_versions SET version=32');
  await bootstrapIssuerAuthority(client, command);
  await bootstrapIssuerAuthority(client, sourceCommand('source-two'));
  await client.query("DELETE FROM content_intake.store_set_members WHERE source_id='source-two'");
  const previous = (await state(client)).grants;
  await createFirstSeat(client);
  assert.deepEqual(await allowed(client), ['source-one']);
  assert.deepEqual(await allowed(client, 'seat_test_seat'), []);
  const current = await state(client);
  assert.deepEqual(current.grants, previous.map(g => g.kind === 'business' && g.source_id === 'source-one'
    ? { ...g, last_change_reason: '策略版本变更。', policy_version: 33, version: g.version + 1 } : g));
  await client.query('UPDATE content_intake.policy_versions SET version=version');
  assert.deepEqual(await state(client), current);
  assert.equal((await bootstrapIssuerAuthority(client, command)).created, 0);
  assert.deepEqual(await state(client), current);
}));

test('a policy advance cannot carry disabled, demoted, or revoked roots', () => fixture(async client => {
  for (const mutation of [
    newFacts({ enabled: 'false' }),
    "UPDATE content_intake.role_rules SET role='agent' WHERE job_id='job-master-account'",
    "UPDATE backend_identity.subject_bindings SET enabled=false WHERE binding_id='binding-signer'",
    "UPDATE content_intake.grants SET revoked_at=clock_timestamp(),version=2,last_change_reason='revoked test'",
  ]) {
    await seed(client);
    await bootstrapIssuerAuthority(client, command);
    await client.query(mutation);
    const grants = (await state(client)).grants;
    await createFirstSeat(client);
    assert.deepEqual(await allowed(client), []);
    assert.deepEqual((await state(client)).grants, grants);
  }
}));

test('a changed store set does not reissue a stamped root', () => fixture(async client => {
  await bootstrapIssuerAuthority(client, command);
  await client.query(`INSERT INTO content_intake.store_sets(tenant_id,app_id,version,approved_at,provenance)
    VALUES ('tenant-test','app-test',2,clock_timestamp(),'changed-store-test');
    INSERT INTO content_intake.store_set_members
      SELECT tenant_id,app_id,2,scope_id,source_id,content_valid_until FROM content_intake.store_set_members WHERE version=1;
    UPDATE content_intake.store_set_current SET version=2`);
  await deniedUnchanged(client, command, /existing authority/);
}));

test('parented business authority cannot silently become a stable root', () => fixture(async client => {
  await bootstrapIssuerAuthority(client, command.slice(0,6));
  await client.query(newFacts({ departments: "ARRAY['dept-master']", job: "'job-master-account'" }, signer));
  await client.query(`INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
      starts_at,expires_at,reason,steward_id)
    VALUES ('signer-parent','allocation','${signer}','${signer}','tenant-test','app-test','scope-one','source-one','query',
      clock_timestamp()-interval '1 day',clock_timestamp()+interval '2 days','test parent','${signer}');
    INSERT INTO content_intake.grants(grant_id,kind,issuer_id,recipient_id,tenant_id,app_id,scope_id,source_id,action,
      starts_at,expires_at,reason,steward_id,parent_grant_id,policy_version,store_set_version)
    VALUES ('inherited-business','business','${signer}','admin','tenant-test','app-test','scope-one','source-one','query',
      clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','test inherited','${signer}','signer-parent',
        (SELECT version FROM content_intake.policy_versions WHERE tenant_id='tenant-test' AND app_id='app-test'),1)`);
  assert.deepEqual(await allowed(client), ['source-one']);
  await deniedUnchanged(client, command, /existing authority/);
}));

test('insert failure rolls back the earlier root and generation', () => fixture(async client => {
  await client.query(`CREATE FUNCTION public.reject_bootstrap_business() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind='business' THEN RAISE EXCEPTION 'injected business failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_bootstrap_business BEFORE INSERT ON content_intake.grants
      FOR EACH ROW EXECUTE FUNCTION public.reject_bootstrap_business()`);
  try { await deniedUnchanged(client, command, /injected business failure/); }
  finally { await client.query('DROP TRIGGER reject_bootstrap_business ON content_intake.grants; DROP FUNCTION public.reject_bootstrap_business()'); }
}));

test('concurrent bootstrap calls converge to a single pair of roots', () => fixture(async client => {
  const other = await harness.connect(database.config);
  try {
    const results = await Promise.all([bootstrapIssuerAuthority(client, command), bootstrapIssuerAuthority(other, command)]);
    assert.deepEqual(results.map(r => r.created).sort(), [0,2]);
    assert.equal((await state(client)).grants.length, 2);
  } finally { await other.end(); }
}));

test('admin can issue candidate query through API authority; revoke and bootstrap do not revive it', () => fixture(async client => {
  await bootstrapIssuerAuthority(client, command);
  await client.query("SELECT backend_identity.admit_feishu_agent('ou_bootstrapcandidate')");
  assert.equal((await client.query(`SELECT content_intake.project_feishu_candidate(
    'usr_ou_bootstrapcandidate','tenant-test','app-test','ou_bootstrapcandidate',
    'dept-candidate','job-candidate') AS status`)).rows[0].status, 'registered');
  const candidate = (await client.query("SELECT principal_id FROM content_intake.principals WHERE identity_scope='feishu-candidate'")).rows[0].principal_id;
  assert.deepEqual(await allowed(client, candidate), []);
  const tx = Object.assign(client, { validUntil() {}, beforeCommit() {} });
  let grantRequest;
  await client.query('BEGIN');
  try {
    await client.query('SELECT backend_review.lock_content()');
    await client.query('SET LOCAL ROLE intake_business');
    const admin = await principal(tx, { id: 'admin' });
    const recipient = await principal(tx, { id: candidate });
    const now = Date.now();
    const policyVersion = Number((await client.query("SELECT version FROM content_intake.policy_versions WHERE tenant_id='tenant-test' AND app_id='app-test'")).rows[0].version);
    grantRequest = { issuerFactsVersion: admin.factsVersion, policyVersion, items: [{
      kind: 'business', recipientPrincipalId: candidate, recipientFactsVersion: recipient.factsVersion,
      action: 'query', scope: { tenantId: 'tenant-test', appId: 'app-test', brandId: 'brand-one', shopId: 'shop-one', domain: 'product', sourceId: 'source-one' },
      startsAt: new Date(now).toISOString(), expiresAt: new Date(now+3600000).toISOString(), reason: '主账号授权测试',
    }] };
    const grants = await createGrants(tx, admin, grantRequest);
    assert.deepEqual(await allowed(client, candidate), ['source-one']);
    await changeGrant(tx, admin, grants.items[0].grantId, { change: 'revoke', expectedVersion: 1, stewardPrincipalId: null, reason: '主账号撤销测试' });
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  assert.deepEqual(await allowed(client, candidate), []);
  const before = await state(client);
  await bootstrapIssuerAuthority(client, command);
  assert.deepEqual(await state(client), before);
  assert.deepEqual(await allowed(client, candidate), []);
  await client.query('BEGIN');
  try {
    await client.query('SELECT backend_review.lock_content()');
    await client.query('SET LOCAL ROLE intake_business');
    await createGrants(tx, await principal(tx, { id: 'admin' }), grantRequest);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  assert.deepEqual(await allowed(client, candidate), ['source-one']);
  await client.query(`UPDATE content_intake.grants SET revoked_at=clock_timestamp(),
    version=version+1,last_change_reason='root revocation test'
    WHERE kind='allocation' AND recipient_id='admin'`);
  assert.deepEqual(await allowed(client, candidate), []);
  await deniedUnchanged(client, command, /existing authority/);
  assert.deepEqual(await allowed(client, candidate), []);
}));

test('real CLI uses an isolated stack profile and serializes query and FAQ renewal windows', () => fixture(async client => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bootstrap-profile-'));
  try {
    await client.query(`ALTER DATABASE "${database.name}" OWNER TO stack_owner`);
    writeFileSync(path.join(root,'profile.json'), JSON.stringify({ databaseName: database.name,
      pgPort: database.config.port, pgSocketDirectory: database.config.host }));
    const run = args => JSON.parse(execFileSync(process.execPath, ['scripts/ops/bootstrap-issuer-authority.mjs', ...args], {
      encoding: 'utf8', env: { ...process.env, CUSTOMER_AGENT_STACK_ROOT: root }, timeout: 20000,
    }));
    const before = await state(client);
    assert.equal(run([...command, '--dry-run']).wouldCreate, 2);
    assert.deepEqual(await state(client), before);

    await insertRenewalRoots(client);
    const renewal = renewalCommand();
    const applied = run(renewal);
    const after = await state(client);
    const persisted = after.grants.find(g => g.grant_id === applied.plan[0].newGrantId);
    assert.equal(applied.created, 1);
    assert.equal(applied.plan[0].startsAt, new Date(persisted.starts_at).toISOString());
    assert.equal(applied.expiresAt, new Date(persisted.expires_at).toISOString());
    const retry = run([...renewal, '--dry-run']);
    assert.equal(retry.kept, 1);
    assert.equal(retry.expiresAt, applied.expiresAt);
    assert.deepEqual(retry.plan[0], { ...applied.plan[0], decision: 'keep', existingGrantId: persisted.grant_id });
    assert.deepEqual(await state(client), after);

    const noProfile = { ...process.env };
    delete noProfile.CUSTOMER_AGENT_STACK_ROOT;
    assert.throws(() => execFileSync(process.execPath, ['scripts/ops/bootstrap-issuer-authority.mjs', ...faqRenewalCommand], {
      encoding: 'utf8', env: noProfile, stdio: 'pipe', timeout: 20000,
    }), /FAQ renewal requires an explicit stack profile/);
    await seedFaqRenewal(client);
    const beforeFaq = await state(client);
    const faqPreview = run([...faqRenewalCommand, '--dry-run']);
    assert.equal(faqPreview.wouldCreate, 28);
    assert.deepEqual(await state(client), beforeFaq);
    const faqApplied = run(faqRenewalCommand);
    assert.equal(faqApplied.created, 28);
    const afterFaq = await state(client);
    for (const item of faqApplied.plan) {
      const entry = afterFaq.grants.find(g => g.grant_id === (item.existingGrantId ?? item.newGrantId));
      assert.equal(item.startsAt, new Date(entry.starts_at).toISOString());
      assert.equal(item.expiresAt, new Date(entry.expires_at).toISOString());
    }
    assert.equal(run(faqRenewalCommand).kept, 32);
    assert.deepEqual(await state(client), afterFaq);
  } finally {
    await client.query(`ALTER DATABASE "${database.name}" OWNER TO gate_owner`);
    rmSync(root, { recursive: true, force: true });
  }
}));
