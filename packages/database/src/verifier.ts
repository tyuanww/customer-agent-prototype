import { createHash } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { withExclusiveDatabaseClient } from './client.js';
import { databaseDiagnostic, DatabaseMigrationError } from './errors.js';
import { generatedMigrationCatalogue } from './generated/migrations.generated.js';
import { inspectMigrationCatalogue } from './planner.js';
import type { DatabaseClient, DatabaseQueryClient, DatabaseVerificationReport, ExecutableMigrationCatalogue } from './types.js';

interface InventoryRow extends QueryResultRow {
  tables: number;
  views: number;
  functions: number;
  pgcrypto: string | null;
  pg_trgm: string | null;
}

interface RoleRow extends QueryResultRow {
  total: number;
  safe: number;
  memberships: number;
}

interface ManifestRow extends QueryResultRow {
  manifest: string;
  entries: number;
}

interface CommentRow extends QueryResultRow {
  schema_comment: string | null;
}

interface ShapeRow extends QueryResultRow {
  missing_tables: string;
  missing_views: string;
  missing_functions: string;
  missing_function_signatures: string;
  unsafe_view_owners: string;
  search_projection: string;
}

interface SeedRow extends QueryResultRow {
  policy_keys: string[];
  enabled_count: number;
}

const REQUIRED_TABLES = Object.freeze([
  'app_users', 'privacy_notices', 'notice_decisions', 'authoritative_source_versions',
  'authoritative_source_suspensions', 'intent_taxonomy_versions', 'intent_taxonomy_entries',
  'intent_taxonomy_mappings', 'scripts', 'script_questions', 'query_events',
  'semantic_source_assets', 'candidate_impressions', 'adoption_events', 'escalate_actions',
  'iteration_tasks', 'iteration_task_status_audits', 'work_order_import_batches',
  'work_order_records', 'work_order_export_audits', 'change_audits', 'import_batches',
  'content_quality_review_plans', 'content_quality_review_evidence', 'content_review_decisions',
  'import_batch_source_bindings', 'staging_scripts', 'content_releases', 'release_source_bindings',
  'release_items', 'content_current', 'announcements', 'snapshot_offline_leases',
  'source_denial_audits', 'client_sync_state', 'policy_flags', 'idempotency_keys',
  'rate_limit_buckets', 'outbox_jobs', 'rewrite_logs',
  'owner_acceptance_records', 'owner_acceptance_revocations',
  'source_snapshot_revisions',
]);
const REQUIRED_VIEWS = Object.freeze([
  'v_release_source_gate', 'v_scripts_recommendable',
  // 0018 owner read surface. Owned by cs_ai_definer and the only thing app_owner_read
  // may read, so they are part of the verified shape, not an optional extra.
  'vw_owner_asked_questions', 'vw_owner_shown_scripts',
  'vw_owner_unmatched_questions', 'vw_owner_agent_daily',
]);
const REQUIRED_FUNCTION_SIGNATURES = Object.freeze([
  'publish_content_release(text,text,text,text,text)',
  'rollback_content_release(text,text,text,text,text)',
  'enqueue_content_import(text,text,text,text,bigint,jsonb,text,text)',
  'enqueue_work_order_import(text,text,text,text,text,text,bigint,text,timestamp with time zone,timestamp with time zone,text,text)',
  'search_recommendable_scripts(text,text,text)',
  'issue_snapshot_offline_lease(text,text,integer)',
  'validate_snapshot_offline_lease(text,text,text,text)',
  'read_snapshot_page(text,text,text,text,text,integer)',
  'record_source_denial_audit(text,text,text,text,text,text,text,text,text,text)',
  'record_runtime_source_denial_audit(text,text,text,text,text,text,text,text,text,text)',
  'record_admin_source_denial_audit(text,text,text,text,text,text,text,text,text,text)',
  'record_content_review_decision(text,text,text,text,text,text,text,text,timestamp with time zone,text)',
  'freeze_content_quality_review_plan(text,text,bigint,text,text,text,timestamp with time zone,integer,integer,integer,text,text,text,jsonb)',
  'record_content_quality_review_evidence(text,integer,integer,integer,integer,integer,integer,integer,integer,text,text,text)',
  'finalize_content_import_validation(text,text,bigint,text,text,jsonb,jsonb)',
  'finalize_work_order_import_validation(text,text,bigint,text,text,jsonb,integer,jsonb)',
  'record_org_reviewed_quality_evidence(text,text,bigint,text,text,jsonb)',
  'finalize_org_reviewed_import_validation(text,text,bigint,text,jsonb)',
  'advance_source_snapshots(jsonb,text,text,text)',
  'restore_source_snapshots(text)',
  'assert_no_in_flight_content_import(text)',
  'cancel_actor_in_flight_imports(text,text)',
  'trg_restore_snapshots_on_import_failed()',
]);
const REQUIRED_FUNCTIONS = Object.freeze(
  REQUIRED_FUNCTION_SIGNATURES.map((signature) => signature.slice(0, signature.indexOf('('))),
);
const REQUIRED_SCHEMA_COMMENT_FRAGMENTS = Object.freeze([
  'schema.v1.17',
  'synthetic backend development only',
  'runtime activation and production NOT_CERTIFIED',
]);
const REQUIRED_POLICY_KEYS = Object.freeze([
  'auto_send',
  'autofill_adapter',
  'llm_ranker',
  'metrics_experimental_kpi',
  'rewrite',
]);
// 0017_rollback_previous_target adds resolve_previous_content_release; the +1 on each
// manifest below is that one function and its single GRANT to app_content_admin. The
// trigger manifest is unchanged. Recompute all four together when a later overlay lands.
// P2 adds sealed content_intake storage: include its ACL, functions and triggers
// in the same exact manifests, even before any application role is permitted.
//
// 0018_owner_read_views adds the app_owner_read role, four vw_owner_* views, and — the
// part that is easy to miss — SELECT on four base tables for cs_ai_definer. A view runs
// with its owner's privileges, so without those grants selecting the view fails with
// 42501 even when the role holds the view. That is why the ACL entry count moves by more
// than the four views: the definer's new table grants are part of it too.
// 0022 adds five private policy/trigger functions and eight privileges only for cs_ai_definer.
// 0023 adds two sealed quality tables, two private functions and three triggers; ACL stays identical.
// 0024 adds one sealed native publication function, with unchanged ACL and table shapes.
// 0025 adds immutable usage contexts and three private guards; the ACL is unchanged.
// 0026 adds one discovery index and its five columns to the object manifest only.
// 0027 adds a private rollback review lineage, two guards and three private functions.
// The legacy non-login definer receives SELECT on that table only to refuse unsafe inheritance.
// 0028 adds the complete family guard and publication trigger, and grants the
// non-login definer candidate SELECT only to refuse legacy family inheritance.
// 0029 adds the private capacity journal and two accounting indexes, no ACL change.
// 0030 replaces the private authorization_deadline body only. No new table and no application-role ACL.
// 0031 adds immutable policy/confirmation columns, composite foreign keys and shape constraints.
// 0032 replaces five private publishing/lineage functions; ACL and triggers stay identical.
// 0033 adds the approved NOLOGIN runtime capabilities, organization/locked directory
// protocols and the companion ACL after all existing product function bodies.
// The original app_* roles still do not gain content_intake access. Runtime
// LOGIN memberships are checked separately from immutable object ACLs.
// Trigger definitions include WHEN and deferrability: same-transaction organization
// evidence must not be weakened without failing this exact verifier.
// Domain USAGE adds four existing default PUBLIC entries, not schema/table access.
// Their CHECKs and full definitions are separate from table constraints and columns.
// 0034 adds five invoker format functions (default PUBLIC EXECUTE remains
// behind the sealed schema), four INSERT guards, and CSV input constraints.
// No table grants, runtime roles or existing function bodies change.
// 0035 adds exactly eight helper EXECUTEs to the NOLOGIN function owner.
// Objects, function bodies/security attributes and triggers remain unchanged.
// 0036 adds three SOP media tables. Their owner manifest is separate from the
// consumed 0035 prefix, which the legacy CHECK step still verifies.
const EXPECTED_ACL_MANIFEST_ENTRIES = 550;
const EXPECTED_ACL_MANIFEST_SHA256 = '7890fde2f2bf59f2a941aa020864951091a8eef73e8010d869e14054fcefa38d';
const EXPECTED_OBJECT_MANIFEST_ENTRIES = 3090;
const EXPECTED_OBJECT_MANIFEST_SHA256 = 'c31a0c03694ec13c86ba15eb596c6b47c5164335712d839bc53cc0fb40e0de03';
const EXPECTED_SUCCESSOR_TABLES = 100;
const EXPECTED_V127_OBJECT_MANIFEST_ENTRIES = 3213;
const EXPECTED_V127_OBJECT_MANIFEST_SHA256 = '4cb53a4767692dadf2127fbecb12c0f0a37b886880a47c593fdb4e48a8597990';
const EXPECTED_FUNCTION_SECURITY_ENTRIES = 255;
const EXPECTED_FUNCTION_SECURITY_SHA256 = '51ec728928940da3bbd28767d8727727518574d124c24330e64eb5189a38d26b';
const EXPECTED_V127_FUNCTION_SECURITY_ENTRIES = 257;
const EXPECTED_V127_FUNCTION_SECURITY_SHA256 = 'f077ee5d6f3bfb460f7fa2dbf6c503d03723a242404e6b8031a3b7f5b56b1d6b';
const EXPECTED_TRIGGER_MANIFEST_ENTRIES = 109;
const EXPECTED_TRIGGER_MANIFEST_SHA256 = '97259c3711dd67a7b8cab797fe5d667518f9778cf5a1276f17969c060c5e9505';
const READINESS_TRIGGER_ENTRIES = 112;
const READINESS_TRIGGER_SHA256 = '16f2dfb6b2e98e3921d0ad5d452c737d6883723744966535be6b235a0574e28a';
// 0059 adds the restamp trigger, so lengths 59 through 61 carry one more than every older one.
const RESTAMP_TRIGGER_ENTRIES = 113;
const RESTAMP_TRIGGER_SHA256 = 'ff7ccb999ee509dc1134475e26ab791e29b8827ae6b563cd008992914a427f44';
// 0062 adds the store-set keep-members trigger. Lengths 62 through 65 stay here.
const LATEST_TRIGGER_ENTRIES = 114;
const LATEST_TRIGGER_SHA256 = '82025d3049c834f4b66faffca9e9bcc132e221ab7c1ec93b4ba90798fbb0a81a';
// 0066 adds the policy restamp trigger. A disabled import-batch pair is still legitimate
// at this length, so the allowance below has to name this fingerprint too.
const POLICY_RESTAMP_TRIGGER_ENTRIES = 115;
const POLICY_RESTAMP_TRIGGER_SHA256 = 'e0ada9745e2ec896720284fdc415176aa2e3162dcdd335538dbbe787d642302b';
const CURRENT_IMPORT_BATCH_TRIGGER_SHA256 = '92be2db46447f1ed44d1ceefd2820d5a8132e3544be46b03d30f9d019f498cfd';
const CURRENT_DISABLED_IMPORT_BATCH_TRIGGER_SHA256 = '5adc531fbc48161b54528d999affab3085f5343584a4b11f4c30db2fb7c651c9';
const SOP_TRIGGER_ENTRIES = 124;
const SOP_TRIGGER_SHA256 = '8b647176cc37c9832288f38a462c3553824309dec122bfb894b3354177059c9b';
const SOP_ENTRY_STOP_BATCH_TRIGGER_SHA256 = '642f592ef0b94c32e8ff916820d89487551e42c485621913d374841dc0387ee5';
const UNIFIED_SOP_TRIGGER_SHA256 = '8e0f0c238a34be2e80ed40ddbac6a116b6ae7938fe69d6d19f232ba7155ba79e';
const UNIFIED_SOP_DISABLED_IMPORT_BATCH_TRIGGER_SHA256 = 'c008c0d0a59a7c875eccf877cabc0f926abd2854047aee6757d09f31419012f7';
const SOP_LIFECYCLE_DISABLED_IMPORT_BATCH_TRIGGER_SHA256 = '1e61dd1d475ea434958e8fee4017e2db389b5d7218bab1f8db7367ceb6318f6f';
const SOP_DISABLED_IMPORT_BATCH_TRIGGER_SHA256 = 'd60a11a6928e9c1d8fc063503bbeec9ae4c0a2323c4799792a3abed581eeca34';
const IMPORT_BATCH_TRIGGER_PREFIXES = Object.freeze([
  'public.import_batches|backend_review_sync_wait_on_batch_failed|backend_review.sync_wait_on_batch_failed()|17|',
  'public.import_batches|import_batches_restore_snapshots|public.trg_restore_snapshots_on_import_failed()|17|',
]);
const READINESS_FORMAT_FUNCTIONS = Object.freeze([
  'content_intake.candidate_format_guard()',
  'content_intake.input_format_matches(text,text,text,text,text)',
  'content_intake.input_object_format_guard()',
  'content_intake.parse_format_guard()',
  'content_intake.source_format_guard()',
]);
const READINESS_PREDICATE_ROLES = Object.freeze(['intake_business', 'intake_worker', 'intake_runtime_fn_owner']);

