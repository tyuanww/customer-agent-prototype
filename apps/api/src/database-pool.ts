import { performance } from 'node:perf_hooks';
import type { PoolConfig } from 'pg';
import { ApiConfigError } from './runtime-config.js';
import type { ApiDatabaseBootstrapConfig } from './runtime-config/database.js';

declare const stackDatabaseGeneration: unique symbol;
export type StackDatabaseGeneration = Readonly<{
  database: string;
  target: string;
  [stackDatabaseGeneration]: true;
}>;

const STACK_DATABASE_TARGET = /^([a-z_][a-z0-9_]{0,62}):([1-9][0-9]{0,9}):(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,6})?$/u;

/** Validate the Mac launcher argument. Each connection verifies it against PostgreSQL. */
export function parseStackDatabaseGeneration(args: readonly string[]): StackDatabaseGeneration {
  const target = args[0];
  const match = target === undefined ? undefined : STACK_DATABASE_TARGET.exec(target);
  if (process.platform !== 'darwin' || args.length !== 1 || target === undefined
    || !match?.[1] || match[0] !== target || Number(match[2]) > 4_294_967_295) {
    throw new ApiConfigError([{ field: 'stack_database_target', reason: 'invalid' }]);
  }
  return Object.freeze({ database: match[1], target }) as StackDatabaseGeneration;
}

/** The normal bootstrap parser already requires every API pool to share this target. */
export function isStackDatabaseSocket(config: ApiDatabaseBootstrapConfig, generation: StackDatabaseGeneration): boolean {
  const database = new URL(config.connectionString);
  return database.pathname === `/${generation.database}` && database.searchParams.get('host')?.startsWith('/') === true;
}

const STACK_DATABASE_CHECK = `
  SELECT datname || ':' || oid::text || ':' || extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS target
  FROM pg_catalog.pg_database
  WHERE datname = pg_catalog.current_database() AND pg_catalog.inet_server_addr() IS NULL`;

export function apiPoolOptions(config: ApiDatabaseBootstrapConfig, generation?: StackDatabaseGeneration): PoolConfig {
  const options: PoolConfig = {
    connectionString: config.connectionString,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectionTimeoutMs,
  };
  if (generation !== undefined) {
    const check = { text: STACK_DATABASE_CHECK, query_timeout: config.connectionTimeoutMs };
    // pg-pool awaits onConnect once per physical connection. Rejecting it closes
    // the client before checkout, including replacements for disconnected clients.
    options.onConnect = async (client) => {
      const started = performance.now();
      const result = await client.query<{ target: string }>(check).catch(() => {
        throw new Error('Stack database generation check failed');
      });
      if (performance.now() - started >= config.connectionTimeoutMs || result.rows[0]?.target !== generation.target) {
        throw new Error('Stack database generation check failed');
      }
    };
  }
  return options;
}
