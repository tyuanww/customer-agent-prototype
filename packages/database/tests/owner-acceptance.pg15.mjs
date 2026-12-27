import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { applyDatabaseMigrations, applyMigrationPrefix, verifyDatabaseMigrations } from '../dist/index.js';
import { Pg15Harness } from '../dist/testkit/index.js';

const script = new URL('../../../scripts/ops/customer-agent-owner-acceptance.sql', import.meta.url);

async function seedCurrentPublication(client) {
  await client.query(`
    BEGIN;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.content_releases(release_id,release_seq,status,source_binding_hash,tenant_id)
    VALUES ('old-test',71,'superseded',repeat('a',64),'test-tenant'),
           ('live-test',72,'published',repeat('a',64),'test-tenant');
    INSERT INTO public.content_current(id,current_release_id) VALUES (1,'live-test')
      ON CONFLICT (id) DO UPDATE SET current_release_id=excluded.current_release_id;
    WITH question AS (
      SELECT jsonb_build_object(
        'question_id','q_synthetic_feedback','question_version',1,'question_text','synthetic question',
        'semantic_family_id','sf_feedback','origin_fingerprint',repeat('e',64),
        'origin_fingerprint_key_version','v1','source_asset_id','sa_feedback','source','manual',
        'intent_taxonomy_version','itax_feedback','intent_id','intent_feedback') AS value
    )
    INSERT INTO public.release_items(
      release_id,script_id,script_version,content_hash,answer_text,title,category,source_ref,source_version_id,
      owner_role,review_due_at,effective_from,platform_scope,product_scope_type,product_scope_refs,
      intent_taxonomy_version,intent_id,risk_level,risk_categories,has_conflict,review_mode,
      primary_reviewer_id,primary_reviewer_role,primary_review_evd,placeholder_keys,questions_json,
      search_document,search_fallback_text)
    SELECT 'live-test','legacy-wording',1,repeat('f',64),'Legacy answer','Legacy title','presale',
      'SRC-TEST','srcv_test','ROLE-CONTENT-LEAD',now()+interval '1 year',
      now()-interval '1 day',ARRAY['qianniu'],'storewide',ARRAY[]::text[],'itax_feedback','intent_feedback',
      'low',ARRAY[]::text[],false,'single',repeat('d',64),'ROLE-CONTENT-LEAD','EVD-SYNTHETIC',
      ARRAY[]::text[],jsonb_build_array(value || jsonb_build_object('question_hash',public.content_question_hash(value))),
      to_tsvector('simple','synthetic'),'synthetic'
    FROM question;
    INSERT INTO content_intake.scopes VALUES
      ('test-scope','test-tenant','test-app','test-brand','test-shop','presale'),
      ('other-scope','other-tenant','test-app','test-brand','test-shop','presale');
    INSERT INTO content_intake.sources(source_id,scope_id,current_mapping_version)
      VALUES ('test-source','test-scope',1),('other-source','other-scope',1);
    INSERT INTO content_intake.candidate_versions(candidate_id,version,source_id,scope_id,source_version,object_id,
      file_sha256,actor_id,canonical_encoding,canonical_material,material,risk,explicit_disable_count,
      state,source_evidence_version,publication_policy,created_at,updated_at)
    SELECT source_id,1,source_id,scope_id,1,source_id,repeat('a',64),'test-actor','candidate-p1.1',
      material::text,material,'routine',1,'published',1,'direct-v1',now(),now()
    FROM content_intake.sources CROSS JOIN LATERAL (
      SELECT '{"entries":[
        {"operation":"upsert","businessEntryId":"wording-1","scriptVersion":1,"title":"Title","answerText":"Approved answer","effectiveFrom":"2026-01-01T00:00:00Z","internalNotes":"private"},
        {"operation":"disable","businessEntryId":"wording-2","scriptVersion":1}
      ]}'::jsonb || jsonb_build_object(
        'canonicalEncodingVersion','candidate-p1.1',
        'scope',jsonb_build_object('sourceId',source_id),
        'object',jsonb_build_object('objectId',source_id,'sha256',repeat('a',64)),
        'sourceClaim',jsonb_build_object('fileSha256',repeat('a',64)),
        'contributors',jsonb_build_array('test-actor'),
        'risk',jsonb_build_object('level','routine','explicitDisableCount',1)
      ) AS material
    ) payload WHERE source_id IN ('test-source','other-source');
    INSERT INTO content_intake.release_lineage(release_id,source_id,business_entry_id,script_version,
      candidate_id,candidate_version,content_valid_until,publication_policy)
    VALUES ('live-test','test-source','wording-1',1,'test-source',1,'infinity','direct-v1'),
           ('live-test','test-source','wording-2',1,'test-source',1,'infinity','direct-v1'),
           ('live-test','other-source','wording-1',1,'other-source',1,'infinity','direct-v1'),
           ('old-test','test-source','wording-1',1,'test-source',1,'infinity','direct-v1');
    INSERT INTO content_intake.parse_jobs(job_id,source_version,contributor_ids,generation,source_id,object_id,actor_id,state,started_at,finished_at)
    VALUES ('failed-test',1,ARRAY['test-actor'],1,'test-source','test-source','test-actor','failed',now(),now()),
           ('failed-other',1,ARRAY['test-actor'],1,'other-source','other-source','test-actor','failed',now(),now());
    INSERT INTO public.import_batches(import_batch_id,source_type,base_release_id,source_binding_hash,status,tenant_id)
    VALUES ('legacy-test','csv','old-test',repeat('a',64),'staged','test-tenant'),
           ('legacy-other','csv','old-test',repeat('a',64),'staged','other-tenant');
    COMMIT;
  `);
}

