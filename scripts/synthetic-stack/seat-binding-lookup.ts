import { Client } from 'pg';
import { readProfile } from './profile.ts';

// PostgreSQL denies data_directory reads to the runtime login.
export async function passwordTarget(client: Client, data?: string): Promise<string> {
  const { rows } = await client.query<{ target: string }>(`
    SELECT datname || ':' || oid::text || ':' || extract(epoch FROM pg_postmaster_start_time())::text AS target
    FROM pg_catalog.pg_database WHERE datname = current_database() AND inet_server_addr() IS NULL
      AND CASE WHEN $1::text IS NULL THEN session_user = 'stack_intake_business'
        ELSE current_setting('data_directory') = $1 END`, [data ?? null]);
  if (!rows[0]) throw new Error('Identity database unavailable');
  return rows[0].target;
}

export function passwordDatabase(target?: string): string | undefined {
  return process.platform === 'darwin' ? target?.match(/^([^:]+):\d+:\d+(?:\.\d+)?$/u)?.[1] : target;
}

export function passwordBindingAllowedFromStack(bindingId: string, target?: string): Promise<boolean> {
  return anyPasswordBindingAllowed([bindingId], target);
}

export async function anyPasswordBindingAllowed(ids: readonly string[], target?: string): Promise<boolean> {
  const profile = readProfile();
  if (!profile) throw new Error('Identity database unavailable');
  if (target !== undefined && profile.databaseName !== passwordDatabase(target)) return false;
  const client = new Client({
    host: profile.pgSocketDirectory,
    port: profile.pgPort,
    user: 'stack_intake_business',
    database: profile.databaseName,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 3_000,
    // First password change waits for query replies while holding the password-file lock.
    query_timeout: 3_500,
  });
  try {
    await client.connect();
    if (target !== undefined && process.platform === 'darwin' && await passwordTarget(client) !== target) return false;
    await client.query('SET ROLE intake_business');
    const found = await client.query(
      'SELECT EXISTS (SELECT FROM unnest($1::text[]) id WHERE content_intake.password_login_allowed(id)) AS allowed',
      [ids],
    );
    return found.rows[0]?.allowed === true;
  } finally {
    await client.end().catch(() => undefined);
  }
}
