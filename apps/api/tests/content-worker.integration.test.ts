import { createHash as sha } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { applyDatabaseMigrations } from '@customer-agent/database';
import { seedContentWriteAuthority } from './support/write-authority.js';
import { Pg15Harness } from '@customer-agent/database/testkit';
import { createApiApp } from '../src/app.js';
import { createContentImportService } from '../src/content-import-service.js';
import { createContentObjectStore } from '../src/content-object-store.js';
import { createContentReviewService } from '../src/content-review-service.js';
import { workerTarget } from '../src/content-worker-readiness.js';
import { createContentWorker } from '../src/content-worker.js';
import { createMockAccessEvaluator } from '../src/access/evaluator.js';
import { createProductAuthService } from '../src/product-auth-service.js';
import { parseApiRuntimeConfig } from '../src/runtime-config.js';
import { createServiceRepository } from '../src/service-repository.js';

const enabled = process.env.CUSTOMER_AGENT_API_PG15_INTEGRATION === '1';
const HMAC = Object.freeze({
  currentVersion: 'hmac-idempotency-v1',
  keys: Object.freeze({ 'hmac-idempotency-v1': 'synthetic-t3-idempotency-material-0001' }),
});
const LOG_HASH = Object.freeze({ version: 'hmac-log-v1', key: 'synthetic-t3-log-hash-material-00000001' });
const INTENT = Object.freeze({ version: 'itax_synthetic_t3_v1', id: 'intent_synthetic_t3_shipping' });
const REVIEW = Object.freeze({
  leadSubject: 'synthetic_lead',
  managerSubject: 'synthetic_manager',
  evidenceId: 'EVD-T3-REVIEW-001',
});
const BINDINGS = Object.freeze([
  { domain: 'aftersale', source_version_id: 'srcv_t3_aftersale_v1', source_ref: 'SRC-T3-AFTERSALE' },
  { domain: 'campaign', source_version_id: 'srcv_t3_campaign_v1', source_ref: 'SRC-T3-CAMPAIGN' },
  { domain: 'presale', source_version_id: 'srcv_t3_presale_v1', source_ref: 'SRC-T3-PRESALE' },
  { domain: 'product', source_version_id: 'srcv_t3_product_v1', source_ref: 'SRC-T3-PRODUCT' },
] as const);
const CSV = Buffer.from([
  'script_id,category,title,answer_text,source_version_id,source_ref,question_text,risk_level,has_conflict',
  'shipping-001,presale,发货时效,您好订单将在付款后发出,srcv_t3_presale_v1,SRC-T3-PRESALE,什么时候发货,high,false',
  '',
].join('\n'));
const verifier = 'v'.repeat(43);
const challenge = sha('sha256').update(verifier).digest('base64url');

