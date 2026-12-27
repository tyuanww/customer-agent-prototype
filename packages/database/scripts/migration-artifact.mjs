import { createHash } from 'node:crypto';
export const GENERATED_HEADER = 'GENERATED FILE. DO NOT EDIT. Run `pnpm db:migrations:generate` from the repository root.';
const sha256 = value => createHash('sha256').update(value).digest('hex');
export const SOP_LIFECYCLE_SOURCE = Object.freeze({ position: 85, id: '0085_sop_unified_lifecycle',
  file: 'packages/database/overlays/0085_sop_unified_lifecycle.sql',
  sha256: 'e76859e42aea66744005295b4baaf7e4872914e6b1ba2f162d46d2b0c1b16924' });

export const SOP_QUERY_SOURCE = Object.freeze({ position: 86, id: '0086_sop_unified_query',
  file: 'packages/database/overlays/0086_sop_unified_query.sql', sha256: '33e3c0aa4b3983062455ccf56283abdc44dd18e01384752a80fa9d5fbdc5cd2b' });

export const SOP_CONTINUATION_SOURCE = Object.freeze({ position: 87, id: '0087_sop_unified_continuation',
  file: 'packages/database/overlays/0087_sop_unified_continuation.sql', sha256: 'aa8808e02893abe258d6f8f834b792444a321938fff5c8659f873b5ab338afc8' });

export const PRODUCT_OVERLAYS = Object.freeze([
  Object.freeze({ name: 'Seat display projection', position: 89, id: '0089_seat_display_projection',
    file: 'packages/database/overlays/0089_seat_display_projection.sql', sha256: '7b5ef02691545f51e8b80425e5769dda898b1cc248bf158dae50ee9397177cd4',
    migrationSha256: '911fa2b2e393addd49d9fb6cf1b5b005194f7eee23bf4f22745554effa0edce8', predecessorSha256: 'cba49be5e1894decdb84221bda49c0c1a55656cd4ebbabc5af735d03f8293482' }),
  Object.freeze({ name: 'Owner-reviewed SOP facts', position: 90, id: '0090_owner_reviewed_sop_query_facts',
    file: 'packages/database/overlays/0090_owner_reviewed_sop_query_facts.sql', sha256: 'd9efc43fe0cb015a10c24fe0843ff849b09d99ac8125882fb6043960ece235d5',
    migrationSha256: 'b18c20f0801ebd6c6bf76eecd66077ee12cca9438dfdece785bb28ae8fdeb52a', predecessorSha256: '10d17991fc2178286418dd3c09527921b26b7eba35ba836568c69a18916ebd88' }),
  Object.freeze({ name: 'SOP entry stop batching', position: 91, id: '0091_sop_entry_stop_batch',
    file: 'packages/database/overlays/0091_sop_entry_stop_batch.sql', sha256: 'b882d54bd429a7f7c168ba5d2a2842149d843561fcc8ef3e8b4d7293ab7b579d',
    migrationSha256: '3ecb09121caed12f3b23d2ab8ee055b876638e1f4194d128296e25f250eec187', predecessorSha256: 'e8b6c94ddf3d3c917cf52933ac86b3f5ede80645bf29414930a2c2b871ff5f05' }),
  Object.freeze({ name: 'Production admin query policy', position: 92, id: '0092_production_admin_query_policy',
    file: 'packages/database/overlays/0092_production_admin_query_policy.sql', sha256: '6a31d294f674e7c6698a7c63b2b6649e2aa90608994275221945e89db8f2a6d5',
    migrationSha256: '82f419cfa6f3c4ba81da44d15c7546ed7aaf030e0ba543a48d0dcdb949b80ab3', predecessorSha256: '1b44ff767a5bad3257bad99cf44a5d1c73a8ade0fe5b5a21981feed8a1203e11' }),
  Object.freeze({ name: 'Access query plans', position: 93, id: '0093_access_query_plans',
    file: 'packages/database/overlays/0093_access_query_plans.sql', sha256: '400421a28223e454d88724928ec3ee91439408877f77538979f8607972d94307',
    migrationSha256: 'b4591e61337212aca1befb7c494e563ab2d658b7582220d533f807d259d1215e', predecessorSha256: 'd136d216b28cf355d5c4f5376199363645bdfe856cf30b160a5209b9a543b8df' }),
  Object.freeze({ name: 'Access revision JSON', position: 94, id: '0094_access_revision_json',
    file: 'packages/database/overlays/0094_access_revision_json.sql', sha256: 'f3b81fdebd5a9d4598c30c3567469fb40486b68fe96cef208ebbc7e69c5144c7',
    migrationSha256: 'a4e2cbb779bef14aeaf15b8b46a671445e32ba79ce2615f570c3f4c0c405cb8f', predecessorSha256: 'bab428ce0dcac57970943eabb26db1f5c95f647cea4b5ee654a11a9e5b1e6284' }),
]);
export const PRODUCT_MIGRATION_COUNT = PRODUCT_OVERLAYS.at(-1).position;