test('owner views preserve migration verification and limit results to published wording and scoped batch metadata', { timeout: 60_000 }, async () => {
  const pg = new Pg15Harness();
  let owner;
  try {
    pg.start();
    const database = pg.createDatabase('owner_acceptance');
    owner = await pg.connect(database.config);
    await applyMigrationPrefix(owner, 90);
    await owner.query('CREATE ROLE owner_read LOGIN INHERIT; GRANT app_owner_read TO owner_read');
    const result = await applyDatabaseMigrations(owner);
    assert.deepEqual(result.applied.map(step => step.id), [
      '0091_sop_entry_stop_batch', '0092_production_admin_query_policy', '0093_access_query_plans', '0094_access_revision_json',
    ]);
    assert.equal((await owner.query("SELECT to_regclass('analytics.owner_published_wording') AS view")).rows[0].view, null);

    const install = () => execFileSync(path.join(pg.bin, 'psql'), [
      '-X', '-w', '-h', pg.socket, '-p', String(pg.port), '-U', pg.owner, '-d', database.name, '-f', '-',
    ], { env: pg.environment, input: readFileSync(script), encoding: 'utf8', timeout: 20_000 });
    install();
    install();
    await verifyDatabaseMigrations(owner);

    const connection = ['-h', pg.socket, '-p', String(pg.port), '-U', pg.owner, '-d', database.name];
    const viewDump = execFileSync(path.join(pg.bin, 'pg_dump'), [
      ...connection, '--schema-only', '--clean', '--if-exists', '--table=analytics.owner_published_wording',
    ], { env: pg.environment, encoding: 'utf8', timeout: 20_000 });
    execFileSync(path.join(pg.bin, 'psql'), [
      ...connection, '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-f', '-',
    ], { env: pg.environment, input: viewDump, encoding: 'utf8', timeout: 20_000 });
    await verifyDatabaseMigrations(owner);

    await owner.query('BEGIN');
    await owner.query('ALTER VIEW analytics.owner_published_wording RENAME COLUMN title TO changed_title');
    await assert.rejects(verifyDatabaseMigrations(owner), /exact owner view manifest/);
    await owner.query('ROLLBACK');

    await owner.query('BEGIN');
    await owner.query('GRANT SELECT ON analytics.owner_published_wording TO app_runtime');
    await assert.rejects(verifyDatabaseMigrations(owner), /owner view access boundary/);
    await owner.query('ROLLBACK');

    await seedCurrentPublication(owner);
    await owner.query('SET ROLE owner_read');
    assert.deepEqual((await owner.query('SELECT release_id FROM analytics.owner_current_release')).rows,
      [{ release_id: 'live-test' }]);
    assert.deepEqual((await owner.query('SELECT wording_id, answer_text FROM analytics.owner_published_wording ORDER BY wording_id')).rows,
      [{ wording_id: 'legacy-wording', answer_text: 'Legacy answer' }, { wording_id: 'wording-1', answer_text: 'Approved answer' }]);
    assert.deepEqual((await owner.query('SELECT batch_id, batch_status FROM analytics.owner_material_batches ORDER BY batch_id')).rows,
      [{ batch_id: 'failed-test', batch_status: 'failed' }, { batch_id: 'legacy-test', batch_status: 'staged' }]);
    await assert.rejects(owner.query('SELECT material FROM content_intake.candidate_versions'), { code: '42501' });
    assert.equal((await owner.query("SELECT has_table_privilege(current_user, 'analytics.owner_material_batches', 'INSERT,UPDATE,DELETE') AS allowed")).rows[0].allowed, false);
    await owner.query('RESET ROLE');
    await owner.query('SET ROLE app_runtime');
    await assert.rejects(owner.query('SELECT * FROM analytics.owner_published_wording'), { code: '42501' });
  } finally {
    if (owner) await owner.end();
    pg.stop();
  }
});