describe.skipIf(!enabled)('content worker and restricted review', () => {
  let harness: Pg15Harness;
  let admin: Client;
  let app: FastifyInstance;
  let worker: ReturnType<typeof createContentWorker>;
  let storeRoot: string;
  let workerUrl: string;
  let reviewUrl: string;

  beforeEach(async () => {
    harness = new Pg15Harness();
    harness.start();
    const db = harness.createDatabase('worker');
    admin = await harness.connect(db.config);
    await applyDatabaseMigrations(admin);
    await admin.query(`
      CREATE ROLE t3_runtime LOGIN; GRANT app_runtime TO t3_runtime;
      CREATE ROLE t3_admin LOGIN; GRANT app_content_admin TO t3_admin;
      CREATE ROLE t3_auth LOGIN NOINHERIT; GRANT app_backend_auth TO t3_auth;
      CREATE ROLE t3_worker LOGIN NOINHERIT; GRANT app_backend_worker TO t3_worker;
      CREATE ROLE t3_review LOGIN NOINHERIT; GRANT app_backend_review TO t3_review;
    `);
    const socket = new URLSearchParams({ host: harness.socket, port: String(harness.port) });
    const conn = (user: string) => `postgresql://${user}@localhost/${db.name}?${socket}`;
    workerUrl = conn('t3_worker');
    reviewUrl = conn('t3_review');
    storeRoot = mkdtempSync(path.join(tmpdir(), 'ca-t3-store-'));
    const digest = sha('sha256').update(CSV).digest('hex');
    for (const binding of BINDINGS) {
      await admin.query(`
        INSERT INTO public.authoritative_source_versions(
          source_version_id, source_ref, domain, upstream_version, snapshot_sha256,
          use_class, owner_role, approval_evd, approved_by, approved_at, review_due_at
        ) VALUES ($1,$2,$3,'synthetic-t3',$4,'canonical','ROLE-CONTENT-LEAD','EVD-T3-SOURCE',
          'synthetic-owner', clock_timestamp() - interval '1 day', clock_timestamp() + interval '365 days')
      `, [binding.source_version_id, binding.source_ref, binding.domain, digest]);
    }
    await admin.query(`
      INSERT INTO public.intent_taxonomy_versions(intent_taxonomy_version, approval_evd, approved_by, approved_at)
      VALUES ($1,'EVD-T3-TAXONOMY','synthetic-owner', clock_timestamp())
    `, [INTENT.version]);
    await admin.query(`
      INSERT INTO public.intent_taxonomy_entries(intent_taxonomy_version, intent_id, label, lifecycle)
      VALUES ($1,$2,'合成发货', 'active')
    `, [INTENT.version, INTENT.id]);
    await admin.query("SELECT pg_catalog.set_config('app.semantic_asset_write', 'publish', false)");
    await admin.query(`
      INSERT INTO public.semantic_source_assets(
        source_asset_id, source, origin_fingerprint, origin_fingerprint_key_version
      ) VALUES ('sa_shipping-001', 'manual', encode(sha256(convert_to('origin:shipping-001','UTF8')),'hex'), 'hmac-synthetic-v1')
    `);
    for (const [id, user, cap] of [
      ['synthetic_lead', 'usr_t3_lead', 'content_review_lead'],
      ['synthetic_manager', 'usr_t3_manager', 'content_review_manager'],
      ['synthetic_quality', 'usr_t3_quality', 'content_quality_reviewer'],
      ['synthetic_seat', 'usr_t3_seat', null],
    ] as const) {
      await admin.query(`
        INSERT INTO backend_identity.subject_bindings(binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role)
        VALUES ($1,'synthetic','synthetic-tenant',$1,$2,encode(sha256(convert_to($1,'UTF8')),'hex'),true,'coach')
      `, [id, user]);
      if (cap) {
        await admin.query(`
          INSERT INTO backend_identity.capability_bindings(user_id,capability,enabled,evidence_id)
          VALUES ($1,$2,true,'EVD-T3-CAP')
        `, [user, cap]);
      }
    }
    // The historical batch chain is operator-only, so the identity that uploads and cancels
    // is a separate owner binding. The three reviewer identities stay coach: their capability
    // bindings drive the review queue, and none of them may drive the batch chain.
    await admin.query(`
      INSERT INTO backend_identity.subject_bindings(binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role)
      VALUES ('synthetic_t3_importer','synthetic','synthetic-tenant','synthetic_t3_importer','usr_t3_importer',
        encode(sha256(convert_to('synthetic_t3_importer','UTF8')),'hex'),true,'owner')
    `);
    // Import reads authorization_sources, so the importer must hold an import grant for every
    // domain the worker fixture uploads.
    await seedContentWriteAuthority(admin, {
      tenantId: 'tenant-t3', appId: 'app-t3', brandId: 'brand-t3',
      signer: { principalId: 't3-signer', userId: 'usr_t3_owner', jobId: 'job-t3-director', role: 'director' },
      recipients: [
        { principalId: 't3-importer', userId: 'usr_t3_importer', jobId: 'job-t3-director', role: 'director' },
        { principalId: 't3-lead', userId: 'usr_t3_lead', jobId: 'job-t3-lead', role: 'lead' },
        { principalId: 't3-manager', userId: 'usr_t3_manager', jobId: 'job-t3-manager', role: 'manager' },
        { principalId: 't3-quality', userId: 'usr_t3_quality', jobId: 'job-t3-quality', role: 'lead' },
      ],
      domains: ['aftersale', 'campaign', 'presale', 'product'],
      actions: ['import'],
    });
    const repository = createServiceRepository({
      connectionString: conn('t3_runtime'), poolMax: 4, connectionTimeoutMs: 2000, readinessTimeoutMs: 3000,
    });
    const store = createContentObjectStore(storeRoot);
    const auth = await createProductAuthService(
      { connectionString: conn('t3_auth'), poolMax: 2, connectionTimeoutMs: 2000, readinessTimeoutMs: 3000 },
      {
        authorizeUrl: (state) => `http://127.0.0.1:9/authorize?state=${state}`,
        exchange: async (code) => code,
        close: () => undefined,
      },
      'mock',
    );
    app = createApiApp({
      config: parseApiRuntimeConfig({
        CUSTOMER_AGENT_PROFILE: 'test', AUTH_MODE: 'mock', AUTH_SESSION_MODE: 'product',
        CUSTOMER_AGENT_API_PORT: '0', CUSTOMER_AGENT_BUILD_VERSION: 'synthetic-t3',
      }),
      accessEvaluator: createMockAccessEvaluator(),
      repository,
      authService: auth,
      contentImportDependencies: { service: createContentImportService(store, repository.contentImport, HMAC, LOG_HASH) },
      contentReviewDependencies: { service: createContentReviewService({
        connectionString: reviewUrl, poolMax: 2, connectionTimeoutMs: 2000, readinessTimeoutMs: 3000,
      }) },
    });
    worker = createContentWorker(
      { connectionString: workerUrl, poolMax: 2, connectionTimeoutMs: 2000, readinessTimeoutMs: 3000 },
      store,
      { intentTaxonomyVersion: INTENT.version, intentId: INTENT.id, reviewCommitment: REVIEW },
    );
  }, 120_000);

  afterEach(async () => {
    await worker?.close();
    await app?.close();
    await admin?.end();
    harness?.stop();
  }, 60_000);

  async function productToken(bindingId: string): Promise<string> {
    const created = await app.inject({
      method: 'POST', url: '/v1/auth/login-requests',
      payload: { client_challenge: challenge, challenge_method: 'S256' },
    });
    const login = created.json() as { login_id: string; authorize_url: string };
    const state = new URL(login.authorize_url).searchParams.get('state');
    expect((await app.inject({ url: `/v1/auth/callback?state=${state}&code=${bindingId}` })).statusCode).toBe(200);
    const exchanged = await app.inject({
      method: 'POST', url: `/v1/auth/login-requests/${login.login_id}/exchange`,
      payload: { client_verifier: verifier },
    });
    expect(exchanged.statusCode).toBe(200);
    return exchanged.json().access_token as string;
  }

  function multipart(file = CSV, bindings: readonly { domain: string; source_version_id: string }[] = BINDINGS): Buffer {
    const boundary = '----t3boundary';
    const json = JSON.stringify(bindings.map(({ domain, source_version_id }) => ({ domain, source_version_id })));
    return Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="source_bindings"\r\n\r\n${json}\r\n--${boundary}--\r\n`),
    ]);
  }

  async function importBatch(key: string): Promise<string> {
    const owner = await productToken('synthetic_t3_importer');
    const imported = await app.inject({
      method: 'POST', url: '/v1/content/import',
      headers: {
        authorization: `Bearer ${owner}`,
        'idempotency-key': key,
        'content-type': 'multipart/form-data; boundary=----t3boundary',
      },
      payload: multipart(),
    });
    expect(imported.statusCode).toBe(202);
    return imported.json().import_batch_id as string;
  }

  it('stages a 501-row import without dual-review parking', async () => {
    const file = Buffer.from([
      CSV.toString().split('\n')[0],
      // staging script ids also become question ids (`q_<id>`); the frozen
      // `content_questions_are_valid` regex needs at least 8 characters after
      // `q_`, so pad the synthetic ids rather than using `scale-0`.
      ...Array.from({ length: 501 }, (_, i) => `scale-${String(i).padStart(4, '0')},presale,合成标题${i},合成回答${i},srcv_t3_presale_scale,SRC-T3-PRESALE,合成问题${i},low,false`),
      '',
    ].join('\n'));
    const bindings = BINDINGS.map((b) => ({ ...b, source_version_id: b.source_version_id.replace('_v1', '_scale') }));
    for (const b of bindings) await admin.query(`
      INSERT INTO public.authoritative_source_versions(
        source_version_id,source_ref,domain,upstream_version,snapshot_sha256,use_class,
        owner_role,approval_evd,approved_by,approved_at,review_due_at
      ) VALUES($1,$2,$3,'synthetic-scale',$4,'canonical','ROLE-CONTENT-LEAD',
        'EVD-SCALE-SOURCE','synthetic-owner',clock_timestamp(),clock_timestamp()+interval '365 days')
    `, [b.source_version_id,b.source_ref,b.domain,sha('sha256').update(file).digest('hex')]);
    const lead = await productToken('synthetic_lead');
    const importer = await productToken('synthetic_t3_importer');
    const uploaded = await app.inject({ method: 'POST', url: '/v1/content/import',
      headers: { authorization: `Bearer ${importer}`, 'idempotency-key': 'scale-import',
        'content-type': 'multipart/form-data; boundary=----t3boundary' }, payload: multipart(file, bindings) });
    expect(uploaded.statusCode, uploaded.body).toBe(202);
    const batchId = uploaded.json().import_batch_id as string;
    expect(await worker.runOnce()).toBe('finished');
    const status = await app.inject({ url: `/v1/content/import/${batchId}`, headers: { authorization: `Bearer ${lead}` } });
    expect(status.json().status).toBe('staged');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.staging_scripts WHERE import_batch_id=$1', [batchId])).rows[0].n).toBe(501);
    const listed = await app.inject({ url: '/v1/admin/content/reviews', headers: { authorization: `Bearer ${lead}` } });
    expect(listed.json().items ?? []).toEqual([]);
  }, 60_000);

  it('refuses the wrong database or a read-only role before touching a pending lease', async () => {
    await importBatch('idem-t3-target');
    const queue = async () => (await admin.query("SELECT * FROM public.outbox_jobs WHERE job_type='import_validate'")).rows;
    const pending = await queue();
    expect(pending).toMatchObject([{ status: 'pending', attempts: 0, lease_owner: null }]);
    const owner = { data: harness.data, login: 't3_worker' };
    const other = await harness.connect(harness.createDatabase('other').config);
    const guarded = (stackTarget: string) => createContentWorker(
      { connectionString: workerUrl, poolMax: 1, connectionTimeoutMs: 2000, readinessTimeoutMs: 3000 },
      createContentObjectStore(storeRoot),
      { stackTarget, intentTaxonomyVersion: INTENT.version, intentId: INTENT.id, reviewCommitment: REVIEW },
    );
    const wrong = guarded(await workerTarget(other, owner).finally(() => other.end()));
    const target = await workerTarget(admin, owner);
    try {
      await expect(wrong.checkAccess()).rejects.toThrow('WORKER_TARGET_MISMATCH');
      await expect(wrong.runOnce()).rejects.toThrow('WORKER_TARGET_MISMATCH');
    } finally { await wrong.close(); }
    await admin.query('ALTER ROLE t3_worker SET default_transaction_read_only=on');
    const readOnly = guarded(target);
    try {
      await expect(readOnly.checkAccess()).rejects.toThrow('WORKER_ACCESS_UNAVAILABLE');
      await expect(readOnly.runOnce()).rejects.toThrow('WORKER_ACCESS_UNAVAILABLE');
    } finally {
      await readOnly.close();
      await admin.query('ALTER ROLE t3_worker RESET default_transaction_read_only');
    }
    const ready = guarded(target);
    try {
      await ready.checkAccess();
      expect(await queue()).toEqual(pending);
      expect(await ready.runOnce()).toBe('finished');
    } finally { await ready.close(); }
  });

  it('stages a claimed import without dual-review waits', async () => {
    const owner = await productToken('synthetic_lead');
    const batchId = await importBatch('idem-t3-1');
    await admin.query('REVOKE app_backend_worker FROM t3_worker');
    await expect(worker.checkAccess()).rejects.toThrow('WORKER_ROLE_INVALID');
    await expect(worker.runOnce()).rejects.toThrow('WORKER_ROLE_INVALID');
    await admin.query('GRANT app_backend_worker TO t3_worker');
    await worker.checkAccess();
    expect(await worker.runOnce()).toBe('finished');
    const status = await app.inject({ url: `/v1/content/import/${batchId}`, headers: { authorization: `Bearer ${owner}` } });
    expect(status.json().status).toBe('staged');
    const lead = await productToken('synthetic_lead');
    const listed = await app.inject({ url: '/v1/admin/content/reviews', headers: { authorization: `Bearer ${lead}` } });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items ?? []).toEqual([]);
  });

  it('cancels a staged import', async () => {
    const owner = await productToken('synthetic_t3_importer');
    const batchId = await importBatch('idem-t3-cancel');
    expect(await worker.runOnce()).toBe('finished');
    const cancelled = await app.inject({
      method: 'POST', url: `/v1/content/import/${batchId}/cancel`,
      headers: { authorization: `Bearer ${owner}`, 'idempotency-key': 'cancel-t3', 'content-type': 'application/json' },
      payload: { reason: 't3-cancel' },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect((await admin.query('SELECT status FROM public.import_batches WHERE import_batch_id=$1', [batchId])).rows[0].status).toBe('failed');
  });

  it('recovers the review queue after an idle database connection is closed', async () => {
    const lead = await productToken('synthetic_lead');
    const list = () => app.inject({ url: '/v1/admin/content/reviews', headers: { authorization: `Bearer ${lead}` } });
    expect((await list()).statusCode).toBe(200);
    const diagnostic = vi.spyOn(console, 'error');
    try {
      const killed = await admin.query(`SELECT pg_terminate_backend(pid, 3000) AS stopped
        FROM pg_stat_activity WHERE datname=current_database() AND usename='t3_review' AND state='idle'`);
      expect(killed.rows).toEqual([{ stopped: true }]);
      await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledWith(
        expect.stringMatching(/^\[api\] diagnostic=DATABASE_IDLE_CLIENT_FAILED database_code=57P01 at=/u),
      ));
    } finally {
      diagnostic.mockRestore();
    }
    expect((await list()).statusCode).toBe(200);
  });

  it('leaves the dual-review queue empty after org-reviewed staging', async () => {
    const batchId = await importBatch('idem-t3-same-subject');
    expect(await worker.runOnce()).toBe('finished');
    const lead = await productToken('synthetic_lead');
    const listed = await app.inject({ url: '/v1/admin/content/reviews', headers: { authorization: `Bearer ${lead}` } });
    expect(listed.json().items ?? []).toEqual([]);
    const status = await app.inject({ url: `/v1/content/import/${batchId}`, headers: { authorization: `Bearer ${lead}` } });
    expect(status.json().status).toBe('staged');
  });

  it('fences heartbeat on a mismatched lease_version', async () => {
    await importBatch('idem-t3-lease');
    const client = new Client({ connectionString: workerUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE app_backend_worker');
      const claimed = await client.query<{ claimed_job_id: string; claimed_lease_version: string }>(
        "SELECT claimed_job_id, claimed_lease_version::text FROM public.claim_content_import_validation('fence_owner', 60)",
      );
      const job = claimed.rows[0];
      expect(job?.claimed_job_id).toBeTruthy();
      await expect(client.query(
        'SELECT public.heartbeat_content_import_validation($1,$2,$3,$4)',
        [job?.claimed_job_id, 'fence_owner', Number(job?.claimed_lease_version) + 1, 60],
      )).rejects.toThrow();
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });
});
