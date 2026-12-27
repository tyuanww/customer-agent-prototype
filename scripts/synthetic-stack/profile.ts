/** The stack root owns database selection, ports and desktop handoff. */
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUNTIME_PORT_PAIRS, isMacBusinessPort, isReservedSyntheticPort, syntheticDesktopOrigins,
} from '../../packages/unified-contracts/src/runtime-ports.ts';

export const DEFAULT_STACK_ROOT = path.join(os.homedir(), '.customer-agent-synthetic-stack');
export const PRODUCTION_STACK_ROOT = '/srv/customer-agent/stack';
export const WSL_TEST_STACK_ROOT = '/srv/customer-agent/test-stack';

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  // A new root below a macOS alias such as /tmp must keep the same path and ports after mkdir.
  let base = resolved;
  while (!existsSync(base) && path.dirname(base) !== base) base = path.dirname(base);
  return path.join(realpathSync.native(base), path.relative(base, resolved));
}

export const STACK_ROOT = canonicalPath(process.env.CUSTOMER_AGENT_STACK_ROOT
  ? path.resolve(process.env.CUSTOMER_AGENT_STACK_ROOT)
  : DEFAULT_STACK_ROOT);

export type StackEnvironment = 'synthetic-local' | 'wsl-test' | 'production';

export function stackEnvironmentForRoot(root: string): StackEnvironment {
  const canonical = canonicalPath(root);
  if (canonical === PRODUCTION_STACK_ROOT) return 'production';
  if (canonical === WSL_TEST_STACK_ROOT) return 'wsl-test';
  if (canonical.startsWith(`${path.dirname(PRODUCTION_STACK_ROOT)}${path.sep}`)) {
    throw new Error(`Unregistered stack root under the managed deployment tree: ${root}`);
  }
  return 'synthetic-local';
}

export function stackPortPairForRoot(root: string): { readonly api: number; readonly identity: number } {
  const environment = stackEnvironmentForRoot(root);
  if (environment === 'production') return RUNTIME_PORT_PAIRS.production;
  if (environment === 'wsl-test') return RUNTIME_PORT_PAIRS.wslTest;
  if (canonicalPath(root) === canonicalPath(DEFAULT_STACK_ROOT)) return RUNTIME_PORT_PAIRS.macSynthetic;
  const offset = stackPortOffset(root);
  return {
    api: RUNTIME_PORT_PAIRS.macSynthetic.api + offset,
    identity: RUNTIME_PORT_PAIRS.macSynthetic.identity + offset,
  };
}

/** Stable root-derived HTTP ports. PG sockets are already private per root. */
export function stackPortOffset(stackRoot: string): number {
  const canonicalRoot = canonicalPath(stackRoot);
  if (canonicalRoot === canonicalPath(DEFAULT_STACK_ROOT)) return 0;
  let hash = 0;
  for (const byte of Buffer.from(canonicalRoot, 'utf8')) hash = (hash * 31 + byte) % 1000;
  // Step by pairs to avoid overlap. The highest shifted port stays below PG_PORT.
  const span = Math.max(...Object.values(PREFERRED_PORTS)) - Math.min(...Object.values(PREFERRED_PORTS)) + 1;
  const candidates = Array.from({ length: 48 }, (_, index) => span * (index + 1))
    .filter((offset) => !isReservedSyntheticPort(RUNTIME_PORT_PAIRS.macSynthetic.api + offset)
      && !isReservedSyntheticPort(RUNTIME_PORT_PAIRS.macSynthetic.identity + offset));
  return candidates[hash % candidates.length]!;
}

export const PROFILE_FILE = path.join(STACK_ROOT, 'profile.json');
export const FEISHU_ENV_FILE = path.join(STACK_ROOT, 'feishu.env');
export const CONTENT_ENV_FILE = path.join(STACK_ROOT, 'content.env');
export const API_ENV_FILE = path.join(STACK_ROOT, 'api.env');

export type FeishuBindingRole = 'agent' | 'coach' | 'owner';
export type FeishuStackBinding = Readonly<{ openId: string; role: FeishuBindingRole }>;
export type FeishuStackConfig = Readonly<{
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  bindings: readonly FeishuStackBinding[];
}>;

const FEISHU_APP_ID_PATTERN = /^cli_[a-z0-9]{8,32}$/;
const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9]{6,64}$/;
const FEISHU_ROLES = new Set<FeishuBindingRole>(['agent', 'coach', 'owner']);

