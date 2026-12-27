/**
 * One PostgreSQL bootstrap target.
 *
 * Hides loopback DSN acceptance, Unix-socket host/port query exceptions, login
 * and target identity, and the per-pool size and timeout bounds. Comparing two
 * pools' logins, targets, or combined budgets is a cross-field rule and stays
 * in runtime-config.ts.
 *
 * Stays in apps/api. The DSN lock is this service's local-database rule, not a
 * generic Postgres configuration package.
 */
import {
  exactEnvironmentValue,
  issue,
  type ApiConfigIssue,
  type ApiRuntimeEnvironment,
} from './issues.js';

export type ApiDatabaseBootstrapConfig = Readonly<{
  connectionString: string;
  poolMax: number;
  connectionTimeoutMs: number;
  readinessTimeoutMs: number;
}>;

export const DEFAULT_DB_POOL_MAX = 18;
export const DEFAULT_POLICY_ADMIN_DB_POOL_MAX = 2;
export const MAX_TOTAL_DB_POOL_CONNECTIONS = 20;

const POSTGRES_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const DEFAULT_POSTGRES_PORT = '5432';
const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 2_000;
const DEFAULT_DB_READINESS_TIMEOUT_MS = 2_000;

type PostgresConnection = Readonly<{
  connectionString: string;
  login: string;
  host: string;
  port: string;
  database: string;
}>;

type DatabaseConfigFields = Readonly<{
  connectionString: string;
  poolMax?: string;
  defaultPoolMax: number;
}>;

function parseBoundedPositiveInteger(
  environment: ApiRuntimeEnvironment,
  field: string,
  fallback: number,
  maximum: number,
  issues: ApiConfigIssue[],
): number {
  const value = exactEnvironmentValue(environment, field, issues);
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(value)) {
    issues.push(issue(field, 'invalid'));
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    issues.push(issue(field, 'invalid'));
    return fallback;
  }
  return parsed;
}

function parsePostgresConnection(value: string): PostgresConnection | undefined {
  try {
    // pg reparses raw spaces and malformed percent escapes. Reject them at
    // admission so they cannot change the meaning of an otherwise valid URL.
    if (/[\s\p{Cc}#]/u.test(value) || decodeURI(value).includes('\0')) return undefined;
    const parsed = new URL(value);
    if ((parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:')
      || parsed.pathname.length <= 1
      || !parsed.username
      || parsed.port === '0'
      || !POSTGRES_LOOPBACK_HOSTS.has(parsed.hostname)) {
      return undefined;
    }

    // node-postgres lets URI query parameters override explicit Pool options.
    // W5 therefore accepts no driver controls in DATABASE_URL. The sole query
    // exception is the Unix-socket host/port pair used by the isolated PG15
    // integration harness; deployment/TLS DSNs remain a later profile concern.
    const keys = [...parsed.searchParams.keys()];
    if (keys.some((key) => key !== 'host' && key !== 'port')) return undefined;
    const hosts = parsed.searchParams.getAll('host');
    const ports = parsed.searchParams.getAll('port');
    if (hosts.length > 1 || ports.length > 1) return undefined;
    const [socketHost] = hosts;
    const [socketPort] = ports;
    if (socketHost !== undefined && !socketHost.startsWith('/')) return undefined;
    if (socketPort !== undefined && (socketHost === undefined
      || !/^[1-9][0-9]*$/.test(socketPort) || Number(socketPort) > 65_535)) return undefined;

    const port = socketPort ?? (parsed.port || DEFAULT_POSTGRES_PORT);
    // An omitted port would make pg consult PGPORT at client construction.
    if (socketPort === undefined && !parsed.port) parsed.port = port;
    return {
      connectionString: parsed.href,
      login: decodeURIComponent(parsed.username),
      host: socketHost ?? parsed.hostname,
      port,
      database: decodeURI(parsed.pathname.slice(1)),
    };
  } catch {
    return undefined;
  }
}

export function postgresLoginName(value: string): string | undefined {
  return parsePostgresConnection(value)?.login;
}

export function postgresDatabaseTarget(value: string): string | undefined {
  const connection = parsePostgresConnection(value);
  if (!connection) return undefined;
  const { host, port, database } = connection;
  // Release preflight fingerprints the target using the existing URI path shape.
  return JSON.stringify({ host, port, database: `/${database}` });
}

export function parseDatabaseConfig(
  environment: ApiRuntimeEnvironment,
  fields: DatabaseConfigFields,
  issues: ApiConfigIssue[],
): ApiDatabaseBootstrapConfig | undefined {
  const connectionString = exactEnvironmentValue(environment, fields.connectionString, issues);
  const connection = connectionString === undefined ? undefined : parsePostgresConnection(connectionString);
  if (connectionString === undefined && environment[fields.connectionString] === undefined) {
    issues.push(issue(fields.connectionString, 'missing'));
  } else if (connectionString !== undefined && !connection) {
    issues.push(issue(fields.connectionString, 'invalid'));
  }

  const poolMax = fields.poolMax === undefined
    ? fields.defaultPoolMax
    : parseBoundedPositiveInteger(
      environment,
      fields.poolMax,
      fields.defaultPoolMax,
      MAX_TOTAL_DB_POOL_CONNECTIONS,
      issues,
    );
  const connectionTimeoutMs = parseBoundedPositiveInteger(
    environment,
    'DB_CONNECTION_TIMEOUT_MS',
    DEFAULT_DB_CONNECTION_TIMEOUT_MS,
    10_000,
    issues,
  );
  const readinessTimeoutMs = parseBoundedPositiveInteger(
    environment,
    'DB_READINESS_TIMEOUT_MS',
    DEFAULT_DB_READINESS_TIMEOUT_MS,
    10_000,
    issues,
  );

  return connection === undefined ? undefined : Object.freeze({
    connectionString: connection.connectionString,
    poolMax,
    connectionTimeoutMs,
    readinessTimeoutMs,
  });
}
