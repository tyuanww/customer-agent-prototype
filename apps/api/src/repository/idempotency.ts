import type { PoolClient } from 'pg';
import type { PreparedIdempotencyHashes } from '../idempotency.js';

const LEASE_SECONDS = 60;

type IdempotencyRow = {
  action: 'miss' | 'proceed' | 'replay' | 'conflict';
  response_body: unknown;
  lease_version?: string | number | null;
};

type Claim =
  | Readonly<{
    action: 'proceed';
    requestHash: string;
    version: string;
    complete: (status: 200 | 202, response: unknown) => Promise<void>;
  }>
  | Readonly<{ action: 'replay'; responseBody: unknown }>
  | Readonly<{ action: 'conflict' }>
  | Readonly<{ action: 'failure'; code: 'INTERNAL' }>;

const failure = Object.freeze({ action: 'failure', code: 'INTERNAL' } as const);

export async function claimIdempotency(
  client: PoolClient,
  scope: string,
  key: string,
  userId: string,
  hashes: PreparedIdempotencyHashes,
  leaseOwner: string,
): Promise<Claim> {
  const versionResult = await client.query<{ version: string | null }>(
    'SELECT public.idempotency_request_hash_version($1, $2, $3) AS version',
    [scope, key, userId],
  );
  const version = versionResult.rows[0]?.version ?? hashes.currentVersion;
  const requestHash = hashes.hashes[version];
  if (typeof requestHash !== 'string') return failure;

  const identity = [scope, key, userId, requestHash, version];
  const lookup = await client.query<IdempotencyRow>(
    'SELECT * FROM public.idempotency_lookup($1, $2, $3, $4, $5)',
    identity,
  );
  const prior = lookup.rows[0];
  const row = prior?.action === 'miss'
    ? (await client.query<IdempotencyRow>(
      'SELECT * FROM public.idempotency_claim($1, $2, $3, $4, $5, $6, $7)',
      [...identity, leaseOwner, LEASE_SECONDS],
    )).rows[0]
    : prior;
  if (row?.action === 'replay') return Object.freeze({ action: 'replay', responseBody: row.response_body });
  if (row?.action === 'conflict') return Object.freeze({ action: 'conflict' });
  const leaseVersion = row?.lease_version;
  if (prior?.action !== 'miss' || row?.action !== 'proceed' || leaseVersion === undefined || leaseVersion === null) {
    return failure;
  }

  return Object.freeze({
    action: 'proceed',
    requestHash,
    version,
    async complete(status: 200 | 202, response: unknown) {
      await client.query(
        'SELECT public.idempotency_complete($1, $2, $3, $4, $5, $6::jsonb, TRUE)',
        [scope, key, leaseOwner, leaseVersion, status, JSON.stringify(response)],
      );
    },
  });
}
