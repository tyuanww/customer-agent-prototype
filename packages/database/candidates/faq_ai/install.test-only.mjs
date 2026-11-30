import { realpathSync } from 'node:fs';
import { readVerifiedFaqAiUpgrade } from '../../../../scripts/customer-agent-contract-set.mjs';
import { verifyDatabaseMigrations } from '../../dist/index.js';

/** The caller owns an idle administrator client in its disposable PG15 cluster. */
export async function installFaqAiContractForSyntheticPg15(client, harness) {
  const orderedSql = readVerifiedFaqAiUpgrade();
  const { rows: [identity] } = await client.query(`
    SELECT current_database() AS db, current_setting('data_directory') AS data,
      current_user AS role, inet_server_addr() IS NULL AS socket_only,
      current_setting('listen_addresses') AS tcp_addresses,
      current_setting('server_version_num')::integer / 10000 AS pg_major
  `);
  if (!identity || !/^dev_m0_[a-z0-9_]+_[0-9a-f]{8}$/.test(identity.db) || !identity.socket_only
    || identity.role !== harness.owner || identity.pg_major !== 15 || identity.tcp_addresses !== ''
    || realpathSync(identity.data) !== realpathSync(harness.data)) {
    throw new Error('FAQ AI requires the caller’s disposable PostgreSQL 15 cluster');
  }

  await client.query('BEGIN');
  try {
    const { migrationCount } = await verifyDatabaseMigrations(client);
    if (migrationCount !== 92) throw new Error('FAQ AI requires the approved 92-migration product baseline');
    for (const sql of orderedSql) await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'FAQ AI installation failed and rollback could not be confirmed');
    }
    throw error;
  }
}