/** All stack env files reject duplicates so a second value cannot silently replace the first. */
export function parseEnvFile(contents: string, label: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) throw new Error(`${label}: invalid line`);
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (values.has(key)) throw new Error(`${label}: duplicate ${key}`);
    values.set(key, value);
  }
  return values;
}

export function parseFeishuEnvFile(contents: string): FeishuStackConfig {
  const values = parseEnvFile(contents, 'feishu.env');
  if (values.get('AUTH_MODE') !== 'feishu') throw new Error('feishu.env: AUTH_MODE must be feishu');
  const clientId = values.get('FEISHU_APP_ID') ?? '';
  const clientSecret = values.get('FEISHU_APP_SECRET') ?? '';
  const redirectUri = values.get('FEISHU_REDIRECT_URI') ?? '';
  if (!FEISHU_APP_ID_PATTERN.test(clientId)) throw new Error('feishu.env: FEISHU_APP_ID invalid');
  if (clientSecret.length < 16 || clientSecret.length > 128) throw new Error('feishu.env: FEISHU_APP_SECRET invalid');
  try {
    const url = new URL(redirectUri);
    if (url.protocol !== 'https:' || url.pathname !== '/v1/auth/callback' || url.search || url.hash
      || url.username || url.password) throw new Error('bad');
  } catch {
    throw new Error('feishu.env: FEISHU_REDIRECT_URI must be https://…/v1/auth/callback');
  }
  const bindings: FeishuStackBinding[] = [];
  const rawBindings = values.get('FEISHU_BINDINGS') ?? '';
  if (rawBindings.length > 0) {
    for (const part of rawBindings.split(',')) {
      const [openId, role] = part.split(':');
      if (!openId || !role || !FEISHU_OPEN_ID_PATTERN.test(openId)
        || !FEISHU_ROLES.has(role as FeishuBindingRole)) {
        throw new Error('feishu.env: FEISHU_BINDINGS must be ou_…:agent|coach|owner');
      }
      bindings.push(Object.freeze({ openId, role: role as FeishuBindingRole }));
    }
  }
  return Object.freeze({ clientId, clientSecret, redirectUri, bindings: Object.freeze(bindings) });
}

export function loadFeishuStackConfig(file = FEISHU_ENV_FILE): FeishuStackConfig | undefined {
  if (!existsSync(file)) return undefined;
  return parseFeishuEnvFile(readFileSync(file, 'utf8'));
}

/** Only an absent file permits synthetic content defaults. */
export type ContentStackConfig = Readonly<{
  databaseName?: string;
  intentTaxonomyVersion?: string;
  intentId?: string;
  reviewLeadSubject?: string;
  reviewManagerSubject?: string;
  reviewEvidenceId?: string;
}>;

/** Both profile and content.env feed CREATE DATABASE, which cannot bind the identifier. */
const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/u;

const CONTENT_ENV_KEYS: Readonly<Record<string, keyof ContentStackConfig>> = Object.freeze({
  DATABASE_NAME: 'databaseName',
  CONTENT_INTENT_TAXONOMY_VERSION: 'intentTaxonomyVersion',
  CONTENT_INTENT_ID: 'intentId',
  CONTENT_REVIEW_LEAD_SUBJECT: 'reviewLeadSubject',
  CONTENT_REVIEW_MANAGER_SUBJECT: 'reviewManagerSubject',
  CONTENT_REVIEW_EVIDENCE_ID: 'reviewEvidenceId',
});

export function parseContentEnvFile(contents: string): ContentStackConfig {
  const values = parseEnvFile(contents, 'content.env');
  const unknown = [...values.keys()].filter((key) => !(key in CONTENT_ENV_KEYS)).sort();
  // Typos must not fall back to synthetic defaults.
  if (unknown.length > 0) throw new Error(`content.env: unknown key ${unknown.join(', ')}`);

  type MutableContentStackConfig = { -readonly [K in keyof ContentStackConfig]: ContentStackConfig[K] };
  const config: MutableContentStackConfig = {};
  for (const [key, field] of Object.entries(CONTENT_ENV_KEYS)) {
    const value = values.get(key);
    if (value === undefined) continue;
    if (value.length === 0) throw new Error(`content.env: ${key} must not be empty`);
    config[field] = value;
  }
  if (config.databaseName !== undefined && !SQL_IDENTIFIER_PATTERN.test(config.databaseName)) {
    throw new Error('content.env: DATABASE_NAME must be a lower-case SQL identifier');
  }
  return Object.freeze(config);
}

