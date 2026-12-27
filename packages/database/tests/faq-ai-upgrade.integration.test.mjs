import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { readVerifiedFaqAiUpgrade } from '../../../scripts/customer-agent-contract-set.mjs';

const publication = 'content_intake.publish_candidate(text,jsonb,jsonb)';
const quality = 'intake_faq_ai.publication_quality_passed(text,bigint)';
const predecessorSha = '02d82f0a819953f201a6d2d73f487ec0288d9242212e9b3faf1d084f3c105730';
const installedPublicationSha = '0c195c2d286b4e086173484f696375c7c928eb21e5cc37e119feb6179cad8dcb';
const installedQualitySha = 'a0662c126c85202a742caaebb85b9b5f88c77ac585f2512c579656d41b09829b';

async function functionState(client, signature) {
  const { rows: [result] } = await client.query(`
    SELECT encode(public.digest(p.prosrc,'sha256'),'hex') AS sha,
      pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl,
      p.proconfig AS configuration, p.prosecdef AS definer
    FROM pg_proc p WHERE p.oid = $1::regprocedure
  `, [signature]);
  return result;
}

async function ledger(client) {
  return (await client.query('SELECT * FROM customer_agent_meta.schema_migrations ORDER BY position')).rows;
}

describe.runIf(process.env.CUSTOMER_AGENT_DB_PG15_INTEGRATION === '1')('ordered FAQ AI PostgreSQL 15 upgrade', () => {
  let applyDatabaseMigrations;
  let applyMigrationPrefix;
  let verifyDatabaseMigrations;
  let verifyAppliedDatabaseMigrations;
  let installFaqAiContractForSyntheticPg15;
  let Pg15Harness;
  let harness;
  let client;
  beforeAll(async () => {
    ({ applyDatabaseMigrations, applyMigrationPrefix, verifyDatabaseMigrations, verifyAppliedDatabaseMigrations } = await import('../dist/index.js'));
    ({ Pg15Harness } = await import('../dist/testkit/index.js'));
    ({ installFaqAiContractForSyntheticPg15 } = await import('../candidates/faq_ai/install.test-only.mjs'));
  });
  afterEach(async () => {
    try {
      await client?.end();
    } finally {
      client = undefined;
      harness?.stop();
      harness = undefined;
    }
  }, 60_000);

  async function openBaseline(name, position = 94) {
    harness = new Pg15Harness();
    harness.start();
    client = await harness.connect(harness.createDatabase(name).config);
    if (position === 92) await applyMigrationPrefix(client, 92);
    else await applyDatabaseMigrations(client);
    return client;
  }

  async function verifyBoth(client, inventory) {
    const result = await verifyDatabaseMigrations(client);
    expect(result).toMatchObject({ status: 'PASS', migrationCount: 94, inventory });
    expect(await verifyAppliedDatabaseMigrations(client)).toEqual(result);
    return result;
  }

  async function rejectBoth(client, diagnostic) {
    for (const verify of [verifyDatabaseMigrations, verifyAppliedDatabaseMigrations]) {
      await expect(verify(client)).rejects.toMatchObject({ code: 'MIGRATION_VERIFY_FAILED', message: expect.stringContaining(diagnostic) });
    }
  }

  const installedInventory = { tables: 142, views: 7, functions: 387 };

  test('upgrades an already installed FAQ catalogue without rewriting its publication function', async () => {
    const client = await openBaseline('faq_ai_access_plans', 92);
    for (const sql of readVerifiedFaqAiUpgrade()) await client.query(sql);
    expect(await verifyAppliedDatabaseMigrations(client)).toMatchObject({ migrationCount: 92, inventory: installedInventory });
    const before = await functionState(client, publication);
    const prefix = await ledger(client);
    expect((await applyDatabaseMigrations(client)).applied.map(m => m.position)).toEqual([93, 94]);
    expect((await ledger(client)).slice(0, 92)).toEqual(prefix);
    expect(await functionState(client, publication)).toEqual(before);
    await verifyBoth(client, installedInventory);
  }, 60_000);

  test('installs the exact two files without changing the base ledger or publication privileges', async () => {
    const client = await openBaseline('faq_ai_frozen_upgrade');
    const before = await functionState(client, publication);
    const beforeLedger = await ledger(client);
    expect(before).toMatchObject({ sha: predecessorSha, owner: 'intake_runtime_fn_owner',
      configuration: ['search_path=pg_catalog'], definer: true });
    expect(beforeLedger).toHaveLength(94);
    await verifyBoth(client, { tables: 137, views: 7, functions: 383 });

    await installFaqAiContractForSyntheticPg15(client, harness);
    const installed = await verifyBoth(client, installedInventory);
    expect(await ledger(client)).toEqual(beforeLedger);
    expect(await functionState(client, publication)).toEqual({ ...before, sha: installedPublicationSha });
    expect(await functionState(client, quality)).toMatchObject({ sha: installedQualitySha,
      configuration: ['search_path=pg_catalog'], definer: true });
    expect((await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'intake_faq_ai' ORDER BY tablename`))
      .rows.map(row => row.tablename)).toEqual(['edit_results', 'edits', 'reviews', 'runners', 'runs']);
    expect((await client.query(`SELECT tgname FROM pg_trigger WHERE tgname = 'faq_ai_legacy_publication'`)).rows).toEqual([]);
    await client.query('SET ROLE intake_business');
    try {
      expect((await client.query(`SELECT intake_faq_ai.publication_quality_passed('no-such-candidate', 1) AS passed`)).rows)
        .toEqual([{ passed: false }]);
    } finally {
      await client.query('RESET ROLE');
    }

    const restoredConfig = harness.createDatabase('faq_ai_restored').config;
    const archive = join(harness.root, 'faq-ai.dump');
    const connection = ['--host', harness.socket, '--port', String(harness.port), '--username', harness.owner];
    const options = { env: harness.environment, timeout: 45_000 };
    const { rows: [{ name }] } = await client.query('SELECT current_database() AS name');
    execFileSync(join(harness.bin, 'pg_dump'), [...connection, '--format=custom', '--file', archive, name], options);
    execFileSync(join(harness.bin, 'pg_restore'), [...connection, '--exit-on-error', '--single-transaction',
      '--dbname', restoredConfig.database, archive], options);
    const restored = await harness.connect(restoredConfig);
    try {
      expect(await verifyBoth(restored, installedInventory)).toEqual(installed);
      expect(await ledger(restored)).toEqual(beforeLedger);
    } finally {
      await restored.end();
    }

    await client.query('ALTER TABLE public.import_batches DISABLE TRIGGER import_batches_restore_snapshots');
    expect((await verifyBoth(client, installedInventory)).triggerFingerprint).toMatchObject({
      difference: 'import_batches_tgenabled', disabledTriggers: ['import_batches_restore_snapshots'],
    });
  }, 120_000);

  test('both verifiers reject a half installation and unintended privilege or catalogue changes', async () => {
    const client = await openBaseline('faq_ai_incomplete_or_drift');
    const [storageStep, publicationStep] = readVerifiedFaqAiUpgrade();
    await client.query(storageStep);
    await rejectBoth(client, 'exact function definition/owner/security manifest');
    await client.query(publicationStep);
    await verifyBoth(client, installedInventory);

    const { rows: [{ sql: disableReferenceTrigger }] } = await client.query(`
      SELECT format('ALTER TABLE content_intake.sources DISABLE TRIGGER %I', trigger.tgname) AS sql
      FROM pg_catalog.pg_trigger trigger
      JOIN pg_catalog.pg_constraint constraint_object ON trigger.tgconstraint=constraint_object.oid
      WHERE trigger.tgisinternal AND trigger.tgrelid='content_intake.sources'::regclass
        AND constraint_object.conrelid='intake_faq_ai.runners'::regclass
      ORDER BY trigger.tgname LIMIT 1
    `);
    for (const [mutation, undo, diagnostic] of [
      ['GRANT SELECT ON intake_faq_ai.runners TO intake_worker', 'REVOKE SELECT ON intake_faq_ai.runners FROM intake_worker', 'exact schema/relation/column/function/default ACL manifest'],
      ['ALTER FUNCTION intake_faq_ai.lock_runner(text,text,text,text,text) SECURITY INVOKER',
        'ALTER FUNCTION intake_faq_ai.lock_runner(text,text,text,text,text) SECURITY DEFINER', 'exact function definition/owner/security manifest'],
      [disableReferenceTrigger, 'ALTER TABLE content_intake.sources ENABLE TRIGGER ALL', 'exact trigger table/function/event/enabled/definition manifest'],
    ]) {
      await client.query(mutation);
      try {
        await rejectBoth(client, diagnostic);
      } finally {
        await client.query(undo);
      }
    }
    await verifyBoth(client, installedInventory);
  }, 120_000);

  test('rolls back the storage step when the installed publication body is not the approved predecessor', async () => {
    const client = await openBaseline('faq_ai_unknown_predecessor');
    const beforeLedger = await ledger(client);
    const { rows: [{ ddl }] } = await client.query('SELECT pg_get_functiondef($1::regprocedure) AS ddl', [publication]);
    await client.query(ddl.replace('AS $function$', 'AS $function$\n-- Synthetic predecessor drift'));
    const drift = await functionState(client, publication);
    expect(drift.sha).not.toBe(predecessorSha);

    await expect(installFaqAiContractForSyntheticPg15(client, harness)).rejects.toMatchObject({ code: 'MIGRATION_VERIFY_FAILED' });
    expect((await client.query(`SELECT to_regnamespace('intake_faq_ai') AS namespace`)).rows).toEqual([{ namespace: null }]);

    // Also prove the frozen SQL fence is sufficient if the general catalogue
    // preflight is not the step that observes the drift.
    const [storageStep, publicationStep] = readVerifiedFaqAiUpgrade();
    await client.query('BEGIN');
    try {
      await client.query(storageStep);
      expect((await client.query(`SELECT to_regnamespace('intake_faq_ai') AS namespace`)).rows)
        .toEqual([{ namespace: 'intake_faq_ai' }]);
      await expect(client.query(publicationStep)).rejects.toThrow('Unexpected intake publication predecessor');
    } finally {
      await client.query('ROLLBACK');
    }
    expect((await client.query(`SELECT to_regnamespace('intake_faq_ai') AS namespace`)).rows).toEqual([{ namespace: null }]);
    expect(await functionState(client, publication)).toEqual(drift);
    expect(await ledger(client)).toEqual(beforeLedger);
  }, 120_000);
});