// PostgreSQL 15 flattens the wording view's AND conditions when pg_dump output is replayed.
const OWNER_VIEW_MANIFEST_HASHES = new Set([
  '4798513de8ebb5a970109abe68aa209c81cca22836043da636337a787f56bc0a',
  'fc3e1f4e47c8252dfd50106b26d97cbfebbd7ef592b9cf0151601f294525d94e',
]);

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// PG15 flattens these AND nodes when pg_restore reparses their CHECK definitions.
// Match whole entries so altered bounds, validation flags and other constraints still fail.
function canonicalObjectManifest(manifest: string): string {
  const equivalents = new Map<string, string>();
  for (const [relation, column, nullExpression] of [
    ['parse_jobs', 'contributor_ids', '(NULL::text)::content_intake.identifier'],
    ['principal_facts', 'department_ids', 'NULL::text'],
  ] as const) {
    const prefix = `constraint|content_intake.${relation}.${relation}_${column}_check|type=c|deferrable=f|deferred=f|validated=t|definition=CHECK (`;
    const bounds = `(cardinality(${column}) >= 1) AND (cardinality(${column}) <= 100)`;
    const noNulls = `(array_position(${column}, ${nullExpression}) IS NULL)`;
    equivalents.set(`${prefix}(${bounds} AND ${noNulls}))`, `${prefix}((${bounds}) AND ${noNulls}))`);
  }
  const altPrefix = 'constraint|content_intake.sop_graph_media_bindings.sop_graph_media_bindings_alt_check|type=c|deferrable=f|deferred=f|validated=t|definition=CHECK (';
  const altBounds = '(char_length(alt) >= 1) AND (char_length(alt) <= 1024)';
  const altContent = String.raw`(alt ~ '\S'::text)`;
  equivalents.set(`${altPrefix}(${altBounds} AND ${altContent}))`, `${altPrefix}((${altBounds}) AND ${altContent}))`);
  return manifest.split('\n').map((entry) => equivalents.get(entry) ?? entry).join('\n');
}

function explainImportBatchEnablement(manifest: string): Readonly<{ sha256: string; disabledTriggers: readonly string[] }> {
  const disabledTriggers: string[] = [];
  const rewritten = manifest.split('\n').map((entry) => {
    for (const prefix of IMPORT_BATCH_TRIGGER_PREFIXES) {
      const marker = `${prefix}D|definition=`;
      if (!entry.startsWith(marker)) continue;
      disabledTriggers.push(prefix.split('|')[1] ?? prefix);
      return `${prefix}O|definition=${entry.slice(marker.length)}`;
    }
    return entry;
  }).sort().join('\n');
  return Object.freeze({ sha256: sha256(rewritten), disabledTriggers: Object.freeze(disabledTriggers) });
}

async function verifyQuery<Row extends QueryResultRow>(
  client: DatabaseQueryClient,
  sql: string,
  values?: unknown[],
) {
  try {
    return values ? await client.query<Row>(sql, values) : await client.query<Row>(sql);
  } catch (error) {
    const diagnostic = databaseDiagnostic(error);
    throw new DatabaseMigrationError(
      'MIGRATION_VERIFY_FAILED',
      'Database migration verification query failed',
      {
        cause: error,
        ...(diagnostic.code === undefined ? {} : { databaseCode: diagnostic.code }),
        ...(diagnostic.detail === undefined ? {} : { databaseDetail: diagnostic.detail }),
      },
    );
  }
}