export function loadContentStackConfig(file = CONTENT_ENV_FILE): ContentStackConfig | undefined {
  if (!existsSync(file)) return undefined;
  return parseContentEnvFile(readFileSync(file, 'utf8'));
}

/** Reject derived DSNs, paths and ports so a copied api.env cannot redirect a stack. */
export type ApiStackConfig = Readonly<Record<string, string>>;

const API_ENV_DERIVED_KEYS: readonly string[] = Object.freeze([
  'PATH',
  'CUSTOMER_AGENT_STACK_ROOT',
  'CUSTOMER_AGENT_API_HOST',
  'CUSTOMER_AGENT_API_PORT',
  'DATABASE_URL',
  'CONTENT_ADMIN_DATABASE_URL',
  'AUTH_DATABASE_URL',
  'CONTENT_REVIEW_DATABASE_URL',
  'CONTENT_WORKER_DATABASE_URL',
  'SYNTHETIC_IDENTITY_PROVIDER_ORIGIN',
  'CONTENT_OBJECT_STORE_DIR',
  // Only feishu.env may select Feishu.
  'AUTH_MODE',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'FEISHU_REDIRECT_URI',
  'FEISHU_BINDINGS',
  // macOS-specific trust store; another host must use its own.
  'NODE_EXTRA_CA_CERTS',
]);

const PROFILE_NAME_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;

export function parseApiEnvFile(contents: string): ApiStackConfig {
  const values = parseEnvFile(contents, 'api.env');
  if (values.has('CUSTOMER_AGENT_PILOT_IDENTITY_MODE')) {
    throw new Error('api.env: CUSTOMER_AGENT_PILOT_IDENTITY_MODE belongs to the launcher');
  }
  if (isMacBusinessPort(Number(values.get('CUSTOMER_AGENT_REVIEW_LOGIN_PORT')))) {
    throw new Error('api.env: reserved CUSTOMER_AGENT_REVIEW_LOGIN_PORT');
  }
  const derived = [...values.keys()].filter((key) => API_ENV_DERIVED_KEYS.includes(key)).sort();
  if (derived.length > 0) {
    throw new Error(
      `api.env: ${derived.join(', ')} is derived from the stack root; remove it so this stack resolves its own`,
    );
  }
  for (const [key, value] of values) {
    if (value.length === 0) throw new Error(`api.env: ${key} must not be empty`);
  }
  const profileName = values.get('CUSTOMER_AGENT_PROFILE');
  if (profileName !== undefined && !PROFILE_NAME_PATTERN.test(profileName)) {
    throw new Error('api.env: CUSTOMER_AGENT_PROFILE must be a lower-case profile name');
  }
  if (profileName !== undefined && !['formal-dev', 'test', 'production'].includes(profileName)) {
    throw new Error('api.env: CUSTOMER_AGENT_PROFILE is not available for this stack');
  }
  return Object.freeze(Object.fromEntries(values));
}

export function loadApiStackConfig(file = API_ENV_FILE): ApiStackConfig | undefined {
  if (!existsSync(file)) return undefined;
  return parseApiEnvFile(readFileSync(file, 'utf8'));
}

/** Reject conflicts across files regardless of merge order. */
export function mergeStackOverrides(
  content: Readonly<Record<string, string>>,
  api: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const both = Object.keys(api).filter((key) => key in content).sort();
  if (both.length > 0) throw new Error(`api.env and content.env both set ${both.join(', ')}`);
  return { ...content, ...api };
}

/** A named catalog must survive restart without an accidental demo import. */
export function shouldSeedSyntheticCatalog(
  argv: readonly string[],
  declaredDatabaseName: string | undefined,
): boolean {
  return !argv.includes('--no-seed') && declaredDatabaseName === undefined;
}

export const PID_DIRECTORY = path.join(STACK_ROOT, 'pids');
export const LOG_DIRECTORY = path.join(STACK_ROOT, 'logs');
export const DATA_DIRECTORY = path.join(STACK_ROOT, 'data');
export const OBJECT_STORE_DIRECTORY = path.join(STACK_ROOT, 'objects');
export const PG_DATA_DIRECTORY = path.join(DATA_DIRECTORY, 'pg15');
export const PG_SOCKET_DIRECTORY = path.join(DATA_DIRECTORY, 'pg15-socket');