test('known test samples remain writable when the exact catalogue advances from 90 to 94', { timeout: 60_000 }, async () => {
  const pg = new Pg15Harness();
  let owner;
  try {
    pg.start();
    const setup = await pg.connect({ host: pg.socket, port: pg.port, user: pg.owner, database: 'postgres' });
    try {
      await setup.query('CREATE DATABASE customer_agent_intake_test');
    } finally {
      await setup.end();
    }
    owner = await pg.connect({ host: pg.socket, port: pg.port, user: pg.owner, database: 'customer_agent_intake_test' });
    await applyMigrationPrefix(owner, 90);
    await owner.query(`
      CREATE ROLE shinemage_test LOGIN NOINHERIT;
      CREATE SCHEMA dbeaver_sandbox AUTHORIZATION shinemage_test;
      SET ROLE shinemage_test;
      CREATE TABLE dbeaver_sandbox.samples (id integer PRIMARY KEY, title text NOT NULL, answer text NOT NULL);
      INSERT INTO dbeaver_sandbox.samples VALUES (1,'sample title','local edits');
      RESET ROLE;
    `);
    await applyDatabaseMigrations(owner);
    await verifyDatabaseMigrations(owner);
    await owner.query('SET ROLE shinemage_test');
    assert.deepEqual((await owner.query('SELECT answer FROM dbeaver_sandbox.samples')).rows, [{ answer: 'local edits' }]);
    await assert.rejects(owner.query('SELECT material FROM content_intake.candidate_versions'), { code: '42501' });
    await owner.query('RESET ROLE');
    await owner.query('BEGIN');
    await owner.query('GRANT SELECT ON dbeaver_sandbox.samples TO PUBLIC');
    await assert.rejects(verifyDatabaseMigrations(owner), /test samples access boundary/);
    await owner.query('ROLLBACK');
    await owner.query('CREATE TABLE dbeaver_sandbox.unapproved_table (id int)');
    await assert.rejects(verifyDatabaseMigrations(owner), /exact test samples manifest/);
  } finally {
    if (owner) await owner.end();
    pg.stop();
  }
});

test('a failed legacy import restores the source only when its recovery trigger is enabled', { timeout: 60_000 }, async () => {
  const pg = new Pg15Harness();
  let owner;
  try {
    pg.start();
    const database = pg.createDatabase('import_recovery');
    owner = await pg.connect(database.config);
    await applyDatabaseMigrations(owner);
    await seedCurrentPublication(owner);
    await owner.query(`
      INSERT INTO public.authoritative_source_versions(tenant_id,source_version_id,source_ref,domain,upstream_version,
        snapshot_sha256,use_class,owner_role,approval_evd,approved_by,approved_at,review_due_at)
      VALUES ('test-tenant','srcv_recovery','SRC-RECOVERY','aftersale','synthetic',repeat('b',64),
        'canonical','owner','synthetic','synthetic',now(),now()+interval '1 day');
      INSERT INTO public.source_snapshot_revisions(import_batch_id,source_version_id,domain,previous_sha256,new_sha256)
      VALUES ('legacy-test','srcv_recovery','aftersale',repeat('a',64),repeat('b',64));
    `);
    const snapshot = () => owner.query(`
      SELECT snapshot_sha256=repeat('a',64) AS restored, EXISTS(
        SELECT 1 FROM public.source_snapshot_revisions WHERE import_batch_id='legacy-test'
      ) AS revision_retained
      FROM public.authoritative_source_versions WHERE source_version_id='srcv_recovery'
    `).then(result => result.rows[0]);
    const failBatch = () => owner.query(`
      UPDATE public.import_batches SET status='failed', finished_at=now(),
        error_report=jsonb_build_object('code','VALIDATION_FAILED','diagnostic_id','diag_' || repeat('a',32))
      WHERE import_batch_id='legacy-test'
    `);
    await owner.query('BEGIN');
    await owner.query('ALTER TABLE public.import_batches DISABLE TRIGGER import_batches_restore_snapshots');
    await owner.query('ALTER TABLE public.import_batches DISABLE TRIGGER backend_review_sync_wait_on_batch_failed');
    await failBatch();
    assert.deepEqual(await snapshot(), { restored: false, revision_retained: true });
    await owner.query('ROLLBACK');

    await failBatch();
    assert.deepEqual(await snapshot(), { restored: true, revision_retained: false });
  } finally {
    if (owner) await owner.end();
    pg.stop();
  }
});