async function verifyCatalogueState(
  client: DatabaseQueryClient,
  catalogue: ExecutableMigrationCatalogue,
  baselineAcl: Readonly<{ entries: number; sha256: string }>,
  baselineInventory: Readonly<{ tables: number; functions: number; objectEntries: number; objectSha256: string; functionEntries: number; functionSha256: string; triggerEntries?: number; triggerSha256?: string }> = {
    tables: 97,
    functions: 255,
    objectEntries: EXPECTED_OBJECT_MANIFEST_ENTRIES,
    objectSha256: EXPECTED_OBJECT_MANIFEST_SHA256,
    functionEntries: EXPECTED_FUNCTION_SECURITY_ENTRIES,
    functionSha256: EXPECTED_FUNCTION_SECURITY_SHA256,
  },
  schemaCommentFragments: readonly string[] = REQUIRED_SCHEMA_COMMENT_FRAGMENTS,
): Promise<DatabaseVerificationReport> {
  const migrationStatus = await inspectMigrationCatalogue(client, catalogue);
  if (migrationStatus.state !== 'COMPLETE') {
    throw new DatabaseMigrationError(
      'MIGRATION_VERIFY_FAILED',
      `Database migration ledger is ${migrationStatus.state.toLowerCase()}, not complete`,
    );
  }

  const faqAiInstalled = (await verifyQuery<{ installed: boolean }>(client, `
    SELECT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = 'intake_faq_ai') AS installed
  `)).rows[0]?.installed;
  if (faqAiInstalled === undefined || (faqAiInstalled && migrationStatus.applied.length !== FAQ_AI_FROZEN_BASELINE)) {
    throw new DatabaseMigrationError('MIGRATION_VERIFY_FAILED', 'FAQ AI catalogue requires the approved product migration prefix');
  }
  const expectedAcl = faqAiInstalled ? FAQ_AI_FROZEN_ACL : baselineAcl;
  const expectedInventory = faqAiInstalled ? FAQ_AI_FROZEN_INVENTORY : baselineInventory;
  const managedSchemas = `'public','backend_identity','backend_review','content_intake','intake_organization','intake_runtime'${faqAiInstalled ? ",'intake_faq_ai'" : ''}`;
  const aclSchemas = `${managedSchemas},'customer_agent_meta'`;

  const inventoryResult = await verifyQuery<InventoryRow>(client, `
      SELECT
        (SELECT count(*)::int FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace WHERE namespace.nspname IN (${managedSchemas}) AND relation.relkind IN ('r','p')) AS tables,
        (SELECT count(*)::int FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace WHERE namespace.nspname IN (${managedSchemas}) AND relation.relkind='v') AS views,
        (SELECT count(*)::int FROM pg_catalog.pg_proc procedure JOIN pg_catalog.pg_namespace namespace ON namespace.oid=procedure.pronamespace WHERE namespace.nspname IN (${managedSchemas})) AS functions,
        (SELECT extversion FROM pg_catalog.pg_extension WHERE extname='pgcrypto') AS pgcrypto,
        (SELECT extversion FROM pg_catalog.pg_extension WHERE extname='pg_trgm') AS pg_trgm
    `);
  // Fixed capability roles are immutable. Environment LOGIN membership is a
  // separate input: only one direct, non-admin capability grant is permitted,
  // without INHERIT or high-power role attributes. Owners never admit members.
  const roleResult = await verifyQuery<RoleRow>(client, `
    WITH required_roles(name, runtime, permits_environment_member) AS (VALUES
      ('cs_ai_definer',false,false), ('app_runtime',false,false),
      ('app_content_admin',false,false), ('app_import_worker',false,false),
      ('app_work_order_worker',false,false), ('app_owner_acceptance_registrar',false,false),
      ('app_backend_auth',false,false), ('app_backend_review',false,false),
      ('app_backend_worker',false,false), ('app_owner_read',false,false),
      ('intake_runtime_fn_owner',true,false), ('intake_directory_fn_owner',true,false),
      ('intake_usage',true,true), ('intake_business',true,true),
      ('intake_worker',true,true), ('intake_org_writer',true,true),
      ('intake_directory_key_operator',true,true)
    ),
    production_login(member_name, granted_name, must_inherit) AS (VALUES
      ('stack_runtime','app_runtime',true),
      ('stack_content_admin','app_content_admin',true),
      ('stack_backend_auth','app_backend_auth',false),
      ('stack_backend_review','app_backend_review',false),
      ('stack_backend_worker','app_backend_worker',false),
      ('owner_read','app_owner_read',true)
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE NOT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb
        AND NOT role.rolcreaterole AND NOT role.rolreplication AND NOT role.rolbypassrls
        AND (NOT required.runtime OR NOT role.rolinherit))::int AS safe,
      (SELECT count(*)::int
       FROM pg_catalog.pg_auth_members membership
       JOIN pg_catalog.pg_roles member_role ON member_role.oid=membership.member
       JOIN pg_catalog.pg_roles granted_role ON granted_role.oid=membership.roleid
       LEFT JOIN required_roles member_required ON member_required.name=member_role.rolname
       LEFT JOIN required_roles granted_required ON granted_required.name=granted_role.rolname
       WHERE (member_required.name IS NOT NULL OR granted_required.name IS NOT NULL OR granted_role.rolname='owner_read')
         AND NOT (member_required.name IS NULL AND COALESCE(granted_required.permits_environment_member,false)
           AND member_role.rolcanlogin AND NOT member_role.rolinherit AND NOT member_role.rolsuper
           AND NOT member_role.rolcreatedb AND NOT member_role.rolcreaterole
           AND NOT member_role.rolreplication AND NOT member_role.rolbypassrls
           AND NOT membership.admin_option
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members extra
             WHERE extra.member=membership.member AND extra.roleid<>membership.roleid))
         AND NOT EXISTS (
           SELECT 1 FROM production_login expected
           WHERE expected.member_name=member_role.rolname
             AND expected.granted_name=granted_role.rolname
             AND member_required.name IS NULL
             AND member_role.rolcanlogin
             AND member_role.rolinherit=expected.must_inherit
             AND NOT member_role.rolsuper
             AND NOT member_role.rolcreatedb
             AND NOT member_role.rolcreaterole
             AND NOT member_role.rolreplication
             AND NOT member_role.rolbypassrls
             AND NOT membership.admin_option
             AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members extra
               WHERE extra.member=membership.member AND extra.roleid<>membership.roleid))) AS memberships
    FROM required_roles required
    JOIN pg_catalog.pg_roles role ON role.rolname=required.name
  `);
  const aclResult = await verifyQuery<ManifestRow>(client, `
    WITH acl_entries(entry) AS (
      SELECT format(
        'schema|%s|%s|%s|%s',
        namespace.nspname,
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_namespace namespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
      ) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
      WHERE namespace.nspname IN (${aclSchemas})
        AND acl.grantee <> namespace.nspowner

      UNION ALL

      SELECT format(
        'relation|%s.%s|%s|%s|%s|%s',
        namespace.nspname,
        relation.relname,
        relation.relkind,
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(
        relation.relacl,
        acldefault(
          CASE WHEN relation.relkind='S' THEN 'S'::"char" ELSE 'r'::"char" END,
          relation.relowner
        )
      )) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
      WHERE namespace.nspname IN (${aclSchemas})
        AND relation.relkind IN ('r','p','v','m','S','f')
        AND acl.grantee <> relation.relowner

      UNION ALL

      SELECT format(
        'column|%s.%s.%s|%s|%s|%s',
        namespace.nspname,
        relation.relname,
        attribute.attname,
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_attribute attribute
      JOIN pg_catalog.pg_class relation ON relation.oid=attribute.attrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace
      CROSS JOIN LATERAL aclexplode(attribute.attacl) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
      WHERE namespace.nspname IN (${aclSchemas})
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped
        AND acl.grantee <> relation.relowner

      UNION ALL

      SELECT format(
        'function|%s.%s(%s)|%s|%s|%s',
        namespace.nspname,
        procedure.proname,
        pg_get_function_identity_arguments(procedure.oid),
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_proc procedure
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=procedure.pronamespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(procedure.proacl, acldefault('f', procedure.proowner))
      ) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
      WHERE namespace.nspname IN (${aclSchemas})
        AND acl.grantee <> procedure.proowner

      UNION ALL

      SELECT format(
        '%s|%s.%s|%s|%s|%s',
        CASE WHEN type_object.typtype='d' THEN 'domain' ELSE 'type' END,
        namespace.nspname,
        type_object.typname,
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_type type_object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=type_object.typnamespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(type_object.typacl, acldefault('T', type_object.typowner))
      ) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
      WHERE namespace.nspname IN (${aclSchemas})
        AND (type_object.typtype='d' OR namespace.nspname='intake_faq_ai') AND acl.grantee <> type_object.typowner

      UNION ALL

      SELECT format(
        'default|owner=%s|schema=%s|type=%s|grantee=%s|%s|%s',
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END,
        COALESCE(namespace.nspname, '<global>'),
        default_acl.defaclobjtype,
        COALESCE(grantee.rolname, 'PUBLIC'),
        acl.privilege_type,
        acl.is_grantable
      )
      FROM pg_catalog.pg_default_acl default_acl
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=default_acl.defaclrole
      LEFT JOIN pg_catalog.pg_namespace namespace ON namespace.oid=default_acl.defaclnamespace
      CROSS JOIN LATERAL aclexplode(default_acl.defaclacl) acl
      LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid=acl.grantee
    )
    SELECT
      COALESCE(string_agg(entry, E'\\n' ORDER BY entry), '') AS manifest,
      count(*)::int AS entries
    FROM acl_entries
  `);
  const objectResult = await verifyQuery<ManifestRow & { area: string }>(client, `
    WITH user_namespaces AS (
      SELECT namespace.oid, namespace.nspname, namespace.nspowner
      FROM pg_catalog.pg_namespace namespace
      WHERE namespace.nspname NOT IN ('pg_catalog','information_schema')
        AND namespace.nspname !~ '^pg_(toast|temp)(_|$)'
    ), object_entries(entry) AS (
      SELECT format(
        'schema|%s|owner=%s',
        namespace.nspname,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM user_namespaces namespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=namespace.nspowner

      UNION ALL

      SELECT format(
        'relation|%s.%s|kind=%s|persistence=%s|rls=%s|force_rls=%s|replica_identity=%s|owner=%s|definition=%s',
        namespace.nspname,
        relation.relname,
        relation.relkind,
        relation.relpersistence,
        relation.relrowsecurity,
        relation.relforcerowsecurity,
        relation.relreplident,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END,
        CASE
          WHEN relation.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(relation.oid, false)
          WHEN relation.relkind IN ('i','I') THEN pg_catalog.pg_get_indexdef(relation.oid)
          ELSE ''
        END
      )
      FROM pg_catalog.pg_class relation
      JOIN user_namespaces namespace ON namespace.oid=relation.relnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=relation.relowner

      UNION ALL

      SELECT format(
        'column|%s.%s.%s|number=%s|type=%s|not_null=%s|identity=%s|generated=%s|collation=%s|default=%s',
        namespace.nspname,
        relation.relname,
        attribute.attname,
        attribute.attnum,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod),
        attribute.attnotnull,
        attribute.attidentity,
        attribute.attgenerated,
        COALESCE(collation_object.collname, '<default>'),
        COALESCE(pg_catalog.pg_get_expr(attribute_default.adbin, attribute_default.adrelid), '<none>')
      )
      FROM pg_catalog.pg_attribute attribute
      JOIN pg_catalog.pg_class relation ON relation.oid=attribute.attrelid
      JOIN user_namespaces namespace ON namespace.oid=relation.relnamespace
      LEFT JOIN pg_catalog.pg_attrdef attribute_default
        ON attribute_default.adrelid=attribute.attrelid AND attribute_default.adnum=attribute.attnum
      LEFT JOIN pg_catalog.pg_collation collation_object ON collation_object.oid=attribute.attcollation
      WHERE attribute.attnum > 0 AND NOT attribute.attisdropped

      UNION ALL

      SELECT format(
        'constraint|%s.%s.%s|type=%s|deferrable=%s|deferred=%s|validated=%s|definition=%s',
        namespace.nspname,
        relation.relname,
        constraint_object.conname,
        constraint_object.contype,
        constraint_object.condeferrable,
        constraint_object.condeferred,
        constraint_object.convalidated,
        pg_catalog.pg_get_constraintdef(constraint_object.oid, false)
      )
      FROM pg_catalog.pg_constraint constraint_object
      JOIN pg_catalog.pg_class relation ON relation.oid=constraint_object.conrelid
      JOIN user_namespaces namespace ON namespace.oid=relation.relnamespace

      UNION ALL

      -- DOMAIN constraints have conrelid=0; table constraints cannot cover them.
      SELECT format(
        'domain_constraint|%s.%s.%s|type=%s|validated=%s|definition=%s',
        namespace.nspname,
        type_object.typname,
        constraint_object.conname,
        constraint_object.contype,
        constraint_object.convalidated,
        pg_catalog.pg_get_constraintdef(constraint_object.oid, false)
      )
      FROM pg_catalog.pg_constraint constraint_object
      JOIN pg_catalog.pg_type type_object ON type_object.oid=constraint_object.contypid
      JOIN user_namespaces namespace ON namespace.oid=type_object.typnamespace

      UNION ALL

      SELECT format(
        'domain|%s.%s|base=%s|not_null=%s|collation=%s|default=%s',
        namespace.nspname,
        type_object.typname,
        pg_catalog.format_type(type_object.typbasetype, type_object.typtypmod),
        type_object.typnotnull,
        COALESCE(collation_namespace.nspname || '.' || collation_object.collname, '<none>'),
        COALESCE(pg_catalog.pg_get_expr(type_object.typdefaultbin, 0), '<none>')
      )
      FROM pg_catalog.pg_type type_object
      JOIN user_namespaces namespace ON namespace.oid=type_object.typnamespace
      LEFT JOIN pg_catalog.pg_collation collation_object ON collation_object.oid=type_object.typcollation
      LEFT JOIN pg_catalog.pg_namespace collation_namespace ON collation_namespace.oid=collation_object.collnamespace
      WHERE type_object.typtype='d'

      UNION ALL

      SELECT format(
        'sequence|%s.%s|start=%s|increment=%s|min=%s|max=%s|cache=%s|cycle=%s',
        namespace.nspname,
        relation.relname,
        sequence_object.seqstart,
        sequence_object.seqincrement,
        sequence_object.seqmin,
        sequence_object.seqmax,
        sequence_object.seqcache,
        sequence_object.seqcycle
      )
      FROM pg_catalog.pg_sequence sequence_object
      JOIN pg_catalog.pg_class relation ON relation.oid=sequence_object.seqrelid
      JOIN user_namespaces namespace ON namespace.oid=relation.relnamespace

      UNION ALL

      SELECT format(
        'policy|%s.%s.%s|permissive=%s|command=%s|roles=%s|using=%s|check=%s',
        namespace.nspname,
        relation.relname,
        row_policy.polname,
        row_policy.polpermissive,
        row_policy.polcmd,
        COALESCE(policy_roles.roles, ''),
        COALESCE(pg_catalog.pg_get_expr(row_policy.polqual, row_policy.polrelid), ''),
        COALESCE(pg_catalog.pg_get_expr(row_policy.polwithcheck, row_policy.polrelid), '')
      )
      FROM pg_catalog.pg_policy row_policy
      JOIN pg_catalog.pg_class relation ON relation.oid=row_policy.polrelid
      JOIN user_namespaces namespace ON namespace.oid=relation.relnamespace
      CROSS JOIN LATERAL (
        SELECT string_agg(COALESCE(role.rolname, 'PUBLIC'), ',' ORDER BY COALESCE(role.rolname, 'PUBLIC')) AS roles
        FROM unnest(row_policy.polroles::oid[]) role_id(oid)
        LEFT JOIN pg_catalog.pg_roles role ON role.oid=role_id.oid
      ) policy_roles

      UNION ALL

      SELECT format(
        'function|%s.%s(%s)|kind=%s|owner=%s',
        namespace.nspname,
        procedure.proname,
        pg_get_function_identity_arguments(procedure.oid),
        procedure.prokind,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_proc procedure
      JOIN user_namespaces namespace ON namespace.oid=procedure.pronamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=procedure.proowner

      UNION ALL

      SELECT format(
        'type|%s.%s|kind=%s|category=%s|owner=%s',
        namespace.nspname,
        type_object.typname,
        type_object.typtype,
        type_object.typcategory,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_type type_object
      JOIN user_namespaces namespace ON namespace.oid=type_object.typnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=type_object.typowner

      UNION ALL

      SELECT format(
        'operator|%s.%s(%s,%s)|owner=%s',
        namespace.nspname,
        operator_object.oprname,
        pg_catalog.format_type(operator_object.oprleft, NULL),
        pg_catalog.format_type(operator_object.oprright, NULL),
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_operator operator_object
      JOIN user_namespaces namespace ON namespace.oid=operator_object.oprnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=operator_object.oprowner

      UNION ALL

      SELECT format(
        'collation|%s.%s|provider=%s|deterministic=%s|owner=%s',
        namespace.nspname,
        collation_object.collname,
        collation_object.collprovider,
        collation_object.collisdeterministic,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_collation collation_object
      JOIN user_namespaces namespace ON namespace.oid=collation_object.collnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=collation_object.collowner

      UNION ALL

      SELECT format(
        'conversion|%s.%s|owner=%s',
        namespace.nspname,
        conversion_object.conname,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_conversion conversion_object
      JOIN user_namespaces namespace ON namespace.oid=conversion_object.connamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=conversion_object.conowner

      UNION ALL

      SELECT format(
        'statistics|%s.%s|kind=%s|owner=%s',
        namespace.nspname,
        statistic_object.stxname,
        array_to_string(statistic_object.stxkind, ','),
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_statistic_ext statistic_object
      JOIN user_namespaces namespace ON namespace.oid=statistic_object.stxnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=statistic_object.stxowner

      UNION ALL

      SELECT format(
        'extension|%s|version=%s|schema=%s|relocatable=%s|owner=%s',
        extension.extname,
        extension.extversion,
        namespace.nspname,
        extension.extrelocatable,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_extension extension
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=extension.extnamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=extension.extowner
      WHERE extension.extname <> 'plpgsql'

      UNION ALL

      SELECT format(
        'event_trigger|%s|event=%s|enabled=%s|function=%s|owner=%s',
        event_trigger.evtname,
        event_trigger.evtevent,
        event_trigger.evtenabled,
        event_trigger.evtfoid::regprocedure::text,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_event_trigger event_trigger
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=event_trigger.evtowner

      UNION ALL

      SELECT format(
        'publication|%s|all=%s|insert=%s|update=%s|delete=%s|truncate=%s|via_root=%s|owner=%s',
        publication.pubname,
        publication.puballtables,
        publication.pubinsert,
        publication.pubupdate,
        publication.pubdelete,
        publication.pubtruncate,
        publication.pubviaroot,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_publication publication
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=publication.pubowner

      UNION ALL

      SELECT format(
        'fdw|%s|owner=%s',
        wrapper.fdwname,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_foreign_data_wrapper wrapper
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=wrapper.fdwowner

      UNION ALL

      SELECT format(
        'server|%s|fdw=%s|owner=%s',
        server.srvname,
        wrapper.fdwname,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_foreign_server server
      JOIN pg_catalog.pg_foreign_data_wrapper wrapper ON wrapper.oid=server.srvfdw
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=server.srvowner

      UNION ALL

      SELECT format(
        'cast|%s->%s|context=%s|method=%s',
        pg_catalog.format_type(cast_object.castsource, NULL),
        pg_catalog.format_type(cast_object.casttarget, NULL),
        cast_object.castcontext,
        cast_object.castmethod
      )
      FROM pg_catalog.pg_cast cast_object
      WHERE cast_object.oid >= 16384

      UNION ALL

      SELECT format(
        'language|%s|trusted=%s|owner=%s',
        language_object.lanname,
        language_object.lanpltrusted,
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END
      )
      FROM pg_catalog.pg_language language_object
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=language_object.lanowner
      WHERE language_object.lanname NOT IN ('internal','c','sql','plpgsql')
    ), object_areas AS (
      SELECT entry, CASE
        WHEN split_part(entry,'|',2) ~ '^dbeaver_sandbox([.]|$)' AND current_database()='customer_agent_intake_test'
          THEN 'test-samples'
        WHEN split_part(entry,'|',1) IN ('relation','column','type')
          AND split_part(entry,'|',2) ~ '^analytics[.]_?owner_(current_release|published_wording|material_batches)([.]|$)'
          THEN 'owner-views'
        ELSE 'product'
      END AS area FROM object_entries
    )
    SELECT area,
      string_agg(entry, E'\\n' ORDER BY entry) AS manifest,
      count(*)::int AS entries
    FROM object_areas GROUP BY area
  `);
  const functionSecurityResult = await verifyQuery<ManifestRow>(client, `
    WITH function_entries(entry) AS (
      SELECT format(
        '%s.%s(%s)|owner=%s|returns=%s|language=%s|kind=%s|security_definer=%s|leakproof=%s|strict=%s|volatility=%s|parallel=%s|config=%s|defaults=%s|binary=%s|source=%s',
        namespace.nspname,
        procedure.proname,
        pg_get_function_identity_arguments(procedure.oid),
        CASE WHEN owner_role.rolname=current_user THEN '<migration_owner>' ELSE owner_role.rolname END,
        pg_catalog.format_type(procedure.prorettype, NULL),
        language_object.lanname,
        procedure.prokind,
        procedure.prosecdef,
        procedure.proleakproof,
        procedure.proisstrict,
        procedure.provolatile,
        procedure.proparallel,
        COALESCE(array_to_string(procedure.proconfig, ','), '<null>'),
        COALESCE(pg_catalog.pg_get_expr(procedure.proargdefaults, 0), '<none>'),
        COALESCE(procedure.probin, '<null>'),
        procedure.prosrc
      )
      FROM pg_catalog.pg_proc procedure
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=procedure.pronamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=procedure.proowner
      JOIN pg_catalog.pg_language language_object ON language_object.oid=procedure.prolang
      WHERE namespace.nspname IN (${managedSchemas})
    )
    SELECT
      COALESCE(string_agg(entry, E'\\n' ORDER BY entry), '') AS manifest,
      count(*)::int AS entries
    FROM function_entries
  `);
  const triggerResult = await verifyQuery<ManifestRow>(client, `
    WITH trigger_entries(entry) AS (
      SELECT format(
        '%s.%s|%s|%s.%s(%s)|%s|%s|definition=%s',
        table_namespace.nspname,
        relation.relname,
        trigger.tgname,
        function_namespace.nspname,
        procedure.proname,
        pg_get_function_identity_arguments(procedure.oid),
        trigger.tgtype,
        trigger.tgenabled,
        pg_catalog.pg_get_triggerdef(trigger.oid, false)
      )
      FROM pg_catalog.pg_trigger trigger
      JOIN pg_catalog.pg_class relation ON relation.oid=trigger.tgrelid
      JOIN pg_catalog.pg_namespace table_namespace ON table_namespace.oid=relation.relnamespace
      JOIN pg_catalog.pg_proc procedure ON procedure.oid=trigger.tgfoid
      JOIN pg_catalog.pg_namespace function_namespace ON function_namespace.oid=procedure.pronamespace
      WHERE table_namespace.nspname IN (${managedSchemas}) AND NOT trigger.tgisinternal

      UNION ALL

      -- FAQ foreign keys own triggers on both sides. PostgreSQL generates
      -- OID-based trigger names; use the named constraint and relation instead.
      SELECT format(
        'internal|%I.%I|constraint=%I.%I.%I|function=%I.%I|type=%s|enabled=%s|deferrable=%s|deferred=%s',
        table_namespace.nspname, relation.relname,
        constraint_namespace.nspname, constraint_relation.relname, constraint_object.conname,
        function_namespace.nspname, procedure.proname,
        trigger.tgtype, trigger.tgenabled, trigger.tgdeferrable, trigger.tginitdeferred
      )
      FROM pg_catalog.pg_trigger trigger
      JOIN pg_catalog.pg_class relation ON relation.oid=trigger.tgrelid
      JOIN pg_catalog.pg_namespace table_namespace ON table_namespace.oid=relation.relnamespace
      JOIN pg_catalog.pg_proc procedure ON procedure.oid=trigger.tgfoid
      JOIN pg_catalog.pg_namespace function_namespace ON function_namespace.oid=procedure.pronamespace
      JOIN pg_catalog.pg_constraint constraint_object ON constraint_object.oid=trigger.tgconstraint
      JOIN pg_catalog.pg_class constraint_relation ON constraint_relation.oid=constraint_object.conrelid
      JOIN pg_catalog.pg_namespace constraint_namespace ON constraint_namespace.oid=constraint_relation.relnamespace
      WHERE constraint_namespace.nspname='intake_faq_ai' AND trigger.tgisinternal
    )
    SELECT
      COALESCE(string_agg(entry, E'\\n' ORDER BY entry), '') AS manifest,
      count(*)::int AS entries
    FROM trigger_entries
  `);
  const commentResult = await verifyQuery<CommentRow>(client, `
      SELECT obj_description('public'::regnamespace, 'pg_namespace') AS schema_comment
    `);
  const shapeResult = await verifyQuery<ShapeRow>(client, `
    SELECT
      (SELECT coalesce(string_agg(name, ',' ORDER BY name), '')
         FROM unnest($1::text[]) required(name)
        WHERE to_regclass('public.' || name) IS NULL) AS missing_tables,
      (SELECT coalesce(string_agg(name, ',' ORDER BY name), '')
         FROM unnest($2::text[]) required(name)
        WHERE to_regclass('public.' || name) IS NULL) AS missing_views,
      (SELECT coalesce(string_agg(name, ',' ORDER BY name), '')
         FROM unnest($3::text[]) required(name)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc procedure
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid=procedure.pronamespace
          WHERE namespace.nspname='public' AND procedure.proname=required.name
        )) AS missing_functions,
      (SELECT coalesce(string_agg(signature, ',' ORDER BY signature), '')
         FROM unnest($4::text[]) required(signature)
        WHERE to_regprocedure('public.' || signature) IS NULL) AS missing_function_signatures,
      (SELECT coalesce(string_agg(name, ',' ORDER BY name), '')
         FROM unnest($2::text[]) required(name)
         JOIN pg_catalog.pg_class relation ON relation.oid=to_regclass('public.' || required.name)
         JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=relation.relowner
        WHERE owner_role.rolname <> 'cs_ai_definer') AS unsafe_view_owners,
      pg_get_function_result(
        'public.search_recommendable_scripts(text,text,text)'::regprocedure
      ) AS search_projection
  `, [
    [...REQUIRED_TABLES],
    [...REQUIRED_VIEWS],
    [...REQUIRED_FUNCTIONS],
    [...REQUIRED_FUNCTION_SIGNATURES],
  ]);
  const seedResult = await verifyQuery<SeedRow>(client, `
    SELECT
      array_agg(flag_key ORDER BY flag_key) AS policy_keys,
      count(*) FILTER (WHERE flag_value)::int AS enabled_count
    FROM public.policy_flags
  `);

  const inventory = inventoryResult.rows[0];
  const roles = roleResult.rows[0];
  const acl = aclResult.rows[0];
  const objects = objectResult.rows.find(row => row.area === 'product');
  const ownerViews = objectResult.rows.find(row => row.area === 'owner-views');
  const testSamples = objectResult.rows.find(row => row.area === 'test-samples');
  const functionSecurity = functionSecurityResult.rows[0];
  const trigger = triggerResult.rows[0];
  const schemaComment = commentResult.rows[0]?.schema_comment ?? '';
  const shape = shapeResult.rows[0];
  const seed = seedResult.rows[0];
  const failures: string[] = [];
  if (ownerViews) {
    const hash = sha256(ownerViews.manifest);
    if (ownerViews.entries !== 31 || !OWNER_VIEW_MANIFEST_HASHES.has(hash)) {
      failures.push(`exact owner view manifest [${ownerViews.entries}:${hash}]`);
    }
    const access = await verifyQuery<{ safe: boolean }>(client, `
      SELECT count(*)=3 AND has_schema_privilege('app_owner_read','analytics','USAGE')
        AND NOT has_schema_privilege('app_owner_read','analytics','CREATE') AND bool_and(
        c.relkind='v' AND coalesce(c.reloptions = ARRAY['security_barrier=true'],false)
        AND EXISTS (
          SELECT FROM pg_catalog.aclexplode(c.relacl) acl
          WHERE acl.grantee='app_owner_read'::regrole AND acl.privilege_type='SELECT' AND NOT acl.is_grantable
        )
        AND NOT EXISTS (
          SELECT FROM pg_catalog.aclexplode(c.relacl) acl
          WHERE acl.grantee<>c.relowner
            AND (acl.grantee<>'app_owner_read'::regrole OR acl.privilege_type<>'SELECT' OR acl.is_grantable)
        )
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attacl IS NOT NULL)
      ) AS safe
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='analytics' AND c.relname IN
        ('owner_current_release','owner_published_wording','owner_material_batches')
    `);
    if (!access.rows[0]?.safe) failures.push('owner view access boundary');
  }
  if (testSamples) {
    const hash = sha256(testSamples.manifest);
    if (testSamples.entries !== 10 || hash !== '474e44781ee65ab2a6391471e7e1ec0ed29a126ef7f279a00699e641d783cb36') {
      failures.push(`exact test samples manifest [${testSamples.entries}:${hash}]`);
    }
    const access = await verifyQuery<{ safe: boolean }>(client, `
      SELECT EXISTS (
        SELECT FROM pg_catalog.pg_namespace n
        JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid
        JOIN pg_catalog.pg_roles r ON r.oid=n.nspowner AND r.oid=c.relowner
        WHERE n.nspname='dbeaver_sandbox' AND c.relname='samples' AND r.rolname='shinemage_test'
          AND n.nspacl IS NULL AND c.relacl IS NULL
          AND r.rolcanlogin AND NOT r.rolinherit AND NOT r.rolsuper AND NOT r.rolcreatedb
          AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE r.oid IN (m.member,m.roleid))
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attacl IS NOT NULL)
      ) AS safe
    `);
    if (!access.rows[0]?.safe) failures.push('test samples access boundary');
  }
  let triggerFingerprint: DatabaseVerificationReport['triggerFingerprint'];
  if (!inventory || inventory.tables !== expectedInventory.tables || inventory.views !== 7 || inventory.functions !== expectedInventory.functions || !inventory.pgcrypto || !inventory.pg_trgm) {
    failures.push(`object or extension inventory [${inventory?.tables ?? 'missing'}/${inventory?.views ?? 'missing'}/${inventory?.functions ?? 'missing'}]`);
  }
  if (!roles || roles.total !== 17 || roles.safe !== 17 || roles.memberships !== 0) {
    failures.push('capability role safety');
  }
  if (!acl || acl.entries !== expectedAcl.entries || sha256(acl.manifest) !== expectedAcl.sha256) {
    failures.push(`exact schema/relation/column/function/default ACL manifest [${acl?.entries ?? 'missing'}:${acl ? sha256(acl.manifest) : 'missing'}]`);
  }
  if (
    !objects
    || objects.entries !== expectedInventory.objectEntries
    || sha256(canonicalObjectManifest(objects.manifest)) !== expectedInventory.objectSha256
  ) {
    failures.push(`exact database object/owner manifest [${objects?.entries ?? 'missing'}:${objects ? sha256(canonicalObjectManifest(objects.manifest)) : 'missing'}]`);
  }
  if (
    !functionSecurity
    || functionSecurity.entries !== expectedInventory.functionEntries
    || sha256(functionSecurity.manifest) !== expectedInventory.functionSha256
  ) {
    failures.push(`exact function definition/owner/security manifest [${functionSecurity?.entries ?? 'missing'}:${functionSecurity ? sha256(functionSecurity.manifest) : 'missing'}]`);
  }
  const expectedTriggerEntries = expectedInventory.triggerEntries ?? EXPECTED_TRIGGER_MANIFEST_ENTRIES;
  const expectedTriggerSha = expectedInventory.triggerSha256 ?? EXPECTED_TRIGGER_MANIFEST_SHA256;
  const acceptsNamedDisabledImportBatchTriggers = faqAiInstalled || (
    expectedTriggerEntries === EXPECTED_TRIGGER_MANIFEST_ENTRIES
    && expectedTriggerSha === EXPECTED_TRIGGER_MANIFEST_SHA256
  ) || (
    expectedTriggerEntries === READINESS_TRIGGER_ENTRIES
    && expectedTriggerSha === READINESS_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === RESTAMP_TRIGGER_ENTRIES
    && expectedTriggerSha === RESTAMP_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === LATEST_TRIGGER_ENTRIES
    && expectedTriggerSha === LATEST_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === POLICY_RESTAMP_TRIGGER_ENTRIES
    && expectedTriggerSha === POLICY_RESTAMP_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === 116
    && expectedTriggerSha === CURRENT_IMPORT_BATCH_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === SOP_TRIGGER_ENTRIES
    && expectedTriggerSha === SOP_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === 133
    && expectedTriggerSha === UNIFIED_SOP_TRIGGER_SHA256
  ) || (
    expectedTriggerEntries === 135
    && expectedTriggerSha === 'abc3b71ca97f353b34afab7d0bf5404a7fe573ed5ca3efc07a0e65197a27c1bc'
  ) || (
    expectedTriggerEntries === 138
    && expectedTriggerSha === 'e0e06bc5a97f5f8a4d0370aec3f402e2c00a3fcc4ef0f0bc9225b5c81de5701a'
  ) || (
    expectedTriggerEntries === 144
    && expectedTriggerSha === '49ae03b3cfebcfbe49c15b4459040faf8c2e6d0e567fc679f8a33f9b63401d72'
  ) || (
    expectedTriggerEntries === 150
    && expectedTriggerSha === '5f9474bf8d214fcf1d54b5bd9f5783af1b0a0b07acf403c53d290f1365b44435'
  ) || (
    expectedTriggerEntries === 151
    && (expectedTriggerSha === '62f61ac4d0a99f8f1deda75dc4ac0649ee78e44d02bb01ceb63e251e3d7b1784'
      || expectedTriggerSha === SOP_ENTRY_STOP_BATCH_TRIGGER_SHA256)
  );
  const triggerSha = trigger ? sha256(trigger.manifest) : '';
  if (trigger && trigger.entries === expectedTriggerEntries && triggerSha === expectedTriggerSha) {
    if (acceptsNamedDisabledImportBatchTriggers) {
      triggerFingerprint = Object.freeze({
        entries: trigger.entries,
        sha256: triggerSha,
        frozenSha256: expectedTriggerSha,
        difference: 'none',
        disabledTriggers: Object.freeze([]),
      });
    }
  } else {
    const explained = trigger && acceptsNamedDisabledImportBatchTriggers
      ? explainImportBatchEnablement(trigger.manifest)
      : null;
    if (
      trigger
      && explained
      && trigger.entries === expectedTriggerEntries
      && explained.disabledTriggers.length > 0
      && (explained.sha256 === expectedTriggerSha
        || (catalogue.migrations.length >= 80
          && catalogue.migrations.length <= 82
          && triggerSha === CURRENT_DISABLED_IMPORT_BATCH_TRIGGER_SHA256)
        || (catalogue.migrations.length === 83
          && triggerSha === SOP_DISABLED_IMPORT_BATCH_TRIGGER_SHA256)
        || (catalogue.migrations.length === 84
          && triggerSha === UNIFIED_SOP_DISABLED_IMPORT_BATCH_TRIGGER_SHA256)
        || (catalogue.migrations.length === 85
          && triggerSha === SOP_LIFECYCLE_DISABLED_IMPORT_BATCH_TRIGGER_SHA256)
        || (catalogue.migrations.length === 86
          && triggerSha === '09f71b81494edf994d9128961d547940ec1597342b43f3b459edda57d830068a')
        || (catalogue.migrations.length === 87
          && triggerSha === 'bfa28111ba9ea45f46e7bb4c309933d19ed40f5fff905ae44873732e2cc8b541')
        || (catalogue.migrations.length >= 88 && catalogue.migrations.length <= 89
          && triggerSha === '3447da31313acba701e8f439050eec5117a4b7a9e3c23865408ef32acc07e237'))
    ) {
      triggerFingerprint = Object.freeze({
        entries: trigger.entries,
        sha256: triggerSha,
        frozenSha256: expectedTriggerSha,
        difference: 'import_batches_tgenabled',
        disabledTriggers: explained.disabledTriggers,
      });
    } else {
      failures.push(`exact trigger table/function/event/enabled/definition manifest [${trigger?.entries ?? 'missing'}:${trigger ? triggerSha : 'missing'}]`);
    }
  }
  if (schemaCommentFragments.some((fragment) => !schemaComment.includes(fragment))) {
    failures.push('schema evidence-boundary comment');
  }
  if (
    !shape
    || shape.missing_tables
    || shape.missing_views
    || shape.missing_functions
    || shape.missing_function_signatures
    || shape.unsafe_view_owners
    || !shape.search_projection.includes('questions jsonb')
    || !shape.search_projection.includes('search_document tsvector')
    || !shape.search_projection.includes('search_fallback_text text')
  ) {
    failures.push('required object/signature or view-owner shape');
  }
  if (
    !seed
    || seed.enabled_count !== 0
    || JSON.stringify(seed.policy_keys) !== JSON.stringify(REQUIRED_POLICY_KEYS)
  ) {
    failures.push('Phase1 policy seed inventory');
  }
  if (failures.length > 0) {
    throw new DatabaseMigrationError(
      'MIGRATION_VERIFY_FAILED',
      `Database migration verification failed: ${failures.join(', ')}`,
    );
  }
  if (!inventory || !roles || !acl || !objects || !functionSecurity || !trigger || !inventory.pgcrypto || !inventory.pg_trgm) {
    throw new DatabaseMigrationError(
      'MIGRATION_VERIFY_FAILED',
      'Database migration verification produced an incomplete result',
    );
  }

  return Object.freeze({
    status: 'PASS',
    migrationCount: migrationStatus.applied.length,
    inventory: Object.freeze({
      tables: inventory.tables,
      views: inventory.views,
      functions: inventory.functions,
      pgcrypto: inventory.pgcrypto,
      pgTrgm: inventory.pg_trgm,
    }),
    capabilityRoles: Object.freeze({ total: roles.total, safe: roles.safe, memberships: roles.memberships }),
    acl: Object.freeze({
      runtimeReleaseItemsRead: false,
      runtimeBackingViewRead: false,
      runtimeControlledSearchExecute: true,
      publicLedgerSchemaUsage: false,
      publicLedgerRead: false,
    }),
    phase1PolicyHardOff: true,
    compatibility: migrationStatus.compatibility,
    ...(triggerFingerprint === undefined ? {} : { triggerFingerprint }),
  });
}