export const DATABASE_NAME = 'customer_agent_synthetic';

/** Login roles, one per capability pool. Names must stay distinct per contract. */
export const DATABASE_ROLES = Object.freeze({
  runtime: 'stack_runtime',
  admin: 'stack_content_admin',
  auth: 'stack_backend_auth',
  review: 'stack_backend_review',
  worker: 'stack_backend_worker',
});

/** Occupied ports fail startup. The desktop uses the origins recorded in profile.json. */
export const PREFERRED_PORTS = Object.freeze({
  api: RUNTIME_PORT_PAIRS.macSynthetic.api,
  identity: RUNTIME_PORT_PAIRS.macSynthetic.identity,
});

export const PG_PORT = 43199;

/** Synthetic session identities seeded into `backend_identity.subject_bindings`. */
export const SYNTHETIC_IDENTITIES = Object.freeze([
  Object.freeze({ bindingId: 'synthetic_agent', userId: 'usr_synthetic_agent', role: 'agent', label: '客服坐席（合成）' }),
  Object.freeze({ bindingId: 'synthetic_coach', userId: 'usr_synthetic_coach', role: 'coach', label: '话术师 / 一审（合成）' }),
  Object.freeze({ bindingId: 'synthetic_quality', userId: 'usr_synthetic_quality', role: 'coach', label: '质检复核（合成）' }),
  Object.freeze({ bindingId: 'synthetic_owner', userId: 'usr_synthetic_owner', role: 'owner', label: '运营负责人 / 二审（合成）' }),
]);

/** Non-secret local HMAC material. These never leave this machine. */
export const LOCAL_SECRETS = Object.freeze({
  idempotencyKey: 'synthetic-stack-idempotency-material-000000000001',
  logHashKey: 'synthetic-stack-log-hash-material-00000000000002',
});

export type StackProfile = Readonly<{
  environment: StackEnvironment;
  createdAt: string;
  stackRoot: string;
  apiOrigin: string;
  identityOrigin: string;
  apiPort: number;
  identityPort: number;
  databaseName: string;
  pgPort: number;
  pgSocketDirectory: string;
  objectStoreDirectory: string;
  clientId: string;
} & ({ version: 1; identityMode?: never }
  | { version: 2; environment: 'synthetic-local'; identityMode: 'password' })>;

/** Shared database-source checks for profile resolution and API preflight. */
export function validateStackDatabaseConfig({ stackRoot, content, profile }: Readonly<{
  stackRoot: string;
  content: ContentStackConfig | undefined;
  profile: StackProfile | undefined;
}>): void {
  const environment = stackEnvironmentForRoot(stackRoot);
  if (environment !== 'synthetic-local' && content?.databaseName === undefined) {
    const label = environment === 'production' ? 'production' : 'test';
    throw new Error(`${label} stack requires content.env with DATABASE_NAME`);
  }
  if (environment === 'production' && content?.databaseName !== 'customer_agent_formal') {
    throw new Error('Production stack content.env must declare customer_agent_formal');
  }
  if (environment === 'wsl-test' && content?.databaseName === 'customer_agent_formal') {
    throw new Error('Test stack content.env must not declare customer_agent_formal');
  }
  if (profile && content?.databaseName !== undefined && content.databaseName !== profile.databaseName) {
    throw new Error(`Recorded profile database ${profile.databaseName} does not match content.env ${content.databaseName}`);
  }
  if (environment === 'production' && !profile) {
    throw new Error('Production stack profile is missing; provision or review profile.json before starting');
  }
}

/** Match Electron userData after app.setName. Resolve overrides at call time. */
export const DESKTOP_APP_NAME = '客服话术浮窗 Demo';

export type DesktopUserDataLocator = Readonly<{
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}>;

export function defaultDesktopUserDataDirectory(options: DesktopUserDataLocator = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const override = (env.CUSTOMER_AGENT_DESKTOP_USERDATA ?? '').trim();
  if (override.length > 0) {
    return path.resolve(override);
  }
  if (platform === 'win32') {
    const roaming = (env.APPDATA ?? '').trim() || path.join(home, 'AppData', 'Roaming');
    return path.join(roaming, DESKTOP_APP_NAME);
  }
  if (platform === 'linux') {
    const xdg = (env.XDG_CONFIG_HOME ?? '').trim();
    const configHome = xdg.length > 0 ? path.resolve(xdg) : path.join(home, '.config');
    return path.join(configHome, DESKTOP_APP_NAME);
  }
  return path.join(home, 'Library', 'Application Support', DESKTOP_APP_NAME);
}

