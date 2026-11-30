import type { PoolClient } from 'pg';
import type { FaqAiStartupCode, ManagedFaqAiBootstrap } from '../../runtime-config/faq-ai.js';
import { source } from '../authority.js';
import type { IntakePool } from '../transaction.js';
import { isActiveFaqAiSource } from './scope.js';

// Frozen schema-v1.37 post-install bodies. Hash pg_proc.prosrc so comments and
// statement boundaries in a migration file cannot stand in for installed code.
const FUNCTION_BODIES = {
  'intake_faq_ai.lock_runner(text,text,text,text,text)': '57c3e43d966a971eeba297ab9be0b541b11580e80a4e38f9012354353f61ceb4',
  'intake_faq_ai.bind_edit_result()': 'd3b343aee1a71b4260b688d01ed58f35cbe5a9828b85e67d6afe9fa30a59d9d5',
  'intake_faq_ai.publication_quality_passed(text,bigint)': 'a0662c126c85202a742caaebb85b9b5f88c77ac585f2512c579656d41b09829b',
  'content_intake.publish_candidate(text,jsonb,jsonb)': '0c195c2d286b4e086173484f696375c7c928eb21e5cc37e119feb6179cad8dcb',
};

const TABLES = {
  runners: {
    columns: 'identity_id:identifier tenant_id:identifier app_id:identifier source_id:identifier model_id:identifier credential_sha256:sha256 can_edit:bool can_review:bool valid_until:timestamptz',
    constraints: 'fpu',
  },
  runs: {
    columns: 'run_id:identifier identity_id:identifier tenant_id:identifier app_id:identifier source_id:identifier model_id:identifier operator_id:identifier facts_version:version revocation_generation:generation payload_sha256:sha256 recorded_at:timestamptz',
    constraints: 'fffp',
  },
  edits: {
    columns: 'run_id:identifier job_id:identifier prior_id:identifier prior_version:version prior_digest:sha256 source_id:identifier object_id:identifier object_sha256:sha256 human_contributors:_text',
    constraints: 'cfffffpu',
  },
  edit_results: {
    columns: 'run_id:identifier candidate_id:identifier candidate_version:version candidate_digest:sha256',
    constraints: 'ffpu',
  },
  reviews: {
    columns: 'run_id:identifier candidate_id:identifier candidate_version:version candidate_digest:sha256 phase:text selection_sha256:sha256 checks:jsonb decision:text',
    constraints: 'cccffpu',
  },
};

export class FaqAiStartupError extends Error {
  constructor(readonly code: FaqAiStartupCode) {
    super(code);
    this.name = 'FaqAiStartupError';
  }
}

async function admittedClient(pool: IntakePool): Promise<PoolClient> {
  try {
    // The normal pool verifies SET ROLE, sole membership and the purpose
    // boundary on every checkout. Checking all three also probes their logins.
    return await pool.connect();
  } catch {
    throw new FaqAiStartupError('FAQ_AI_PURPOSE_UNAVAILABLE');
  }
}