// The ACL successor changes no objects, function bodies or triggers. Reuse the
// full verifier with its exact frozen predecessor ledger and ACL, so a matching
// ledger alone cannot authorize granting capabilities to a drifted installation.
export function legacyCheckPredecessorCatalogue(): ExecutableMigrationCatalogue {
  const predecessor = generatedMigrationCatalogue.compatibility.priorReviewedUpgrades.find(
    prior => prior.contractSetId === 'cs-ai-c11-openapi-1.22.0-schema-1.24-adbc7b1ce251',
  );
  if (!predecessor || predecessor.migrationCount !== 34) {
    throw new DatabaseMigrationError('MIGRATION_CATALOGUE_INVALID', 'Frozen CSV predecessor is required for the legacy CHECK ACL upgrade');
  }
  return { ...generatedMigrationCatalogue, ...predecessor,
    compatibility: { ...generatedMigrationCatalogue.compatibility,
      priorReviewedUpgrades: generatedMigrationCatalogue.compatibility.priorReviewedUpgrades.filter(prior => prior.migrationCount < 34) },
    migrations: generatedMigrationCatalogue.migrations.slice(0, 34),
  };
}

export function verifyLegacyCheckPredecessor(client: DatabaseQueryClient): Promise<DatabaseVerificationReport> {
  return verifyCatalogueState(client, legacyCheckPredecessorCatalogue(), {
    entries: 542, sha256: '95c8860d441fdb7429364476c09938e1935f8aa5383a9743a84b89399ff8f6b5',
  });
}