export function desktopPackagedProfilePath(options: DesktopUserDataLocator = {}): string {
  return path.join(defaultDesktopUserDataDirectory(options), 'synthetic-stack.json');
}

export function writeDesktopPackagedProfile(
  profile: StackProfile,
  locator: DesktopUserDataLocator = {},
  intake?: boolean,
  accountOnly = false,
): string {
  const rootEnvironment = stackEnvironmentForRoot(profile.stackRoot);
  if (profile.environment !== rootEnvironment) {
    throw new Error('Stack profile environment does not match stack root');
  }
  if (profile.environment === 'production') {
    throw new Error('A production stack cannot write a synthetic desktop profile');
  }
  const packagedPath = desktopPackagedProfilePath(locator);
  const origins = syntheticDesktopOrigins(profile.apiOrigin, profile.identityOrigin);
  if (!origins || origins.apiOrigin !== `http://127.0.0.1:${String(profile.apiPort)}`
    || origins.identityOrigin !== `http://127.0.0.1:${String(profile.identityPort)}`) {
    throw new Error('Synthetic desktop profile requires two non-production loopback origins');
  }
  const existing = readPackagedProfileForWrite(packagedPath);
  if (existing !== undefined && existing.mode !== 'synthetic-local' && existing.mode !== 'synthetic-offline') {
    throw new Error(`Refusing to replace an existing ${existing.mode} desktop profile`);
  }
  const keepFaqV2 = intake ?? (existing?.mode === 'synthetic-local' && existing.contentIntake === 'faq-v2');
  mkdirSync(path.dirname(packagedPath), { recursive: true });
  const temporary = `${packagedPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({
    mode: 'synthetic-local',
    ...origins,
    ...(accountOnly ? { loginMode: 'account' } : {}),
    ...(keepFaqV2 ? { contentIntake: 'faq-v2' as const } : {}),
  }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, packagedPath);
  return packagedPath;
}

function readPackagedProfileForWrite(packagedPath: string):
  | { readonly mode: string; readonly contentIntake: unknown }
  | undefined {
  if (!existsSync(packagedPath)) return undefined;
  const stat = lstatSync(packagedPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing to replace a non-regular desktop profile');
  }
  const value: unknown = JSON.parse(readFileSync(packagedPath, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Refusing to replace an invalid desktop profile');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.mode !== 'string') {
    throw new Error('Refusing to replace an invalid desktop profile');
  }
  return { mode: record.mode, contentIntake: record.contentIntake };
}

export function ensureStackDirectories(): void {
  stackEnvironmentForRoot(STACK_ROOT);
  for (const directory of [
    STACK_ROOT, PID_DIRECTORY, LOG_DIRECTORY, DATA_DIRECTORY,
    OBJECT_STORE_DIRECTORY, PG_SOCKET_DIRECTORY,
  ]) {
    if (existsSync(directory)) {
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Stack path must be a private directory: ${directory}`);
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
}

function parseProfileUrl(value: string, file: string, field: 'apiOrigin' | 'identityOrigin'): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`Invalid stack profile: ${file}: ${field} must be a valid URL`);
  }
}