export const SOP_RESOURCE_SOURCE = Object.freeze({ position: 88, id: '0088_sop_resource_lifecycle',
  file: 'packages/database/overlays/0088_sop_resource_lifecycle.sql', sha256: '9efa55bb15efcb33214e966a9b6eeac81157523acbe47281610cd5be55027c60' });

export function renderSopResourceMigration({ manifest, storage_source }, source) {
  if (manifest.contract_set_id !== 'cs-ai-c11-openapi-1.30.1-schema-1.35-5fb5c1285056'
    || manifest.source_git_sha !== '5fb5c1285056b7a862ef5a03cf25975fb91802b5'
    || sha256(source) !== SOP_RESOURCE_SOURCE.sha256
    || sha256(storage_source) !== manifest.resourceDisable.storage.sha256
    || !source.includes(storage_source.trimEnd())) throw new Error('SOP resource lifecycle implementation source drifted');
  return renderUpgradeMigration({ position: SOP_RESOURCE_SOURCE.position, id: SOP_RESOURCE_SOURCE.id,
    version: `verified SOP resource lifecycle implementation; overlay_sha256=${SOP_RESOURCE_SOURCE.sha256}`,
    ranges: [], sourceBody: source.trimEnd() }, { contract_set_id: manifest.contract_set_id,
    source_git_sha: manifest.source_git_sha, manifest });
}

export function renderSopContinuationMigration({ manifest }, source) {
  if (manifest.contract_set_id !== 'cs-ai-c11-openapi-1.29.1-schema-1.33-812a2e80584f'
    || manifest.source_git_sha !== '812a2e80584f08675fab8b7401ce8b4cd3ab5bca'
    || sha256(source) !== SOP_CONTINUATION_SOURCE.sha256) throw new Error('SOP continuation implementation source drifted');
  return renderUpgradeMigration({ position: SOP_CONTINUATION_SOURCE.position, id: SOP_CONTINUATION_SOURCE.id,
    version: `verified SOP continuation implementation; overlay_sha256=${SOP_CONTINUATION_SOURCE.sha256}`,
    ranges: [], sourceBody: source.trimEnd() }, { contract_set_id: manifest.contract_set_id,
    source_git_sha: manifest.source_git_sha, manifest });
}

export function renderSopQueryMigration({ manifest }, source) {
  if (manifest.contract_set_id !== 'cs-ai-c11-openapi-1.29.1-schema-1.33-812a2e80584f'
    || manifest.source_git_sha !== '812a2e80584f08675fab8b7401ce8b4cd3ab5bca'
    || sha256(source) !== SOP_QUERY_SOURCE.sha256) throw new Error('SOP query implementation source drifted');
  return renderUpgradeMigration({ position: SOP_QUERY_SOURCE.position, id: SOP_QUERY_SOURCE.id,
    version: `verified SOP query implementation; overlay_sha256=${SOP_QUERY_SOURCE.sha256}`,
    ranges: [], sourceBody: source.trimEnd() }, { contract_set_id: manifest.contract_set_id,
    source_git_sha: manifest.source_git_sha, manifest });
}