const V127_INVENTORY = Object.freeze({ tables: EXPECTED_SUCCESSOR_TABLES, functions: 257,
  objectEntries: EXPECTED_V127_OBJECT_MANIFEST_ENTRIES, objectSha256: EXPECTED_V127_OBJECT_MANIFEST_SHA256,
  functionEntries: EXPECTED_V127_FUNCTION_SECURITY_ENTRIES, functionSha256: EXPECTED_V127_FUNCTION_SECURITY_SHA256 });
const READINESS_INVENTORY = Object.freeze({ tables: 104, functions: 270,
  objectEntries: 3319, objectSha256: '527586edd3e6ce1bc42018fef37429f64f9e5e9c1281eef4a6624f141d5b8e65',
  functionEntries: 270, functionSha256: '78cd2e22d8eee25b1f75da542b79f2a6e9da0c4ff77bdf4deaa51354c6dd562e',
  triggerEntries: READINESS_TRIGGER_ENTRIES, triggerSha256: READINESS_TRIGGER_SHA256 });

/** Physical checks and receipt verification share the 0040 transaction. These
 * fingerprints come from the exact approved upgrade on isolated PG15, not the
 * cumulative schema, which is not an executable bootstrap. */
export function verifyRepairSuccessor(client: DatabaseQueryClient, catalogue: ExecutableMigrationCatalogue): Promise<DatabaseVerificationReport> {
  const repairCatalogue = catalogue.migrations.length > 40
    ? { ...catalogue, migrations: catalogue.migrations.slice(0, 40),
      compatibility: { ...catalogue.compatibility, readinessSuccessor: null } }
    : catalogue;
  if (repairCatalogue.migrations.length !== 40
    || repairCatalogue.compatibility.repairSuccessor?.sourceSchemaSha256 !== 'c676b8a580e51f6a0cc2ce0b25919fb9aec2b5e470076461131ea233972e6c69') {
    throw new DatabaseMigrationError('MIGRATION_CATALOGUE_INVALID', 'Exact approved repair successor required');
  }
  return verifyCatalogueState(client, repairCatalogue, {
    entries: 573, sha256: '73ef57b18fc9ae2a5b5f99f50b7dd35bf5dd70829c6d97d2355ec65a86debd6e',
  }, { tables: 104, functions: 270,
    objectEntries: 3319, objectSha256: '527586edd3e6ce1bc42018fef37429f64f9e5e9c1281eef4a6624f141d5b8e65',
    functionEntries: 270, functionSha256: '78cd2e22d8eee25b1f75da542b79f2a6e9da0c4ff77bdf4deaa51354c6dd562e',
    triggerEntries: READINESS_TRIGGER_ENTRIES, triggerSha256: READINESS_TRIGGER_SHA256,
  });
}

export function verifyRepairPredecessor(client: DatabaseQueryClient, catalogue: ExecutableMigrationCatalogue): Promise<DatabaseVerificationReport> {
  const predecessor = { ...catalogue, migrations: catalogue.migrations.slice(0, 39),
    compatibility: { ...catalogue.compatibility, repairSuccessor: null } };
  if (predecessor.migrations.length !== 39) throw new DatabaseMigrationError('MIGRATION_CATALOGUE_INVALID', 'Repair predecessor requires 39 migrations');
  return verifyCatalogueState(client, predecessor, {
    entries: EXPECTED_ACL_MANIFEST_ENTRIES, sha256: EXPECTED_ACL_MANIFEST_SHA256,
  }, V127_INVENTORY);
}

/**
 * 0041 is a deliberately narrow ACL/marker delta over the fully verified 0040
 * state. The runner verifies that full predecessor before applying the SQL;
 * this post-check proves the delta did not widen application authority or
 * leave any of the five invoker predicates executable by PUBLIC.
 */