export function parseStackProfile(
  value: unknown,
  expectedRoot: string,
  file = '<memory>',
): StackProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid stack profile: ${file}: expected an object`);
  }
  const profile = value as Record<string, unknown>;
  if ((profile.version !== 1 && profile.version !== 2) || typeof profile.createdAt !== 'string'
    || typeof profile.apiOrigin !== 'string' || typeof profile.identityOrigin !== 'string'
    || typeof profile.stackRoot !== 'string' || typeof profile.databaseName !== 'string'
    || typeof profile.clientId !== 'string' || !Number.isSafeInteger(profile.apiPort)
    || !Number.isSafeInteger(profile.identityPort) || !Number.isSafeInteger(profile.pgPort)
    || typeof profile.pgSocketDirectory !== 'string'
    || typeof profile.objectStoreDirectory !== 'string') {
    throw new Error(`Invalid stack profile: ${file}: missing or malformed fields`);
  }

  const root = canonicalPath(expectedRoot);
  if (canonicalPath(profile.stackRoot) !== root) {
    throw new Error(`Invalid stack profile: ${file}: stack root mismatch`);
  }
  const environment = stackEnvironmentForRoot(root);
  const password = profile.version === 2;
  if (password
    ? process.platform !== 'darwin' || environment !== 'synthetic-local'
      || profile.environment !== environment || profile.identityMode !== 'password'
    : Object.hasOwn(profile, 'identityMode')) {
    throw new Error(`Invalid stack profile: ${file}: password identity requires a Mac synthetic-local version 2 profile`);
  }
  if (profile.environment !== undefined && profile.environment !== environment) {
    throw new Error(`Invalid stack profile: ${file}: environment does not match stack root`);
  }
  const ports = stackPortPairForRoot(root);
  if (profile.apiPort !== ports.api || profile.identityPort !== ports.identity) {
    throw new Error(`Invalid stack profile: ${file}: port pair does not match ${environment}`);
  }
  if (!SQL_IDENTIFIER_PATTERN.test(profile.databaseName)) {
    throw new Error(`Invalid stack profile: ${file}: database name is invalid`);
  }
  if (environment === 'production' && profile.databaseName !== 'customer_agent_formal') {
    throw new Error(`Invalid stack profile: ${file}: production must use customer_agent_formal`);
  }
  if (environment !== 'production' && profile.databaseName === 'customer_agent_formal') {
    throw new Error(`Invalid stack profile: ${file}: non-production stack uses the formal database`);
  }
  const expectedSocket = path.join(root, 'data', 'pg15-socket');
  const expectedObjects = path.join(root, 'objects');
  if (profile.pgPort !== PG_PORT
    || profile.pgSocketDirectory !== expectedSocket
    || profile.objectStoreDirectory !== expectedObjects) {
    throw new Error(`Invalid stack profile: ${file}: storage paths do not match stack root`);
  }
  const api = parseProfileUrl(profile.apiOrigin, file, 'apiOrigin');
  const identity = parseProfileUrl(profile.identityOrigin, file, 'identityOrigin');
  if (api.protocol !== 'http:' || identity.protocol !== 'http:'
    || api.hostname !== '127.0.0.1' || identity.hostname !== '127.0.0.1'
    || Number(api.port) !== profile.apiPort || Number(identity.port) !== profile.identityPort
    || api.username || api.password || api.pathname !== '/' || api.search || api.hash
    || identity.username || identity.password || identity.pathname !== '/' || identity.search || identity.hash) {
    throw new Error(`Invalid stack profile: ${file}: origins do not match profile ports`);
  }
  return Object.freeze<StackProfile>({
    ...(password ? { version: 2, environment: 'synthetic-local', identityMode: 'password' }
      : { version: 1, environment }),
    createdAt: profile.createdAt,
    stackRoot: root,
    apiOrigin: api.origin,
    identityOrigin: identity.origin,
    apiPort: profile.apiPort,
    identityPort: profile.identityPort,
    databaseName: profile.databaseName,
    pgPort: profile.pgPort,
    pgSocketDirectory: profile.pgSocketDirectory,
    objectStoreDirectory: profile.objectStoreDirectory,
    clientId: profile.clientId,
  });
}

export function readProfile(file = PROFILE_FILE): StackProfile | undefined {
  if (!existsSync(file)) return undefined;
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Synthetic stack profile is not a regular file: ${file}`);
  }
  try {
    return parseStackProfile(JSON.parse(readFileSync(file, 'utf8')), STACK_ROOT, file);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid stack profile: ${file}: malformed JSON`);
    }
    throw error;
  }
}

export function writeProfile(profile: StackProfile): void {
  const validated = parseStackProfile(profile, STACK_ROOT, PROFILE_FILE);
  ensureStackDirectories();
  const temporary = `${PROFILE_FILE}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, PROFILE_FILE);
}

/** Reviewers override the Feishu owner. Equal subjects need no manager override. */
function contentOverrides(
  content: ContentStackConfig | undefined,
  feishu: FeishuStackConfig | undefined,
): Readonly<Record<string, string>> {
  const owner = feishu?.bindings.find((binding) => binding.role === 'owner')?.openId;
  const lead = content?.reviewLeadSubject ?? owner ?? 'synthetic_coach';
  const manager = content?.reviewManagerSubject ?? owner ?? 'synthetic_owner';
  const overrides: Record<string, string> = {
    CONTENT_INTENT_TAXONOMY_VERSION: content?.intentTaxonomyVersion ?? 'itax_synthetic_stack_v1',
    CONTENT_INTENT_ID: content?.intentId ?? 'intent_synthetic_stack_shipping',
    CONTENT_REVIEW_LEAD_SUBJECT: lead,
    CONTENT_REVIEW_EVIDENCE_ID: content?.reviewEvidenceId ?? 'EVD-STACK-REVIEW-001',
  };
  if (manager !== lead) overrides.CONTENT_REVIEW_MANAGER_SUBJECT = manager;
  return overrides;
}