export function renderSopLifecycleMigration({ manifest }, source) {
  if (manifest.contract_set_id !== 'cs-ai-c11-openapi-1.29.1-schema-1.33-812a2e80584f'
    || manifest.source_git_sha !== '812a2e80584f08675fab8b7401ce8b4cd3ab5bca'
    || sha256(source) !== SOP_LIFECYCLE_SOURCE.sha256) throw new Error('SOP lifecycle implementation source drifted');
  return renderUpgradeMigration({ position: SOP_LIFECYCLE_SOURCE.position, id: SOP_LIFECYCLE_SOURCE.id,
    version: `verified SOP lifecycle implementation; overlay_sha256=${SOP_LIFECYCLE_SOURCE.sha256}`,
    ranges: [], sourceBody: source.trimEnd() }, { contract_set_id: manifest.contract_set_id,
    source_git_sha: manifest.source_git_sha, manifest });
}

export function renderUpgradeMigration(descriptor, snapshot) {
  const { position, id, version, ranges, sourceBody } = descriptor;
  const sql = [
    `-- ${GENERATED_HEADER}`,
    `-- ${id}; source ${version}${ranges.length ? ` lines ${ranges.map((r) => `${r.start_line}-${r.end_line}`).join(', ')}` : ''}`,
    `-- contract_set_id=${snapshot.contract_set_id}`,
    `-- source_git_sha=${snapshot.source_git_sha}`,
    `-- source_schema_sha256=${snapshot.manifest.database.sha256}`,
    'SET LOCAL search_path = public, pg_catalog, pg_temp;', '', sourceBody, '',
  ].join('\n');
  return Object.freeze({ position, id, file: `${id}.sql`, source_ranges: ranges,
    sha256: sha256(sql), bytes: Buffer.byteLength(sql),
    contract_set_id: snapshot.contract_set_id, source_git_sha: snapshot.source_git_sha,
    source_schema_sha256: snapshot.manifest.database.sha256, sql });
}

/** One byte recipe is shared by generation and intake verification. */
export function renderRepairMigration(snapshot) {
  const source = snapshot.repair_sources?.upgrade;
  if (typeof source !== 'string' || sha256(source) !== snapshot.manifest.repair.upgrade.sha256) {
    throw new Error('Repair upgrade bytes differ from approved descriptor');
  }
  return renderUpgradeMigration({ position: 40, id: '0040_intake_repair_successor_v1_28',
    version: 'Approved schema.v1.28 repair successor', ranges: [], sourceBody: source.trimEnd() }, snapshot);
}

/** The approved compact successor retains its own exact upgrade provenance. */
export function renderReadinessMigration(snapshot) {
  const source = snapshot.readiness_sources?.upgrade;
  if (typeof source !== 'string' || sha256(source) !== snapshot.manifest.readiness.upgrade.sha256) {
    throw new Error('Readiness upgrade bytes differ from approved descriptor');
  }
  return renderUpgradeMigration({ position: 41, id: '0041_intake_readiness_v1_29',
    version: 'Approved schema.v1.29 readiness successor', ranges: [], sourceBody: source.trimEnd() }, snapshot);
}

/** The formal storage delta shares one byte recipe with intake verification. */
export function renderSopUnifiedMigration({ manifest, storage_source: source }) {
  if (manifest.schema !== 'customer-agent-contract-set/v11'
    || manifest.openapi.version !== '1.29.1' || manifest.database.version !== 'schema.v1.33'
    || typeof source !== 'string' || sha256(source) !== manifest.sopUnified.storage.sha256
    || /^\s*(BEGIN|COMMIT|ROLLBACK);/m.test(source)) {
    throw new Error('Unified SOP storage bytes or transaction boundary drifted');
  }
  return renderUpgradeMigration({
    position: 84, id: '0084_sop_unified_storage',
    version: `schema.v1.33 unified SOP storage; storage_sha256=${manifest.sopUnified.storage.sha256}`,
    ranges: [], sourceBody: source.trimEnd(),
  }, { contract_set_id: manifest.contract_set_id, source_git_sha: manifest.source_git_sha, manifest });
}