async function approvedPostState(client: PoolClient): Promise<boolean> {
  for (const [signature, digest] of Object.entries(FUNCTION_BODIES)) {
    const result = await client.query<{ valid: boolean }>(`SELECT
      p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex')=$2
      AND CASE WHEN $1 LIKE 'content_intake.%'
        THEN pg_catalog.pg_get_userbyid(p.proowner)='intake_runtime_fn_owner'
        ELSE p.proowner=n.nspowner END
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE'
      ) AS valid
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE p.oid=pg_catalog.to_regprocedure($1)`, [signature, digest]);
    if (result.rows[0]?.valid !== true) return false;
  }

  for (const [table, expected] of Object.entries(TABLES)) {
    const result = await client.query<{ columns: string; constraints: string; valid: boolean }>(`SELECT
      string_agg(a.attname||':'||type.typname,' ' ORDER BY a.attnum) AS columns,
      (SELECT string_agg(c.contype::text,'' ORDER BY c.contype) FROM pg_catalog.pg_constraint c
        WHERE c.conrelid=t.oid AND c.convalidated) AS constraints,
      t.relkind='r' AND t.relowner=n.nspowner
      AND bool_and(a.attnotnull AND ns_type.nspname IN ('pg_catalog','content_intake')) AS valid
      FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
      JOIN pg_catalog.pg_type type ON a.atttypid=type.oid
      JOIN pg_catalog.pg_namespace ns_type ON type.typnamespace=ns_type.oid
      WHERE n.nspname='intake_faq_ai' AND t.relname=$1 GROUP BY t.oid,n.nspowner`, [table]);
    const row = result.rows[0];
    if (row?.valid !== true || row.columns !== expected.columns || row.constraints !== expected.constraints) return false;
  }

  const { rows } = await client.query<{ valid: boolean }>(`SELECT
    current_setting('server_version_num')::int BETWEEN 150000 AND 159999
    AND pg_catalog.has_schema_privilege('intake_faq_ai','USAGE')
    AND NOT pg_catalog.has_schema_privilege('intake_faq_ai','CREATE')
    AND pg_catalog.has_function_privilege('intake_faq_ai.lock_runner(text,text,text,text,text)','EXECUTE')
    AND pg_catalog.has_function_privilege('intake_faq_ai.publication_quality_passed(text,bigint)','EXECUTE')
    AND pg_catalog.has_function_privilege('intake_runtime_fn_owner','intake_faq_ai.publication_quality_passed(text,bigint)','EXECUTE')
    AND pg_catalog.has_function_privilege('content_intake.publish_candidate(text,jsonb,jsonb)','EXECUTE')
    AND NOT pg_catalog.has_any_column_privilege('intake_faq_ai.runners','SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT pg_catalog.has_table_privilege('intake_faq_ai.runners','DELETE,TRUNCATE,TRIGGER')
    AND NOT pg_catalog.has_table_privilege('intake_faq_ai.edit_results','INSERT')
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.unnest(ARRAY['intake_usage','intake_worker']) AS roles(role_name)
      WHERE pg_catalog.has_schema_privilege(role_name,'intake_faq_ai','USAGE,CREATE')
        OR pg_catalog.has_function_privilege(role_name,'intake_faq_ai.lock_runner(text,text,text,text,text)','EXECUTE')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.unnest(ARRAY['runs','edits','edit_results','reviews']) AS history(table_name)
      WHERE NOT pg_catalog.has_table_privilege('intake_faq_ai.'||table_name,'SELECT')
        OR (table_name<>'edit_results' AND NOT pg_catalog.has_table_privilege('intake_faq_ai.'||table_name,'INSERT'))
        OR pg_catalog.has_any_column_privilege('intake_faq_ai.'||table_name,'UPDATE')
        OR pg_catalog.has_table_privilege('intake_faq_ai.'||table_name,'DELETE,TRUNCATE,TRIGGER')
        OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_trigger t
          WHERE t.tgrelid=pg_catalog.to_regclass('intake_faq_ai.'||table_name)
            AND t.tgname='immutable_history' AND t.tgenabled='O' AND t.tgtype=27
            AND t.tgfoid=pg_catalog.to_regprocedure('content_intake.immutable_history()')
        )
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_attribute a ON a.attrelid=t.tgrelid
      WHERE t.tgrelid='content_intake.parse_jobs'::regclass AND t.tgname='faq_ai_edit_result'
        AND t.tgenabled='O' AND t.tgtype=17 AND t.tgattr::text=a.attnum::text AND a.attname='result_candidate_id'
        AND t.tgfoid=pg_catalog.to_regprocedure('intake_faq_ai.bind_edit_result()')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid='content_intake.publications'::regclass
        AND t.tgname='faq_ai_legacy_publication'
    ) AS valid`);
  return rows[0]?.valid === true;
}

const verified = Symbol('managed-faq-ai');
export type VerifiedFaqAi = Readonly<{ scope: ManagedFaqAiBootstrap; [verified]: true }>;

/** Check the installed contract and registered source before the server binds.
 * Runner rows are private to the approved credential lock. Every edit/review
 * checks the caller credential, capability and deadline in its own transaction. */
export async function verifyManagedFaqAi(scope: ManagedFaqAiBootstrap,
  pools: { business: IntakePool; usage: IntakePool; worker: IntakePool }): Promise<VerifiedFaqAi> {
  for (const pool of [pools.usage, pools.worker]) (await admittedClient(pool)).release();
  const client = await admittedClient(pools.business);
  let destroy = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='2s'");
    if (!await approvedPostState(client)) throw new FaqAiStartupError('FAQ_AI_CONTRACT_MISMATCH');
    try {
      if (!isActiveFaqAiSource(await source(client, scope.sourceId), scope)) {
        throw new FaqAiStartupError('FAQ_AI_SOURCE_UNAVAILABLE');
      }
    } catch {
      throw new FaqAiStartupError('FAQ_AI_SOURCE_UNAVAILABLE');
    }
    await client.query('COMMIT');
    // The brand is issued only after the read-only transaction completes.
    return Object.freeze({ scope, [verified]: true });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    if (error instanceof FaqAiStartupError) throw error;
    throw new FaqAiStartupError('FAQ_AI_CONTRACT_MISMATCH');
  } finally {
    client.release(destroy);
  }
}