/** Compose loaded stack inputs for API and worker startup without starting services. */
export function stackApiEnvironment({ profile, content, feishu, apiConfig }: Readonly<{
  profile: StackProfile;
  content: ContentStackConfig | undefined;
  feishu: FeishuStackConfig | undefined;
  apiConfig: ApiStackConfig | undefined;
}>): NodeJS.ProcessEnv {
  validateStackDatabaseConfig({ stackRoot: profile.stackRoot, content, profile });
  const overrides = mergeStackOverrides(contentOverrides(content, feishu), apiConfig ?? {});
  return apiEnvironment(profile, overrides, feishu);
}

/** Environment for the API and worker processes. Secrets stay process-local. */
export function apiEnvironment(
  profile: StackProfile,
  overrides: Readonly<Record<string, string>> = {},
  feishu: FeishuStackConfig | undefined = undefined,
): NodeJS.ProcessEnv {
  const socket = new URLSearchParams({ host: profile.pgSocketDirectory, port: String(profile.pgPort) });
  const connection = (role: string) => `postgresql://${role}@localhost/${profile.databaseName}?${socket.toString()}`;
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    CUSTOMER_AGENT_PROFILE: 'formal-dev',
    AUTH_MODE: feishu ? 'feishu' : 'mock',
    AUTH_SESSION_MODE: 'product',
    CUSTOMER_AGENT_API_HOST: '127.0.0.1',
    CUSTOMER_AGENT_API_PORT: String(profile.apiPort),
    CUSTOMER_AGENT_BUILD_VERSION: 'synthetic-macos-stack',
    DATABASE_URL: connection(DATABASE_ROLES.runtime),
    CONTENT_ADMIN_DATABASE_URL: connection(DATABASE_ROLES.admin),
    AUTH_DATABASE_URL: connection(DATABASE_ROLES.auth),
    CONTENT_REVIEW_DATABASE_URL: connection(DATABASE_ROLES.review),
    CONTENT_WORKER_DATABASE_URL: connection(DATABASE_ROLES.worker),
    // The formal catalog never receives intake HTTP pools. A test database does.
    ...(profile.databaseName === 'customer_agent_formal' ? {} : {
      INTAKE_BUSINESS_DATABASE_URL: connection('stack_intake_business'),
      INTAKE_USAGE_DATABASE_URL: connection('stack_intake_usage'),
      INTAKE_WORKER_DATABASE_URL: connection('stack_intake_worker'),
    }),
    SYNTHETIC_IDENTITY_PROVIDER_ORIGIN: profile.identityOrigin,
    CONTENT_OBJECT_STORE_DIR: profile.objectStoreDirectory,
    IDEMPOTENCY_HMAC_KEYS: JSON.stringify({ 'hmac-idempotency-v1': LOCAL_SECRETS.idempotencyKey }),
    IDEMPOTENCY_HMAC_CURRENT_VERSION: 'hmac-idempotency-v1',
    LOG_HASH_KEY: LOCAL_SECRETS.logHashKey,
    LOG_HASH_KEY_VERSION: 'hmac-log-v1',
    DB_CONNECTION_TIMEOUT_MS: '2000',
    DB_READINESS_TIMEOUT_MS: '3000',
    // Homebrew Node 24 does not trust Feishu's DigiCert chain unless we point at the macOS CA bundle.
    ...(existsSync('/etc/ssl/cert.pem') ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? '/etc/ssl/cert.pem' } : {}),
  };
  if (feishu) {
    environment.FEISHU_APP_ID = feishu.clientId;
    environment.FEISHU_APP_SECRET = feishu.clientSecret;
    environment.FEISHU_REDIRECT_URI = feishu.redirectUri;
  }
  return { ...environment, ...overrides, CUSTOMER_AGENT_STACK_ROOT: profile.stackRoot };
}

export function pgEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, PGCONNECT_TIMEOUT: '5' };
  for (const key of [
    'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD',
    'PGPASSFILE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS',
  ]) delete environment[key];
  return environment;
}