const OCCUPIED_DOMAIN_MIGRATION_ID = '0042_intake_occupied_domain_publish';
const DEFAULT_TENANT_MIGRATION_ID = '0043_intake_publish_default_tenant';
const ROLE_DEFAULT_MIGRATION_ID = '0044_intake_role_defaults';
const FROZEN_OCCUPIED_SHA256 = 'c692968890cef90c1f72651901a326a8e816347992c7795d58f56cbcc31d6f37';
const OCCUPIED_FUNCTION_SHA256 = '57466bc6aee6b73f01f8ba3afdddedf47be12da01b0c5cc1da33be87578c4663';
const DEFAULT_TENANT_FUNCTION_SHA256 = 'b92de7433f8efba4373d3936032ff285796b45e92756e1b03fe65eac96fc946c';
const ROLE_DEFAULT_FUNCTION_SHA256 = '65548958ec226c44b349c65657bade31590730cb7051341d89922bca85792ea3';
const ROLE_DEFAULT_OBJECT_SHA256 = '32011d2d8211bd9a2a85516c877cbd6965dd444f39bcfd5c3f3b30760db99fbd';
const FEISHU_ADMIT_OBJECT_SHA256 = '5651482547b91105ddbd2d458c27a2ecc3de1a4f45f9fa712d638a78624447b2';
const FEISHU_ADMIT_FUNCTION_SHA256 = '11ab6026e5cbb12efd50d1a60c0374d16bd4bb35fe12235fe5c159a9d33e59f1';
const FEISHU_ADMIT_ACL_SHA256 = '8b0b1f969ffa87f15a0c0d9598a71e3c2df3fd8ecec27b15a11d55b0d27c6088';
const ROSTER_PROJECTION_OBJECT_SHA256 = '1ae078512ece64522a84cc2c79bdb0595de404239835221502dcfbc3d859fd69';
const ROSTER_PROJECTION_FUNCTION_SHA256 = '9581791ce9ae915100ffffe10cd104d4521ee1880dee099eb7813894e770139c';
const ROSTER_PROJECTION_ACL_SHA256 = 'c754efe402f9b860a6962ca800ab4317525d99ff80a1de7ebdf3f31cf19435d2';
const QUERY_SIGNER_OBJECT_SHA256 = 'a77e7e553551d0dbc8858dec34bc0dc15efac61a9f080b95e4a029e8d64d610e';
const QUERY_SIGNER_FUNCTION_SHA256 = 'e6650197736d220fdad210d5d00652dcbccf65fcc69fc6ec38ac7d633c182fa3';
const QUERY_SIGNER_ACL_SHA256 = '87f2fcf485dd05546eb9914d7a717b5a28f07da17cf35e25b9cdd73b1af611d8';
const READINESS_SUFFIX = [
  { length: 42, index: 41, id: OCCUPIED_DOMAIN_MIGRATION_ID, sha256: FROZEN_OCCUPIED_SHA256 },
  { length: 43, index: 42, id: DEFAULT_TENANT_MIGRATION_ID },
  { length: 44, index: 43, id: ROLE_DEFAULT_MIGRATION_ID },
  { length: 45, index: 44, id: '0045_feishu_agent_admit' },
  { length: 46, index: 45, id: '0046_project_feishu_roster' },
  { length: 47, index: 46, id: '0047_roster_query_signer' },
  { length: 48, index: 47, id: '0048_roster_store_set' },
  { length: 49, index: 48, id: '0049_roster_lifecycle' },
  { length: 50, index: 49, id: '0050_authorization_sources' },
  { length: 51, index: 50, id: '0051_publish_source_set' },
  { length: 52, index: 51, id: '0052_import_source_set' },
  { length: 53, index: 52, id: '0053_search_source_set' },
  { length: 54, index: 53, id: '0054_legacy_batch_owner_only' },
  { length: 55, index: 54, id: '0055_grant_steward_required' },
  { length: 56, index: 55, id: '0056_cancel_import_owner_only' },
  { length: 57, index: 56, id: '0057_role_ceiling' },
  { length: 58, index: 57, id: '0058_grant_steward_no_restore' },
  { length: 59, index: 58, id: '0059_query_grant_restamp' },
  { length: 60, index: 59, id: '0060_grant_issuer_authority' },
  { length: 61, index: 60, id: '0061_sop_entry_code_identity' },
  { length: 62, index: 61, id: '0062_store_set_authority_retention' },
  { length: 63, index: 62, id: '0063_store_set_keep_members_boundary' },
  { length: 64, index: 63, id: '0064_roster_query_requires_reader' },
  { length: 65, index: 64, id: '0065_legacy_orphan_fk_not_valid' },
  { length: 66, index: 65, id: '0066_policy_version_restamp' },
  { length: 67, index: 66, id: '0067_inaccuracy_outcome' },
  { length: 68, index: 67, id: '0068_seat_lifecycle' },
  { length: 69, index: 68, id: '0069_feishu_login_link' },
  { length: 70, index: 69, id: '0070_analytics_question_v1' },
  { length: 71, index: 70, id: '0071_analytics_runtime_execute' },
  { length: 72, index: 71, id: '0072_seat_post_grants' },
  { length: 73, index: 72, id: '0073_feishu_query_grant' },
  { length: 74, index: 73, id: '0074_authorization_deadline_engineer' },
  { length: 75, index: 74, id: '0075_authorization_deadline_source_null' },
  { length: 76, index: 75, id: '0076_authorization_decision' },
  { length: 77, index: 76, id: '0077_manual_identity_grants' },
  { length: 78, index: 77, id: '0078_seat_manual_grants' },
  { length: 79, index: 78, id: '0079_directory_identity_activity' },
  { length: 80, index: 79, id: '0080_bind_import_batch_tenant' },
  { length: 81, index: 80, id: '0081_require_import_batch_principal' },
  { length: 82, index: 81, id: '0082_access_evaluator' },
  { length: 83, index: 82, id: '0083_sop_pipeline_projection' },
  { length: 84, index: 83, id: '0084_sop_unified_storage' },
  { length: 85, index: 84, id: '0085_sop_unified_lifecycle', sha256: 'ff92a37c4a960cb2deb1e6b5060a896c2df6ebd6c29166a0ab8c05ea35327b88' },
  { length: 86, index: 85, id: '0086_sop_unified_query', sha256: '1c2b58176f55aee09ca3d507a76094908db7ae71f00c41b93e1cba5205f152cc' },
  { length: 87, index: 86, id: '0087_sop_unified_continuation', sha256: '112136a8bd99270cc2494720338fc9955cca4143a3ff8deb6320c91748d50665' },
  { length: 88, index: 87, id: '0088_sop_resource_lifecycle', sha256: '1ad88eab6fb5eeb22552471838f10f14b701430d8f8c913c50df71baee53488e' },
  { length: 89, index: 88, id: '0089_seat_display_projection' },
  { length: 90, index: 89, id: '0090_owner_reviewed_sop_query_facts' },
  { length: 91, index: 90, id: '0091_sop_entry_stop_batch', sha256: '3ecb09121caed12f3b23d2ab8ee055b876638e1f4194d128296e25f250eec187' },
  { length: 92, index: 91, id: '0092_production_admin_query_policy', sha256: '82f419cfa6f3c4ba81da44d15c7546ed7aaf030e0ba543a48d0dcdb949b80ab3' },
] as const;
const READINESS_INVENTORY_BY_LENGTH: Partial<Record<number, {
  tables?: number;
  functions?: number;
  objectEntries?: number;
  objectSha256?: string;
  functionEntries?: number;
  functionSha256?: string;
  triggerEntries?: number;
  triggerSha256?: string;
}>> = {
  42: { functionSha256: OCCUPIED_FUNCTION_SHA256 },
  43: { functionSha256: DEFAULT_TENANT_FUNCTION_SHA256 },
  44: { objectEntries: 3318, objectSha256: ROLE_DEFAULT_OBJECT_SHA256, functionSha256: ROLE_DEFAULT_FUNCTION_SHA256 },
  45: { functions: 271, objectEntries: 3319, objectSha256: FEISHU_ADMIT_OBJECT_SHA256, functionEntries: 271, functionSha256: FEISHU_ADMIT_FUNCTION_SHA256 },
  46: { functions: 272, objectEntries: 3320, objectSha256: ROSTER_PROJECTION_OBJECT_SHA256, functionEntries: 272, functionSha256: ROSTER_PROJECTION_FUNCTION_SHA256 },
  47: { functions: 273, objectEntries: 3321, objectSha256: QUERY_SIGNER_OBJECT_SHA256, functionEntries: 273, functionSha256: QUERY_SIGNER_FUNCTION_SHA256 },
  48: { tables: 107, functions: 273, objectEntries: 3364, objectSha256: 'b6a14c317e821cd7d323a0523602c2e3acd66c10268613eefaadb0800d9558bf', functionEntries: 273, functionSha256: '38c0cddbc0dc081266bcb9dfa51d115f32c06478497d8a2a95a12784bc88dad3' },
  49: { tables: 108, functions: 276, objectEntries: 3378, objectSha256: 'c90722894d60eb2ecafe756b4127ecbd5153cc0630cfb4af99b4feb52683f6eb', functionEntries: 276, functionSha256: '97cd623f1005c0e70d315eb42449fb238ed69cde85666fa2fe23a900963aa4d6' },
  50: { tables: 108, functions: 277, objectEntries: 3379, objectSha256: 'dbdc7ee8aff2ddd132569a733025f51dbe0fee3067e2eb824e8da386e43cd81a', functionEntries: 277, functionSha256: '0de1a50d5d1ffc621f222ff0eb63c437a8087260e649c7f2c193264df4a82291' },
  51: { tables: 108, functions: 277, objectEntries: 3379, objectSha256: 'befac3ed07875074d7e9422df3488940da9bfacc6caa4b35a6efebae235558f5', functionEntries: 277, functionSha256: '68d973edff9f17b88be896e0a1e0513acf2e3b486629dc7e167531ad60d257c6' },
  52: { tables: 108, functions: 277, objectEntries: 3379, objectSha256: '29f296ccc99ecdd706af218a9de865e54bad1952870cad455d91d0b2d7e9ad85', functionEntries: 277, functionSha256: '192b36277ae85b55b3d19324253aa3367e565b8fcea0069283d3f5768fba9752' },
  53: { tables: 108, functions: 278, objectEntries: 3380, objectSha256: 'ba3fe81a507f5721e47f5891763c149cfb70259205cf6675b44d1e21975a9c69', functionEntries: 278, functionSha256: '61eb92ef2dfc405f8066f0e521e7df6dd023599e4bb96fabacf762f0ef19261b' },
  // 0054 replaces four function bodies in place and adds a column-level SELECT grant.
  54: { tables: 108, functions: 278, objectEntries: 3380, objectSha256: 'ba3fe81a507f5721e47f5891763c149cfb70259205cf6675b44d1e21975a9c69', functionEntries: 278, functionSha256: '319665ff714e5f52cafacf2348685c6ad400dbc32f9b12440e8418b682e530fe' },
  // 0055 replaces the two decision functions in place, so only their digest moves.
  55: { tables: 108, functions: 278, objectEntries: 3380, objectSha256: 'ba3fe81a507f5721e47f5891763c149cfb70259205cf6675b44d1e21975a9c69', functionEntries: 278, functionSha256: '8aa046bcb3454577967e09bc335ee1967c211ec9b30baedf7313036b0ca88612' },
  // 0056 replaces one function body in place.
  56: { tables: 108, functions: 278, objectEntries: 3380, objectSha256: 'ba3fe81a507f5721e47f5891763c149cfb70259205cf6675b44d1e21975a9c69', functionEntries: 278, functionSha256: '8ba5e6ed481ffcd41c47aa2d7754c0b9070f709641f87fd696cadf71ad82c1e3' },
  // 0057 adds the ceiling table and four predicate functions, and the revoke takes the
  // implicit PUBLIC execute off them. Measured after this migration.
  57: { tables: 109, functions: 282, objectEntries: 3397, objectSha256: 'f8e9ab2d5c0d812e47b8c0389ef116364a24b3ea93c3c0975aaa826a23e0e18b', functionEntries: 282, functionSha256: 'ec51c4a71ecd49c0cc7b6601d9237c191c713a43af6d11597d1c62cd8cc70828' },
  // 0058 replaces the version guard in place, so only its digest moves.
  58: { tables: 109, functions: 282, objectEntries: 3397, objectSha256: 'f8e9ab2d5c0d812e47b8c0389ef116364a24b3ea93c3c0975aaa826a23e0e18b', functionEntries: 282, functionSha256: '68d598888268ac314a8981d243137fba475245ade22423d6574267481a96e6da' },
  // 0059 adds the restamp trigger and its function, and replaces the version guard in place.
  // The guard now lets the two approval stamps move on query grants.
  59: { tables: 109, functions: 283, objectEntries: 3398, objectSha256: '0f4c0bdd891509bea734c66bd9efbc5f691788f39c3926a9196de8b11d717a30', functionEntries: 283, functionSha256: '1808f6f0512cc051840bd74fc8db1c604af167e6590cc6e840026d072524dceb', triggerEntries: RESTAMP_TRIGGER_ENTRIES, triggerSha256: RESTAMP_TRIGGER_SHA256 },
  // 0060 replaces the parent guard in place; no table, function or trigger is added.
  60: { tables: 109, functions: 283, objectEntries: 3398, objectSha256: '0f4c0bdd891509bea734c66bd9efbc5f691788f39c3926a9196de8b11d717a30', functionEntries: 283, functionSha256: 'c95865a4e59f5810534e543b27a5c87287fac33d8b043e990ba643ddfd7347f8', triggerEntries: RESTAMP_TRIGGER_ENTRIES, triggerSha256: RESTAMP_TRIGGER_SHA256 },
  // 0061 replaces the SOP asset-staging body in place; no table, function or
  // trigger is added, so only the function digest moves.
  61: { tables: 109, functions: 283, objectEntries: 3398, objectSha256: '0f4c0bdd891509bea734c66bd9efbc5f691788f39c3926a9196de8b11d717a30', functionEntries: 283, functionSha256: '1c28c57e878bbcc19fc5a019e7a02f4144964be3e17f797255ddb173ef79c925', triggerEntries: RESTAMP_TRIGGER_ENTRIES, triggerSha256: RESTAMP_TRIGGER_SHA256 },
  // 0062 adds the store-set trigger function and its trigger, and replaces the restamp body in
  // place. Measured after this migration.
  62: { tables: 109, functions: 284, objectEntries: 3399, objectSha256: '5f8eaec128443c0c6a05ca86a24da1992eeb646b38539bb4f0f7ae69252e5568', functionEntries: 284, functionSha256: '031f52d2c4e9485fddbc1db457dcbc0774daeb69b59c08161684d3fe35896a3f', triggerEntries: LATEST_TRIGGER_ENTRIES, triggerSha256: LATEST_TRIGGER_SHA256 },
  // 0063 settles the keep-members function's owner and revokes PUBLIC, which is what the
  // runtime boundary probe reads. Measured after this migration.
  63: { tables: 109, functions: 284, objectEntries: 3399, objectSha256: '0ccb2fd387364003ce13e4f0dce78bb0834df2ef7af5ef6bbb2dc9ba49eeef79', functionEntries: 284, functionSha256: '9f7eebca06d5da054e7b764c64e459f667ed44fbd7cda4e71723533337482b42', triggerEntries: LATEST_TRIGGER_ENTRIES, triggerSha256: LATEST_TRIGGER_SHA256 },
  // 0064 replaces the roster issuance body in place, so only the function digest moves.
  64: { tables: 109, functions: 284, objectEntries: 3399, objectSha256: '0ccb2fd387364003ce13e4f0dce78bb0834df2ef7af5ef6bbb2dc9ba49eeef79', functionEntries: 284, functionSha256: '026b4488f7e7bcc4bbd043c4915bb864c6ae4e6e49e9312e9bd5c399a99d7cc3', triggerEntries: LATEST_TRIGGER_ENTRIES, triggerSha256: LATEST_TRIGGER_SHA256 },
  // 0065 rewrites fifteen legacy foreign keys as NOT VALID. No table, function or trigger
  // changes, so only the object manifest moves; the pinned value below is measured, not
  // derived. Placeholder until the probe run reports it.
  65: { tables: 109, functions: 284, objectEntries: 3399, objectSha256: '054b28a7858de4b7957202a9704235aad53a0dcbf606e9c5b39998a67e069eed', functionEntries: 284, functionSha256: '026b4488f7e7bcc4bbd043c4915bb864c6ae4e6e49e9312e9bd5c399a99d7cc3', triggerEntries: LATEST_TRIGGER_ENTRIES, triggerSha256: LATEST_TRIGGER_SHA256 },
  66: { tables: 109, functions: 285, objectEntries: 3400, objectSha256: 'cbc8ed8645962d65582e1c7143ea6de17832f91f0d319e95a7f4a1d4b75df53b', functionEntries: 285, functionSha256: 'edfdfe3b5050db5a610b0962e223dda91d1df9f80925a71135921202f3492ccf', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  // 0067 adds one ops_loop read. The function inventory stays on the 0066 digest;
  // the new object is the measured row below.
  67: { tables: 109, functions: 285, objectEntries: 3401, objectSha256: 'ee2028c801ca6bcbcfb109c100c48137b4864ae6d954f749e7f246a52b9035ef', functionEntries: 285, functionSha256: 'edfdfe3b5050db5a610b0962e223dda91d1df9f80925a71135921202f3492ccf', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  // 0068 adds the seat lifecycle. Counts are filled from the PostgreSQL 15 probe.
  68: { tables: 110, functions: 291, objectEntries: 3423, objectSha256: '7b6a6223f1841a4b4f94dcce4b28cb325fa6070402772192482af2abf237a3ad', functionEntries: 291, functionSha256: '2604c17ed3aba4092b7a17ed21b6f543c039af1dc8a0a2b38bc7408ce3250835', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  // 0069 adds the Feishu login link. The first probe fills any digest that moved.
  69: { tables: 111, functions: 294, objectEntries: 3436, objectSha256: 'e7847606ad50cf3d26136c3524080dc963fae27051b6c76a0c336665350cfe0f', functionEntries: 294, functionSha256: '653f32268837c49fd224ea913ab92567612ba865f0b8d7b613be35dcf7c50dd5', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  // Measured after 0070.
  70: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: '279577857d0264a48d56f96b66607859050ab8dd9be3638525fa8a0e62fa3e9f', functionEntries: 294, functionSha256: '653f32268837c49fd224ea913ab92567612ba865f0b8d7b613be35dcf7c50dd5', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  // 0071 only grants. The object inventory stays on the 0070 digest until a probe says otherwise.
  71: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: '279577857d0264a48d56f96b66607859050ab8dd9be3638525fa8a0e62fa3e9f', functionEntries: 294, functionSha256: '653f32268837c49fd224ea913ab92567612ba865f0b8d7b613be35dcf7c50dd5', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  72: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: '279577857d0264a48d56f96b66607859050ab8dd9be3638525fa8a0e62fa3e9f', functionEntries: 294, functionSha256: 'a88a90fbeb255f3a6e3f7a2b0e596db2d69c8306a41c69ad9575062454f6b471', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  73: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: 'a82f5b2ac6493a56df1385e2c3d6063d15981014d8f5d87d3e9a0f8559a35de7', functionEntries: 294, functionSha256: 'ce9c14523b18d305b21ce65567285c996793568739e8f92211d7737e0d78e221', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  74: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: 'a82f5b2ac6493a56df1385e2c3d6063d15981014d8f5d87d3e9a0f8559a35de7', functionEntries: 294, functionSha256: '5654bee2dfd86ec91cc14f82ffd625296e738fcb10b7f1aab156eac42b0df4d4', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  75: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: 'a82f5b2ac6493a56df1385e2c3d6063d15981014d8f5d87d3e9a0f8559a35de7', functionEntries: 294, functionSha256: '17f929934ff5e223ee2d66e23ff90a7ecb79f6cf62b7c91757d51d67c0ca6228', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  76: { tables: 111, functions: 294, objectEntries: 3438, objectSha256: 'a82f5b2ac6493a56df1385e2c3d6063d15981014d8f5d87d3e9a0f8559a35de7', functionEntries: 294, functionSha256: '44d80cfdfabc3fee42b6a4b1848245fd3491fa3053cef711450fd467fd80fceb', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  77: { tables: 111, functions: 299, objectEntries: 3443, objectSha256: 'de15fb78bd355d1926f2544fd6625b22c3b4c4d32f826ed507aeac0f56d8d328', functionEntries: 299, functionSha256: 'a7f7a1efec5d6a93042be4dd2d505d16ee818c8244bd2571a982f9d2400fa579', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  78: { tables: 111, functions: 299, objectEntries: 3443, objectSha256: 'de15fb78bd355d1926f2544fd6625b22c3b4c4d32f826ed507aeac0f56d8d328', functionEntries: 299, functionSha256: '961313240944ec1ce51e7fb2036297371262e0696750b4e6a76ebdcee084c846', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  79: { tables: 111, functions: 300, objectEntries: 3444, objectSha256: '43b61731970b249e58fcb03a1e64cd05cc030df93e5d38b918a158dbf3175c6d', functionEntries: 300, functionSha256: '1040ddfdfd2d0c093c28532fff035c0f1ce20467d0328bcf95bc1e0353de5b2d', triggerEntries: POLICY_RESTAMP_TRIGGER_ENTRIES, triggerSha256: POLICY_RESTAMP_TRIGGER_SHA256 },
  80: { tables: 111, functions: 301, objectEntries: 3445, objectSha256: '34b9f8ce333fa221c9e8d15635212e0203ca8069523e2adc58b028e69a005762', functionEntries: 301, functionSha256: 'f387f4ea6a63ffe5095162779b0e89a48504710de09978b9d560894859e15d05', triggerEntries: 116, triggerSha256: CURRENT_IMPORT_BATCH_TRIGGER_SHA256 },
  81: { tables: 111, functions: 301, objectEntries: 3445, objectSha256: '34b9f8ce333fa221c9e8d15635212e0203ca8069523e2adc58b028e69a005762', functionEntries: 301, functionSha256: 'a012a586409577d87c543a1fe3011c43e899e155d587efa9007cd7e7d425c723', triggerEntries: 116, triggerSha256: CURRENT_IMPORT_BATCH_TRIGGER_SHA256 },
  82: { tables: 111, functions: 302, objectEntries: 3446, objectSha256: '4f81eb71a39c591d55474114203747c7322dcc988c8310797eb5d2d888d9d261', functionEntries: 302, functionSha256: '03f03d32c109accd93b63cbdbe82befd935df10e9632399524dcc338ea8a0d33', triggerEntries: 116, triggerSha256: CURRENT_IMPORT_BATCH_TRIGGER_SHA256 },
  83: { tables: 119, functions: 305, objectEntries: 3612, objectSha256: '9fefcdc96471091c98ea00aee520a2aa25ab7f26ad749212623cef57dc974b13', functionEntries: 305, functionSha256: '71db2fe2bf55f5a6faffd60c8bfa5a3c653dbcb83052ff335a5751814d9347c3', triggerEntries: SOP_TRIGGER_ENTRIES, triggerSha256: SOP_TRIGGER_SHA256 },
  84: { tables: 128, functions: 310, objectEntries: 3909, objectSha256: '9193d9d1ea5d38c5da8729bc8c5b82d00713393c20f5aa7b79b83ffd823b384a', functionEntries: 310, functionSha256: '48c77a14a7592c97b84e987221672d010716d5ea909b873a91ed4283402b5a50', triggerEntries: 133, triggerSha256: UNIFIED_SOP_TRIGGER_SHA256 },
  85: { tables: 128, functions: 328, objectEntries: 3946, objectSha256: '85e0e91e657a1767c1418edf929e750c4edb67a5d2a850a46669708426694400', functionEntries: 328, functionSha256: 'adbe454cc6a149351403fef03af05a3d49fafef9071d467d82415b2be00bdb7e', triggerEntries: 135, triggerSha256: 'abc3b71ca97f353b34afab7d0bf5404a7fe573ed5ca3efc07a0e65197a27c1bc' },
  86: { tables: 131, functions: 336, objectEntries: 4025, objectSha256: '512dfc117ce740a39222fef20d82d5720c994891552fbea9770111d6c6036274', functionEntries: 336, functionSha256: '6c0e591f853bcdb666d72e0194cdec98cc5904297d24b8150b3d5d8936817b8a', triggerEntries: 138, triggerSha256: 'e0e06bc5a97f5f8a4d0370aec3f402e2c00a3fcc4ef0f0bc9225b5c81de5701a' },
  87: { tables: 131, functions: 360, objectEntries: 4063, objectSha256: '2e267e34d4a22e719688d40a7e0f64d1e97a3800a4de55ba9ae88dc72d2e2478', functionEntries: 360, functionSha256: '3ed6b5b05f8410955298a6aaaddb6e23e56799c7d784b946b5361ed54cb2a02f', triggerEntries: 144, triggerSha256: '49ae03b3cfebcfbe49c15b4459040faf8c2e6d0e567fc679f8a33f9b63401d72' },
  89: { tables: 136, functions: 381, objectEntries: 4254, objectSha256: '4e8911be0a35b4a68c440a833a144d7e3ac7d06448fef6d5ef732f5eef918c47', functionEntries: 381, functionSha256: 'ae60884a8700636e26c608aca5ef36326ea67ec271d86f6dca3c1f55e56839b8', triggerEntries: 150, triggerSha256: '5f9474bf8d214fcf1d54b5bd9f5783af1b0a0b07acf403c53d290f1365b44435' },
  90: { tables: 137, functions: 382, objectEntries: 4277, objectSha256: '3fed11d7372192516aedaf6309ffae0e9fefd4ae838667fb0f53b900d6c9b011', functionEntries: 382, functionSha256: '9d2652192dd74fe6dd3212529b413208c19c4d453c76b9dcb6a5f59fe9b52a54', triggerEntries: 151, triggerSha256: '62f61ac4d0a99f8f1deda75dc4ac0649ee78e44d02bb01ceb63e251e3d7b1784' },
  91: { tables: 137, functions: 382, objectEntries: 4277, objectSha256: '3fed11d7372192516aedaf6309ffae0e9fefd4ae838667fb0f53b900d6c9b011', functionEntries: 382, functionSha256: '06dc787e6c33c527ddfac125dd7da6a21df7a5b9603b2ca2c9c16ebad9c870fe', triggerEntries: 151, triggerSha256: SOP_ENTRY_STOP_BATCH_TRIGGER_SHA256 },
  92: { tables: 137, functions: 383, objectEntries: 4278, objectSha256: 'b65c6e3a4b358f78d24a6a7a1053cbb94a19abcf1b19f12578c50a7b0ade696f', functionEntries: 383, functionSha256: '4b3f6a5360be74d162876956b5dae8639f27b834ff0ee5edc9c6840f083be6aa', triggerEntries: 151, triggerSha256: SOP_ENTRY_STOP_BATCH_TRIGGER_SHA256 },
  88: { tables: 136, functions: 381, objectEntries: 4254, objectSha256: '4e8911be0a35b4a68c440a833a144d7e3ac7d06448fef6d5ef732f5eef918c47', functionEntries: 381, functionSha256: '6af5c95321f4b3f01617f86d5b254f36868429eac721168b41e42fa84fa85617', triggerEntries: 150, triggerSha256: '5f9474bf8d214fcf1d54b5bd9f5783af1b0a0b07acf403c53d290f1365b44435' },
};
const READINESS_ACL_BY_LENGTH: Partial<Record<number, { entries: number; sha256: string }>> = {
  45: { entries: 572, sha256: FEISHU_ADMIT_ACL_SHA256 },
  46: { entries: 573, sha256: ROSTER_PROJECTION_ACL_SHA256 },
  47: { entries: 574, sha256: QUERY_SIGNER_ACL_SHA256 },
  48: { entries: 577, sha256: '1b5a521c21b28ecafd4bc80aa948eba059a2cefee02f47a2a6279f1c541178a2' },
  49: { entries: 580, sha256: 'b504cc0440d50a6d9648296ae29c18bf00caf1e7a700ce667c8540fc5c5741fd' },
  50: { entries: 584, sha256: 'd8f6db8cf446132e074a1f4eba46756974ee86ad982bc1fc46c700a29290d7fc' },
  51: { entries: 591, sha256: '46fc06421140bf3a1544b7eb8f8c5d46adf6e5cd2aa4f66e06ea7903baac2f76' },
  52: { entries: 606, sha256: 'da8436f3126bc9f745ae992ac1022f0674a74be468ca7205688a382ba9075a33' },
  53: { entries: 606, sha256: '4956bfcbd9b0594f418b06774f4e899bae71fea4aa3cd9fa5e223f1ac14844e7' },
  54: { entries: 609, sha256: '712de21df06cff230ccf04637d94f167f76613d2143707df04482aa4dc07d7c1' },
  55: { entries: 609, sha256: '712de21df06cff230ccf04637d94f167f76613d2143707df04482aa4dc07d7c1' },
  56: { entries: 609, sha256: '712de21df06cff230ccf04637d94f167f76613d2143707df04482aa4dc07d7c1' },
  // Each row is the manifest measured after that migration, never derived from the row above.
  57: { entries: 635, sha256: 'fcd0569419e5925d538f8a55711c2ae4c67c6d1cbd0c426bd88ea2b2f10bc165' },
  // 0058 replaces one function body, so the manifest is unchanged.
  58: { entries: 635, sha256: 'fcd0569419e5925d538f8a55711c2ae4c67c6d1cbd0c426bd88ea2b2f10bc165' },
  // 0059 adds one function owned by the definer and revokes PUBLIC, plus the read and
  // column-level write grants the restamp needs.
  59: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0060 replaces one function body.
  60: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0061 changes a function body only, so the ACL grant list is unchanged.
  61: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0062 adds the store-set trigger function and revokes nothing, so one new function's
  // implicit PUBLIC execute carries the entry count forward. Measured after this migration.
  62: { entries: 642, sha256: 'a6c8f7a3a982d9d50705e11737ab3be72b8b63054a0283231e83530f30e39eac' },
  // 0063 revokes that implicit PUBLIC execute, which returns the manifest to its 0061 shape.
  63: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0064 replaces one function body, so the manifest is unchanged.
  64: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0065 only rewrites constraint definitions, so no ACL entry moves.
  65: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  // 0066 adds no grant of its own; 0059 already covers what the new function writes.
  66: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  67: { entries: 641, sha256: 'fa54a9fb34ed60b256cc7c85dc2167d32f8f8e78194210d6dec63685125cb20a' },
  68: { entries: 646, sha256: '96b54a2aa5d19e8f0208bb485016dea8718dbd0ccdde2a7f6eb954aa872671de' },
  69: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  // Measured after 0070.
  70: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  // This manifest's schema list does not include analytics, so these two grants are outside it.
  71: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  72: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  73: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  74: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  75: { entries: 648, sha256: '6439e2c62e5db795960110e45b62f7b38c9ebacc6fff0a1cf03327c54fe6c652' },
  76: { entries: 649, sha256: 'acd4ff8c55c3b5fde3d3eb320b0ae60f1961de551b15151b3738671d8ef597a9' },
  77: { entries: 654, sha256: 'cf90d1c23de6e40d9c43ab6c14f5028c62731ceb1f64958a0938442c37e14940' },
  78: { entries: 654, sha256: 'cf90d1c23de6e40d9c43ab6c14f5028c62731ceb1f64958a0938442c37e14940' },
  79: { entries: 655, sha256: '97cd7b215949a09b3d8266c85707db04719854e487165ce198de709aae3b48d0' },
  80: { entries: 655, sha256: '97cd7b215949a09b3d8266c85707db04719854e487165ce198de709aae3b48d0' },
  81: { entries: 655, sha256: '97cd7b215949a09b3d8266c85707db04719854e487165ce198de709aae3b48d0' },
  82: { entries: 656, sha256: 'fb9a07a15bc13c79334f2043978e551ceee3b2d560dc4fe921d007ece09b3250' },
  83: { entries: 658, sha256: '35f50f0f6aa864b86cedfaf170e31f083af146ef3b6366e6a384af25a8d4672c' },
  84: { entries: 658, sha256: '35f50f0f6aa864b86cedfaf170e31f083af146ef3b6366e6a384af25a8d4672c' },
  85: { entries: 668, sha256: '4c97ae7d16cc19a79bb21c2e8436a4f87d9b4af2a5db6766bd9b414a1dcf02bf' },
  86: { entries: 676, sha256: '5a540cf8ed9526f74c4403668d3f7e266b028ed047b0d0a16ad7a19c9052c0dc' },
  87: { entries: 686, sha256: '095fd4657db4665352c80afc1f20dcf644af5f07b3ee41a9ea23b6a866cba4cd' },
  89: { entries: 696, sha256: 'b5dc769a700ba6d583242c9828344a8f1794a6c811c3c71146128c2fd86b8056' },
  90: { entries: 697, sha256: '7f65c20e4ffb652da1f688862538f743e9f6bc8090a8e5317ea9de814b140415' },
  91: { entries: 697, sha256: '7f65c20e4ffb652da1f688862538f743e9f6bc8090a8e5317ea9de814b140415' },
  92: { entries: 698, sha256: '121cda19b9838907c5b04d9dce7d964fb68ed5bfc86673a6bfb9f4d782f5dafa' },
  88: { entries: 696, sha256: 'b5dc769a700ba6d583242c9828344a8f1794a6c811c3c71146128c2fd86b8056' },
};

// schema.v1.37 installs two ordered SQL members over 0092 without adding a ledger row.
const FAQ_AI_FROZEN_BASELINE = 92;
const FAQ_AI_FROZEN_ACL = { entries: 720, sha256: '610573cfe27ed8c685fb156e7c307bb41ae75911de88432817a65f789cd1ca89' };
const FAQ_AI_FROZEN_INVENTORY = {
  tables: 142, functions: 387,
  objectEntries: 4390, objectSha256: 'b6c1792c9e4e8b0abc024f89436443c1c899e111ca4fd2e304120c894d6247f8',
  functionEntries: 387, functionSha256: 'a294ff00d9c62d00af7566ef38f4a9baf294cda050f73d1d5a0d70f63bada693',
  triggerEntries: 208, triggerSha256: '9e06ce9083b45438fa0d1179984fe21a36c15c7a2b5f9f9622936ba964523b08',
};

export async function verifyReadinessSuccessor(
  client: DatabaseQueryClient,
  catalogue: ExecutableMigrationCatalogue,
): Promise<DatabaseVerificationReport> {
  const length = catalogue.migrations.length;
  const suffixOk = READINESS_SUFFIX.filter((step) => step.length <= length).every((step) => {
    const migration = catalogue.migrations[step.index];
    return migration?.id === step.id && (!('sha256' in step) || migration.sha256 === step.sha256);
  });
  const knownLength = length === 41 || READINESS_SUFFIX.some((step) => step.length === length);
  if (!knownLength || !suffixOk
    || catalogue.migrations[40]?.id !== '0041_intake_readiness_v1_29'
    || catalogue.compatibility.readinessSuccessor?.sourceSchemaSha256 !== '04b30ed1c5f9c01d99fd2a4912d809aa66a7c7764b0a2f3a0bb060c535804771') {
    throw new DatabaseMigrationError('MIGRATION_CATALOGUE_INVALID', 'Exact approved readiness successor required');
  }
  const inventory = { ...READINESS_INVENTORY, ...READINESS_INVENTORY_BY_LENGTH[length] };
  const base = await verifyCatalogueState(client, catalogue,
    READINESS_ACL_BY_LENGTH[length] ?? { entries: 571, sha256: '04f03f0b0245f97c6b5948a57d3535c258e099dcde1b9a3378521bff4ba4e00c' },
  inventory, ['schema.v1.29', 'runtime activation and production NOT_CERTIFIED']);
  const marker = await verifyQuery<{ schema_comment: string | null }>(client,
    `SELECT pg_catalog.obj_description('public'::pg_catalog.regnamespace, 'pg_namespace') AS schema_comment`);
  const publicExec = await verifyQuery<{ signature: string; public_exec: boolean }>(client, `
    SELECT p.oid::regprocedure::text AS signature,
      EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      ) AS public_exec
    FROM pg_catalog.pg_proc p
    WHERE p.oid = ANY($1::regprocedure[])
    ORDER BY 1`, [READINESS_FORMAT_FUNCTIONS]);
  const predicateExec = await verifyQuery<{ role_name: string; allowed: boolean; grantable: boolean }>(client, `
    SELECT r.rolname AS role_name,
      pg_catalog.has_function_privilege(r.rolname, $1, 'EXECUTE') AS allowed,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
        WHERE p.oid = $2::regprocedure AND a.grantee = r.oid AND a.privilege_type = 'EXECUTE' AND a.is_grantable
      ) AS grantable
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = ANY($3::text[])
    ORDER BY 1`, [READINESS_FORMAT_FUNCTIONS[1], READINESS_FORMAT_FUNCTIONS[1], READINESS_PREDICATE_ROLES]);
  const failures: string[] = [];
  if (marker.rows[0]?.schema_comment !== 'CS-AI-C11 schema.v1.29; content-intake readiness successor; runtime activation and production NOT_CERTIFIED') {
    failures.push('schema version marker');
  }
  if (publicExec.rows.length !== READINESS_FORMAT_FUNCTIONS.length || publicExec.rows.some(row => row.public_exec)) {
    failures.push('PUBLIC EXECUTE removed from all readiness predicates');
  }
  const expected = new Set(READINESS_PREDICATE_ROLES);
  if (predicateExec.rows.length !== expected.size
    || predicateExec.rows.some(row => !expected.has(row.role_name) || !row.allowed || row.grantable)) {
    failures.push('predicate EXECUTE role boundary');
  }
  if (failures.length > 0) {
    throw new DatabaseMigrationError('MIGRATION_VERIFY_FAILED', `Readiness successor verification failed: ${failures.join(', ')}`);
  }
  return Object.freeze({ ...base, migrationCount: catalogue.migrations.length });
}

export function verifyMigrationCatalogue(client: DatabaseQueryClient): Promise<DatabaseVerificationReport> {
  if (generatedMigrationCatalogue.compatibility.readinessSuccessor) return verifyReadinessSuccessor(client, generatedMigrationCatalogue);
  if (generatedMigrationCatalogue.compatibility.repairSuccessor) return verifyRepairSuccessor(client, generatedMigrationCatalogue);
  return verifyCatalogueState(client, generatedMigrationCatalogue, {
    entries: EXPECTED_ACL_MANIFEST_ENTRIES, sha256: EXPECTED_ACL_MANIFEST_SHA256,
  }, V127_INVENTORY);
}

/** Check the ledger through an already-applied prefix. The additive successor is not applied yet. */
export function verifyMigrationPrefix(client: DatabaseQueryClient, migrationCount: number): Promise<DatabaseVerificationReport> {
  if (!Number.isSafeInteger(migrationCount) || migrationCount < 1 || migrationCount > generatedMigrationCatalogue.migrations.length) {
    throw new DatabaseMigrationError('MIGRATION_CATALOGUE_INVALID', 'Unknown migration prefix');
  }
  if (migrationCount >= 41) {
    return verifyReadinessSuccessor(client, { ...generatedMigrationCatalogue, migrations: generatedMigrationCatalogue.migrations.slice(0, migrationCount) });
  }
  const catalogue = {
    ...generatedMigrationCatalogue,
    migrations: generatedMigrationCatalogue.migrations.slice(0, migrationCount),
    compatibility: { ...generatedMigrationCatalogue.compatibility, additiveSuccessor: null },
  };
  return verifyCatalogueState(client, catalogue, {
    entries: EXPECTED_ACL_MANIFEST_ENTRIES, sha256: EXPECTED_ACL_MANIFEST_SHA256,
  });
}

export function verifyDatabaseMigrations(client: DatabaseClient): Promise<DatabaseVerificationReport> {
  return withExclusiveDatabaseClient(client, verifyMigrationCatalogue);
}

/**
 * Prove the complete applied ledger is a nonempty, exact prefix known to this
 * build, together with that prefix's physical schema and authority boundaries.
 * The connected client must be idle. This operation owns one repeatable-read,
 * read-only transaction. Report counts and compatibility describe the applied
 * prefix, including when later migrations are pending in this build.
 */
export function verifyAppliedDatabaseMigrations(client: DatabaseClient): Promise<DatabaseVerificationReport> {
  return withExclusiveDatabaseClient(client, async (lockedClient) => {
    try {
      await lockedClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const status = await inspectMigrationCatalogue(lockedClient, generatedMigrationCatalogue);
      if (status.applied.length === 0) {
        throw new DatabaseMigrationError('MIGRATION_VERIFY_FAILED', 'Applied migration proof requires a nonempty ledger');
      }
      const report = await verifyMigrationPrefix(lockedClient, status.applied.length);
      await lockedClient.query('COMMIT');
      return report;
    } catch (error) {
      try {
        await lockedClient.query('ROLLBACK');
      } catch (rollbackError) {
        throw new DatabaseMigrationError('MIGRATION_ROLLBACK_FAILED',
          'Applied migration verification failed and rollback could not be confirmed',
          { cause: new AggregateError([error, rollbackError], 'verification and rollback both failed') });
      }
      throw error;
    }
  });
}
