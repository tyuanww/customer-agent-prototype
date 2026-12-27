#!/usr/bin/env node
/** Only --existing-database skips both bootstrap and seeding. */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWorkerProbe, workerTarget } from '../../apps/api/src/content-worker-readiness.ts';
import { catalogReferences } from '../../apps/desktop/src/shared/synthetic-catalog.ts';
import { SYNTHETIC_SCRIPT_IDS } from './content.ts';
import { bootstrapDatabase, seedFeishuBindings } from './bootstrap.ts';
import { bindMenokinTestIdentities } from './menokin-test-binding.ts';
import {
  DATABASE_NAME, DATABASE_ROLES, LOG_DIRECTORY, OBJECT_STORE_DIRECTORY, PG_DATA_DIRECTORY, PG_PORT, PG_SOCKET_DIRECTORY, PID_DIRECTORY,
  PROFILE_FILE, STACK_ROOT, SYNTHETIC_IDENTITIES, ensureStackDirectories,
  loadApiStackConfig, loadContentStackConfig, loadFeishuStackConfig,
  readProfile, shouldSeedSyntheticCatalog, stackEnvironmentForRoot, stackPortPairForRoot,
  stackApiEnvironment, validateStackDatabaseConfig, writeDesktopPackagedProfile, writeProfile,
} from './profile.ts';
import type { ApiStackConfig, ContentStackConfig, FeishuStackConfig, StackProfile } from './profile.ts';
import {
  SyntheticCluster, clusterVersionText, ensureDatabase, ensureLoginRoles, writeClusterMarker,
} from './postgres.ts';
import {
  forgetProcess, isOwnedProcessLive, portInUse, processCommandLine, readProcess, recordProcess, requireMacListener, stopProcess, waitForHttp,
} from './process.ts';
import { loginAs, seedContentIfMissing } from './seed.ts';
import { anomalyStatus, revokeSessions, suspendSource } from './anomaly.ts';
import { requirePilotAccounts } from './password-identity-routes.ts';
import { passwordTarget } from './seat-binding-lookup.ts';
import { identityProcessEnvironment } from './identity-admission.ts';
import { verifyAppliedDatabaseMigrations } from '../../packages/database/dist/index.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const isMac = process.platform === 'darwin';
const isLocalMac = () => isMac && stackEnvironmentForRoot(STACK_ROOT) === 'synthetic-local';
const FOREGROUND_PROCESS_NAME = 'stack-foreground';
const PILOT_API = 'apps/api/dist/stack-api-main.js';
const REGISTERED_IDENTITY = '/scripts/synthetic-stack/password-identity-server.ts --registered-only ';
const STACK_LOCK_FLAGS = 0x20 /* Darwin O_EXLOCK */ | constants.O_DIRECTORY | constants.O_NOFOLLOW;
let stackLock: FileHandle | undefined;

async function unlockStack(): Promise<void> {
  const lock = stackLock;
  stackLock = undefined;
  await lock?.close();
}

function log(message: string): void {
  console.info(`[stack] ${message}`);
}

function fail(message: string): never {
  throw new Error(message);
}

type ProcessLaunchMode = 'detached' | 'foreground';
type StartMode = ProcessLaunchMode | 'preflight';
type DatabaseStartMode = 'prepare' | 'existing-database';

type SpawnedProcess = Readonly<{
  name: string;
  pid: number;
  exited: Promise<string>;
}>;

type StartProcessesResult = Readonly<{
  messages: readonly string[];
  children: readonly SpawnedProcess[];
  ready: Record<string, unknown>;
}>;

function spawnLogged(
  name: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  mode: ProcessLaunchMode,
  runtimeRoot: string,
): SpawnedProcess {
  ensureStackDirectories();
  const out = openSync(path.join(LOG_DIRECTORY, `${name}.log`), 'a');
  try {
    const child = spawn(process.execPath, args, {
      cwd: runtimeRoot,
      env: environment,
      stdio: ['ignore', out, out],
      detached: mode === 'detached',
    });
    if (child.pid === undefined) fail(`${name}: spawn produced no pid`);
    const exited = new Promise<string>(resolve => {
      child.once('error', error => {
        log(`${name} process error: ${error.message}`);
        resolve(`error: ${error.message}`);
      });
      child.once('exit', (code, signal) => resolve(`code=${String(code)} signal=${String(signal)}`));
    });
    if (mode === 'detached') child.unref();
    try {
      recordProcess(name, child.pid, `${process.execPath} ${args.join(' ')}`);
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    }
    return Object.freeze({ name, pid: child.pid, exited });
  } finally {
    closeSync(out);
  }
}

async function responseObject(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected a JSON object');
  return value as Record<string, unknown>;
}

async function readJson(url: string): Promise<Record<string, unknown>> {
  return responseObject(await fetch(url, { signal: AbortSignal.timeout(3_000), redirect: 'error' }));
}

function requireDist(runtimeRoot: string): void {
  for (const relative of ['apps/api/dist/main.js', 'apps/api/dist/content-worker-main.js']) {
    const entry = path.join(runtimeRoot, relative);
    if (!existsSync(entry)) {
      fail(`Missing ${relative}. Run: pnpm build:services`);
    }
  }
}

/** Pin all child entries to the same immutable release. */
function resolveRuntimeRoot(requested: string | undefined): string {
  if (requested === undefined) return repositoryRoot;
  const root = realpathSync(requested);
  if (!lstatSync(root).isDirectory()) fail('Runtime release must be a directory');
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith('GIT_')) delete environment[key];
  }
  Object.assign(environment, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: root,
  });
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', env: environment, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const sha = git('rev-parse', '--verify', 'HEAD^{commit}');
  if (!/^[0-9a-f]{40}$/u.test(sha) || path.basename(root) !== sha
    || realpathSync(git('rev-parse', '--show-toplevel')) !== root) {
    fail('Runtime release directory must match its full Git SHA');
  }
  if (git('status', '--porcelain=v1', '--untracked-files=all').length > 0) fail('Runtime release must be clean');
  for (const relative of [
    'apps/api/dist/main.js', 'apps/api/dist/content-worker-main.js',
    'scripts/synthetic-stack/identity-provider.ts', 'scripts/synthetic-stack/password-identity-server.ts',
  ]) {
    const entry = path.join(root, relative);
    if (!existsSync(entry) || !lstatSync(entry).isFile() || realpathSync(entry) !== entry) {
      fail(`Runtime release entry must be a regular file inside the release: ${relative}`);
    }
  }
  const pending = [path.join(root, 'apps/api')];
  const visited = new Set<string>();
  for (const directory of pending) {
    if (visited.has(directory)) continue;
    visited.add(directory);
    const metadata: unknown = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (metadata === null || typeof metadata !== 'object') fail('Runtime package metadata is invalid');
    if (!('dependencies' in metadata)) continue;
    const dependencies = metadata.dependencies;
    if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) fail('Runtime dependencies are invalid');
    const require = createRequire(path.join(directory, 'package.json'));
    for (const name of Object.keys(dependencies)) {
      if (!name.startsWith('@customer-agent/')) continue;
      if (!/^@customer-agent\/[a-z0-9][a-z0-9-]*$/u.test(name)) fail('Runtime workspace dependency name is invalid');
      const target = path.join(root, 'packages', name.slice('@customer-agent/'.length));
      const searchRoot = require.resolve.paths(name)?.find((entry) => existsSync(path.join(entry, name)));
      if (!searchRoot || !existsSync(target) || realpathSync(target) !== target
        || realpathSync(path.join(searchRoot, name)) !== target) {
        fail(`Runtime workspace dependency escapes its release: ${name}`);
      }
      pending.push(target);
    }
  }
  log(`runtime release: ${root} (Git ${sha})`);
  return root;
}

async function checkServicePort(port: number, name: 'api' | 'identity', live: readonly string[]): Promise<void> {
  if (live.includes(name)) return requireMacListener(name, port);
  if (await portInUse(port)) {
    const environment = stackEnvironmentForRoot(STACK_ROOT);
    const recovery = environment === 'synthetic-local'
      ? ' Stop the process using it, or point CUSTOMER_AGENT_STACK_ROOT at a different path, which shifts both ports.'
      : ' Stop the process registered for this environment; managed test and production ports must not be shifted.';
    fail(
      `Port ${String(port)} (${name}, ${environment}) is already in use.${recovery}`,
    );
  }
}

function newProfile(content: ContentStackConfig | undefined): StackProfile {
  const { api: apiPort, identity: identityPort } = stackPortPairForRoot(STACK_ROOT);
  return Object.freeze({
    version: 1,
    environment: stackEnvironmentForRoot(STACK_ROOT),
    createdAt: new Date().toISOString(),
    stackRoot: path.dirname(PROFILE_FILE),
    apiOrigin: `http://127.0.0.1:${String(apiPort)}`,
    identityOrigin: `http://127.0.0.1:${String(identityPort)}`,
    apiPort,
    identityPort,
    databaseName: content?.databaseName ?? DATABASE_NAME,
    pgPort: PG_PORT,
    pgSocketDirectory: PG_SOCKET_DIRECTORY,
    objectStoreDirectory: OBJECT_STORE_DIRECTORY,
    clientId: 'desk_synthetic_stack_client',
  });
}

function liveProcessNames(): readonly string[] {
  return ['identity', 'api', 'worker'].filter((name) => {
    const record = readProcess(name);
    return record !== undefined && isOwnedProcessLive(record);
  });
}

function foregroundSupervisorLive(): boolean {
  const record = readProcess(FOREGROUND_PROCESS_NAME);
  if (record === undefined) return false;
  if (isOwnedProcessLive(record)) return true;
  forgetProcess(FOREGROUND_PROCESS_NAME);
  return false;
}

function claimForegroundSupervisor(): void {
  if (foregroundSupervisorLive()) fail('foreground supervisor is already running');
  const command = processCommandLine(process.pid)
    ?? [process.execPath, ...process.argv.slice(1)].join(' ');
  recordProcess(FOREGROUND_PROCESS_NAME, process.pid, command);
}

function desktopIntake(config: ApiStackConfig | undefined): boolean {
  const mode = config?.CUSTOMER_AGENT_QUERY_MODE;
  if (mode === 'intake-compat' || (mode === undefined && config?.CUSTOMER_AGENT_PROFILE === 'production')) return true;
  if (mode === 'unified' || mode === undefined) return false;
  fail('Invalid API query mode');
}

function checkIdentityCommand(runtimeRoot: string, args: string[]): void {
  const command = readProcess('identity')?.command;
  if (!command?.startsWith(`${process.execPath} ${runtimeRoot}${path.sep}`)) fail('Existing identity belongs to another runtime release');
  if (command !== `${process.execPath} ${args.join(' ')}`) fail('Changing the identity service requires stopping the existing stack');
}

async function localWorkerTarget(profile: StackProfile, identity?: string): Promise<string | undefined> {
  if (!isMac || profile.environment !== 'synthetic-local') return;
  const cluster = new SyntheticCluster();
  if (cluster.state() !== 'running') fail('Worker database unavailable');
  const client = cluster.connect(profile.databaseName, undefined, 3_000);
  try {
    await client.connect();
    if (identity && await passwordTarget(client, cluster.data) !== identity) fail('Identity database changed during startup');
    const target = await workerTarget(client, { data: cluster.data, login: DATABASE_ROLES.worker });
    if (identity) {
      try {
        const { verifyObjectStore } = await import('../ops/backup-set.mjs');
        await verifyObjectStore(client, profile);
      } catch {
        fail('Pilot object store is missing, invalid or does not match the database');
      }
    }
    return target;
  } finally { await client.end(); }
}

async function checkIdentity(profile: StackProfile): Promise<string | undefined> {
  if (!isMac) return;
  requireMacListener('identity', profile.identityPort);
  const record = readProcess('identity');
  if (!record?.command || processCommandLine(record.pid) !== record.command) fail('Cannot verify identity command');
  const marker = record.command.lastIndexOf(REGISTERED_IDENTITY);
  if (marker === -1) return;
  const response = await fetch(`${profile.identityOrigin}/ready`, {
    redirect: 'error', signal: AbortSignal.timeout(6_000),
  }).catch(() => null);
  if (response?.status !== 204 || readProcess('identity')?.pid !== record.pid) fail('Password identity not ready');
  requireMacListener('identity', profile.identityPort);
  const [target] = record.command.slice(marker + REGISTERED_IDENTITY.length).split(' ');
  const api = readProcess('api');
  if (api && isOwnedProcessLive(api)) {
    const command = record.command.slice(0, marker) + '/' + PILOT_API + ' ' + target;
    if (api.command !== command || processCommandLine(api.pid) !== command) {
      fail('API database target differs from password identity. Stop the stack and restart with the same release');
    }
  }
  return target;
}

async function checkWorker(target: string | undefined, starting: boolean): Promise<void> {
  if (!target) return;
  const record = readProcess('worker');
  if (!record || !isOwnedProcessLive(record)
    || !record.command?.endsWith(`/content-worker-main.js --stack-probe ${target}`)) fail('Worker unavailable or target changed');
  await verifyWorkerProbe(PID_DIRECTORY, record.pid, target, starting);
  if (readProcess('worker')?.pid !== record.pid || !isOwnedProcessLive(record)) fail('Worker changed during startup');
}

async function startProcesses(
  profile: StackProfile,
  content: ContentStackConfig | undefined,
  mode: StartMode,
  runtimeRoot: string,
  settings: { identityArgs: string[]; apiArgs: string[]; target: string | undefined; feishu: FeishuStackConfig | undefined; apiConfig: ApiStackConfig | undefined; intake: boolean },
): Promise<StartProcessesResult> {
  const { identityArgs, target, feishu, apiConfig, intake } = settings;
  if (target && !existsSync(path.join(runtimeRoot, 'apps/api/dist/content-worker-readiness.js'))) {
    fail('Runtime lacks Mac worker readiness support');
  }
  const messages: string[] = [];
  const live = new Set(liveProcessNames());
  const spawned: SpawnedProcess[] = [];
  async function checkApi() {
    const ready = await waitReady(profile.apiOrigin, profile.environment === 'production' ? undefined : intake, mode === 'preflight' ? 3_000 : undefined);
    requireMacListener('api', profile.apiPort);
    return ready;
  }
  async function verifiedReady(): Promise<StartProcessesResult> {
    const ready = await checkApi();
    await checkWorker(target, spawned.some(child => child.name === 'worker'));
    await checkIdentity(profile);
    return { messages, children: mode === 'foreground' ? spawned : [], ready };
  }
  if (runtimeRoot !== repositoryRoot) {
    for (const name of live) {
      const command = readProcess(name)?.command;
      if (!command?.startsWith(`${process.execPath} ${runtimeRoot}${path.sep}`)) {
        fail(`Existing ${name} process belongs to another runtime release; stop it before changing releases`);
      }
    }
  }
  const delegated = mode === 'detached' && foregroundSupervisorLive();
  if (live.has('identity')) checkIdentityCommand(runtimeRoot, identityArgs);
  if (delegated && !live.has('identity')) fail('Foreground identity is unavailable');
  if (delegated) {
    messages.push('foreground supervisor already running; leaving child ownership to systemd');
    for (const name of ['identity', 'api', 'worker']) {
      messages.push(live.has(name) ? `${name} already running` : `${name} restart delegated to systemd`);
    }
    return verifiedReady();
  }
  if (mode === 'foreground' && live.size > 0) {
    fail(`foreground start cannot adopt existing processes: ${[...live].sort().join(', ')}`);
  }
  const environment = stackApiEnvironment({ profile, content, feishu, apiConfig });
  const commands = {
    identity: identityArgs,
    api: settings.apiArgs,
    worker: [path.join(runtimeRoot, 'apps/api/dist/content-worker-main.js'), ...(target ? ['--stack-probe', target] : [])],
  };
  if (mode === 'preflight') {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { parseApiRuntimeConfig, parseApiPrivateBootstrapConfig } from './apps/api/dist/runtime-config.js';
      parseApiRuntimeConfig(process.env);
      parseApiPrivateBootstrapConfig(process.env);
    `], { cwd: runtimeRoot, env: environment, stdio: 'ignore', timeout: 5000 });
    const result = await verifiedReady();
    for (const [name, args] of Object.entries(commands)) {
      const child = readProcess(name);
      if (!child || processCommandLine(child.pid) !== child.command
        || child.command !== [process.execPath, ...args].join(' ')) fail('Wrong restart target: ' + name);
    }
    return result;
  }
  const start = (name: keyof typeof commands, env: NodeJS.ProcessEnv) => {
    if (live.has(name)) {
      messages.push(`${name} already running`);
      return;
    }
    const child = spawnLogged(name, commands[name], env, mode, runtimeRoot);
    spawned.push(child);
    messages.push(`${name} pid ${child.pid}`);
  };

  try {
    start('identity', identityProcessEnvironment(process.env, STACK_ROOT));
    await waitForHttp(`${profile.identityOrigin}/health`, { timeoutMs: 15_000 });
    if (identityArgs.includes('--registered-only')) await checkIdentity(profile);
    if (feishu) messages.push(`feishu: ${feishu.clientId} → ${feishu.redirectUri}`);
    if (apiConfig) messages.push(`api.env: ${Object.keys(apiConfig).sort().join(', ')}`);

    start('api', environment);
    await waitForHttp(`${profile.apiOrigin}/health`);

    if (target && !live.has('worker')) {
      await checkApi();
      await checkIdentity(profile);
    }
    start('worker', environment);
    return await verifiedReady();
  } catch (error) {
    await stopSpawned(spawned);
    throw error;
  }
}

async function stopSpawned(children: readonly SpawnedProcess[]) {
  for (const { name, pid } of [...children].reverse()) {
    if (readProcess(name)?.pid !== pid) continue;
    log(await stopProcess(name).catch((error: unknown) => `${name}: cleanup failed (${String(error)})`));
  }
}

async function superviseForegroundProcesses(children: readonly SpawnedProcess[]): Promise<never> {
  const relock = stackLock !== undefined;
  if (relock) await unlockStack();
  log('Foreground supervisor is active; an unexpected child exit will fail this service.');
  const { name, detail } = await Promise.race(children.map(async child => ({
    name: child.name, detail: await child.exited,
  })));
  // A concurrent stop may need this supervisor to reap its children before unlocking.
  if (relock) stackLock = await open(STACK_ROOT, STACK_LOCK_FLAGS);
  log(`foreground child ${name} exited (${detail}); stopping the remaining stack`);
  await stopSpawned(children);
  throw new Error(`foreground child ${name} exited unexpectedly`);
}

async function waitReady(apiOrigin: string, intake: boolean | undefined, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    let stale = false;
    try {
      const response = await fetch(`${apiOrigin}/ready`, { signal: AbortSignal.timeout(3_000), redirect: 'error' });
      const body = await responseObject(response);
      stale = intake !== undefined && response.headers.get('x-customer-agent-query-mode') !== (intake ? 'intake-compat' : 'unified');
      last = JSON.stringify(body);
      const checks = body.checks;
      if (!stale && response.ok && body.status === 'ready' && checks !== null
        && typeof checks === 'object' && !Array.isArray(checks) && Object.keys(checks).length
        && Object.values(checks).every((value) => value === 'ok')) return body;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (stale) fail('API query mode differs from configuration; stop the stack before changing modes');
    await new Promise((resolve) => { setTimeout(resolve, 500); });
  }
  fail(`API never became ready: ${last}`);
}

async function verifySearch(apiOrigin: string): Promise<readonly string[]> {
  const token = await loginAs(apiOrigin, 'synthetic_agent');
  const cases: readonly (readonly [string, 'category' | 'sku' | null, string | null, string])[] = [
    ['什么时候发货', null, null, 'storewide presale'],
    ['洁面怎么用', 'category', 'cat_cleanser', 'category scope'],
    ['澄芽氨基酸洁面怎么用', 'sku', 'sku_chengyajiemian', 'sku scope'],
  ];
  const hits: string[] = [];
  for (const [queryText, productContextType, productContextRef, label] of cases) {
    const response = await fetch(`${apiOrigin}/v1/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query_id: crypto.randomUUID(),
        parent_query_id: null,
        interaction_reason: 'original',
        query_text: queryText,
        collection_mode: 'synthetic',
        detected_platform: 'qianniu',
        platform: 'qianniu',
        platform_source: 'manual',
        product_context_type: productContextType,
        product_context_ref: productContextRef,
        top_k: 3,
      }),
    });
    const body = await responseObject(response);
    if (response.status !== 200 || body.hit_status !== 'hit') {
      fail(`search self-check failed for ${label} (${queryText}): HTTP ${String(response.status)} ${JSON.stringify(body)}`);
    }
    hits.push(`${label}: ${String((Array.isArray(body.candidates) ? body.candidates.length : 0))} candidates`);
  }
  return Object.freeze(hits);
}

function startSettings() {
  return {
    apiConfig: loadApiStackConfig(), content: loadContentStackConfig(),
    feishu: loadFeishuStackConfig(), existingProfile: readProfile(),
  };
}

async function runStart(mode: StartMode, databaseMode: DatabaseStartMode, runtimeRoot: string,
  passwordIdentity: boolean, settings: ReturnType<typeof startSettings>): Promise<void> {
  requireDist(runtimeRoot);
  const { apiConfig, content, feishu, existingProfile } = settings;
  const existing = databaseMode === 'existing-database';
  const noSeed = existing || !shouldSeedSyntheticCatalog(process.argv, content?.databaseName);
  const skipReason = existing ? '--existing-database'
    : process.argv.includes('--no-seed') ? '--no-seed' : 'content.env names its own database';
  if (existing && !existingProfile) fail(`no profile at ${PROFILE_FILE}; existing-database requires a provisioned stack`);
  validateStackDatabaseConfig({ stackRoot: STACK_ROOT, content, profile: existingProfile });
  const profile = existingProfile ?? newProfile(content);
  if (!noSeed && isMac && profile.databaseName !== DATABASE_NAME) {
    fail('Refusing to seed a named database. Use start --existing-database');
  }
  const live = existingProfile ? liveProcessNames() : [];
  await checkServicePort(profile.apiPort, 'api', live);
  await checkServicePort(profile.identityPort, 'identity', live);
  if (mode === 'preflight' && (live.length !== 3 || foregroundSupervisorLive())) {
    fail('Existing restart requires a running detached Mac password stack');
  }
  const intake = desktopIntake(apiConfig);
  if (passwordIdentity) {
    if (feishu || apiConfig?.CUSTOMER_AGENT_REVIEW_LOGIN_PORT || (apiConfig?.AUTH_SESSION_MODE ?? 'product') !== 'product') {
      fail('Pilot requires local product sessions without Feishu or review login');
    }
    if (Object.keys(apiConfig ?? {}).some(key => /^INTAKE_.*_DATABASE_URL$/u.test(key))) {
      fail('Pilot intake connections must use the stack database');
    }
    requirePilotAccounts(path.join(STACK_ROOT, 'password-accounts.json'));
  }
  const pinIdentity = passwordIdentity && isMac;
  const apiEntry = path.join(runtimeRoot, pinIdentity ? PILOT_API : 'apps/api/dist/main.js');
  if (pinIdentity && (apiConfig?.CUSTOMER_AGENT_PROFILE === 'production'
    || !lstatSync(apiEntry, { throwIfNoEntry: false })?.isFile() || realpathSync(apiEntry) !== apiEntry)) {
    fail('Mac pilot requires a local build with API database target verification');
  }
  const identityArgs = (target = profile.databaseName) => [
    path.join(runtimeRoot, 'scripts/synthetic-stack', passwordIdentity || feishu ? 'password-identity-server.ts' : 'identity-provider.ts'),
    ...(passwordIdentity ? ['--registered-only', target] : []), String(profile.identityPort),
  ];
  if (live.includes('identity') && !pinIdentity) checkIdentityCommand(runtimeRoot, identityArgs());
  if (passwordIdentity && live.length && !live.includes('identity')) fail('Stop the partial stack before enabling pilot identity');
  if (!existing && live.includes('api') && profile.environment !== 'production') {
    await waitReady(profile.apiOrigin, intake, 3_000);
  }
  if (!existing) writeProfile(profile);
  log(`stack root: ${profile.stackRoot}`);
  log(`api origin: ${profile.apiOrigin}  identity origin: ${profile.identityOrigin}`);
  if (!existing && profile.environment !== 'production') {
    const packagedProfilePath = writeDesktopPackagedProfile(profile, {}, intake);
    log(`packaged desktop profile: ${packagedProfilePath}`);
  }

  const cluster = new SyntheticCluster();
  if (existing) {
    const marker = path.join(cluster.data, 'SYNTHETIC-STACK-MARKER');
    if (cluster.state() === 'absent' || !lstatSync(marker, { throwIfNoEntry: false })?.isFile()
      || !readFileSync(marker, 'utf8').startsWith('This PostgreSQL 15 cluster belongs to scripts/synthetic-stack.\n')) {
      fail('existing-database requires an existing stack-owned PostgreSQL cluster');
    }
  }
  let rollbackDatabase: (() => Promise<void>) | undefined;
  let processes: StartProcessesResult;
  try {
    if (existing && (stackLock || mode === 'preflight')) {
      const canStart = !live.length && (mode === 'foreground' || (mode === 'detached' && !foregroundSupervisorLive()));
      await cluster.ensureExistingRunning(canStart ? stop => { rollbackDatabase = stop; } : undefined);
      if (mode === 'preflight') cluster.checkSettings();
    } else cluster.ensureRunning(!existing);
    if (!existing) writeClusterMarker();
    log(`postgres: running (version ${clusterVersionText()}, socket ${cluster.socket})`);

    if (!existing) log(await ensureDatabase(cluster, profile.databaseName));

    const database = cluster.connect(profile.databaseName);
    let identity: string | undefined;
    await database.connect();
    try {
      if (existing) {
        const report = await verifyAppliedDatabaseMigrations(database);
        if (pinIdentity) identity = await passwordTarget(database, cluster.data);
        const manifest: unknown = JSON.parse(readFileSync(
          path.join(runtimeRoot, 'packages/database/migrations/manifest.generated.json'), 'utf8'));
        if (manifest === null || typeof manifest !== 'object' || !('migrations' in manifest)
          || !Array.isArray(manifest.migrations) || manifest.migrations.length < 1
          || manifest.migrations.some((row: unknown, index: number) => row === null || typeof row !== 'object'
            || !('position' in row) || row.position !== index + 1)) {
          fail('Runtime release migration manifest is invalid');
        }
        if (report.migrationCount < manifest.migrations.length) {
          fail(`Runtime release requires ${String(manifest.migrations.length)} migrations; applied database has ${String(report.migrationCount)}`);
        }
        log(`applied database prefix: ${String(report.migrationCount)} (${report.status})`);
      } else {
        for (const step of await bootstrapDatabase(database, { syntheticReferenceData: !noSeed })) log(step);
        if (feishu) log(await seedFeishuBindings(database, feishu.bindings));
        if (profile.databaseName !== 'customer_agent_formal' && (!noSeed || !isMac)) {
          log(await bindMenokinTestIdentities(database, profile.databaseName));
        }
      }
    } finally { await database.end(); }

    if (!existing) log(await ensureLoginRoles(cluster, profile.databaseName));

    const target = await localWorkerTarget(profile, identity);
    processes = await startProcesses(profile, content, mode, runtimeRoot,
      { identityArgs: identityArgs(identity), apiArgs: identity ? [apiEntry, identity] : [apiEntry], target, feishu, apiConfig, intake });
  } catch (error) {
    try { await rollbackDatabase?.(); }
    catch (cleanupError) { log(`postgres: startup cleanup failed (${String(cleanupError)})`); }
    throw error;
  }
  if (mode === 'preflight') return;
  for (const step of processes.messages) log(step);
  log(`ready: ${JSON.stringify(processes.ready.checks)}`);

  if (noSeed) {
    log(`seed: skipped (${skipReason})`);
    log(`search self-check skipped (${skipReason})`);
  } else {
    const seeded = await seedContentIfMissing(profile.apiOrigin, { log });
    if (seeded === 'already_seeded') {
      log('seed: already published');
    } else {
      log(`seeded ${String(seeded.scriptCount)} scripts into release ${seeded.releaseId} (seq ${String(seeded.releaseSeq)})`);
    }

    for (const result of await verifySearch(profile.apiOrigin)) log(`search ok — ${result}`);
    log('catalog references: ' + catalogReferences().join(', '));
    log(`seed script ids: ${SYNTHETIC_SCRIPT_IDS.join(', ')}`);
    log(`identity bindings: ${SYNTHETIC_IDENTITIES.map((identity) => identity.bindingId).join(', ')}`);
  }
  log('');
  if (profile.environment !== 'production') log(`  ${desktopCommand(profile, intake, pinIdentity)}`);
  if (mode === 'foreground') await superviseForegroundProcesses(processes.children);
}

async function commandStart(databaseMode: DatabaseStartMode, runtimeRoot: string, explicitPasswordIdentity: boolean,
  restart: boolean): Promise<void> {
  const settings = startSettings();
  const profile = settings.existingProfile;
  const passwordIdentity = explicitPasswordIdentity || profile?.identityMode === 'password';
  if (passwordIdentity && databaseMode === 'prepare') fail('Pilot password identity requires start --existing-database');
  const mac = isLocalMac();
  if (mac && !profile && (existsSync(PG_DATA_DIRECTORY) || liveProcessNames().length)) {
    fail('Missing profile for existing stack');
  }
  const foreground = process.argv.includes('--foreground');
  const run = (mode: StartMode) => runStart(mode, databaseMode, runtimeRoot, passwordIdentity, settings);
  if (restart) {
    if (databaseMode === 'existing-database') {
      if (!mac || !passwordIdentity || foreground) {
        fail('Existing restart requires a detached Mac password stack');
      }
      await run('preflight');
    } else if (mac && (foregroundSupervisorLive() || readProcess('identity')?.command?.includes('--registered-only')
      || (profile && profile.databaseName !== DATABASE_NAME))) {
      fail('Use stop and start --existing-database');
    }
    await commandStop();
  }
  if (!foreground) return run('detached');
  claimForegroundSupervisor();
  try { await run('foreground'); }
  finally { if (!mac || stackLock) forgetProcess(FOREGROUND_PROCESS_NAME); }
}

function desktopCommand(profile: StackProfile, intake: boolean, accountOnly: boolean): string {
  return [
    `CUSTOMER_AGENT_DESKTOP_API_ORIGIN=${profile.apiOrigin}`,
    `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN=${profile.identityOrigin}`,
    ...(intake ? ['CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE=faq-v2'] : []),
    ...(accountOnly ? ['CUSTOMER_AGENT_DESKTOP_LOGIN_MODE=account'] : []),
    'pnpm dev',
  ].join(' ');
}

async function commandStop(): Promise<void> {
  const results: string[] = [];
  for (const name of ['worker', 'api', 'identity']) results.push(await stopProcess(name));
  const cluster = new SyntheticCluster();
  results.push(cluster.stop());
  for (const result of results) log(result);
  log('Stopped. The isolated cluster and its seeded data are retained; use "destroy" to remove them.');
}

async function commandStatus(): Promise<void> {
  const profile = readProfile();
  if (!profile) { log(`no profile at ${PROFILE_FILE}; run "start" first`); return; }
  log(`profile: ${PROFILE_FILE}`);
  log(`api origin: ${profile.apiOrigin}  identity origin: ${profile.identityOrigin}`);
  for (const name of ['identity', 'api', 'worker']) {
    const record = readProcess(name);
    if (!record) { log(`${name}: not recorded`); continue; }
    log(`${name}: pid ${String(record.pid)} ${isOwnedProcessLive(record) ? 'running' : 'NOT running (stale record)'}`);
  }
  const cluster = new SyntheticCluster();
  log(`postgres: ${cluster.state()} (version ${clusterVersionText()})`);
  if (isMac && profile.environment === 'synthetic-local') {
    try {
      await checkWorker(await localWorkerTarget(profile), false);
      log('worker access: ready');
    } catch {
      log('worker access: not ready');
    }
  }
  try {
    const health = await readJson(`${profile.apiOrigin}/health`);
    log(`api /health: ${JSON.stringify(health)}`);
    const ready = await readJson(`${profile.apiOrigin}/ready`);
    log(`api /ready: ${JSON.stringify(ready)}`);
  } catch (error) {
    log(`api probe failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    log(`identity /health: ${JSON.stringify(await readJson(`${profile.identityOrigin}/health`))}`);
    if (await checkIdentity(profile)) log('password identity ready');
  } catch (error) {
    log(`identity probe failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function commandDestroy(): Promise<void> {
  if (stackEnvironmentForRoot(STACK_ROOT) === 'production') {
    fail('Production stack destroy is disabled');
  }
  for (const name of ['worker', 'api', 'identity']) log(await stopProcess(name));
  log(new SyntheticCluster().destroy());
  for (const name of ['worker', 'api', 'identity']) forgetProcess(name);
  log('Isolated synthetic cluster removed. The user PostgreSQL installation was never touched.');
}

async function commandDesktop(packaged = false): Promise<void> {
  const profile = readProfile();
  if (!profile) fail(`no profile at ${PROFILE_FILE}; run "start" first`);
  if (profile.environment === 'production') fail('Production stack has no desktop development handoff');
  const intake = desktopIntake(loadApiStackConfig());
  const live = liveProcessNames();
  await checkServicePort(profile.apiPort, 'api', live);
  await checkServicePort(profile.identityPort, 'identity', live);
  const apiLive = live.includes('api');
  if (apiLive) await waitReady(profile.apiOrigin, intake, 3_000);
  const identity = live.length ? await checkIdentity(profile) : undefined;
  if (profile.identityMode === 'password' && !identity) fail('Start the existing stack with password identity before desktop handoff');
  if (apiLive) await checkWorker(await localWorkerTarget(profile, identity), false);
  if (live.length && isMac && !apiLive) fail('API not running');
  if (identity) {
    if (await checkIdentity(profile) !== identity) fail('Password identity target changed during desktop handoff');
    requireMacListener('api', profile.apiPort);
  }
  const accountOnly = Boolean(identity);
  const file = writeDesktopPackagedProfile(profile, {}, intake, accountOnly);
  process.stdout.write(`${packaged ? file : desktopCommand(profile, intake, accountOnly)}\n`);
}

async function commandMigrate(): Promise<void> {
  const profile = readProfile();
  if (!profile) fail(`no profile at ${PROFILE_FILE}; run "start" first`);
  validateStackDatabaseConfig({ stackRoot: STACK_ROOT, content: undefined, profile });
  const cluster = new SyntheticCluster();
  if (cluster.state() !== 'running') {
    fail('postgres is not running; migrate leaves the cluster stopped');
  }
  if (profile.databaseName === 'customer_agent_formal') fail('migrate refuses the formal catalog');
  const database = cluster.connect(profile.databaseName);
  await database.connect();
  try {
    for (const step of await bootstrapDatabase(database, { syntheticReferenceData: false })) log(step);
  } finally {
    await database.end();
  }
  log('migrate finished');
}

function parseAnomaly(action: string | undefined) {
  if (action === 'status' || action === 'session-revoke') return action;
  if (action !== 'source-suspend') fail('Usage: stack.ts anomaly <status|source-suspend <id>|session-revoke>');
  const sourceVersionId = process.argv[4];
  if (!sourceVersionId) fail('Usage: stack.ts anomaly source-suspend <source_version_id>');
  return { sourceVersionId };
}

async function commandAnomaly(action: ReturnType<typeof parseAnomaly>): Promise<void> {
  if (!readProfile()) fail(`no profile at ${PROFILE_FILE}; run "start" first`);
  if (action === 'status') {
    for (const line of await anomalyStatus()) log(line);
    return;
  }
  const result = action === 'session-revoke' ? await revokeSessions() : await suspendSource(action.sourceVersionId);
  log(`${result.action}: ${result.detail}`);
  log(`recovery: ${result.recovery}`);
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? '';
  const existingDatabase = process.argv.includes('--existing-database');
  if (existingDatabase && command !== 'start' && command !== 'restart') fail('Expected start or restart');
  const pilotIdentity = process.env.CUSTOMER_AGENT_PILOT_IDENTITY_MODE;
  const passwordIdentity = pilotIdentity === 'password';
  if ((command === 'start' || command === 'restart') && pilotIdentity !== undefined) {
    if (!passwordIdentity) fail('CUSTOMER_AGENT_PILOT_IDENTITY_MODE must be password');
    if (!existingDatabase) fail('Pilot password identity requires start --existing-database');
    if (stackEnvironmentForRoot(STACK_ROOT) === 'production') fail('Pilot password identity is only supported by test stacks');
  }
  let runtimeRelease: string | undefined;
  if (command === 'start' || command === 'restart') {
    const allowed = new Set(['--no-seed', '--foreground', '--existing-database']);
    const options = process.argv.slice(3)[Symbol.iterator]();
    for (const option of options) {
      if (option === '--runtime-release') {
        const value = options.next().value;
        if (!existingDatabase || runtimeRelease !== undefined || !value || value.startsWith('--')) {
          fail('--runtime-release requires --existing-database and exactly one release path');
        }
        if (!path.isAbsolute(value)) fail('--runtime-release requires an absolute release path');
        runtimeRelease = value;
        continue;
      }
      if (!allowed.has(option)) fail(`Unknown start option: ${option}`);
    }
  } else if (process.argv.includes('--runtime-release')) {
    fail('--runtime-release requires start or restart with --existing-database');
  }
  const anomaly = command === 'anomaly' ? parseAnomaly(process.argv[3]) : undefined;
  const databaseMode = existingDatabase ? 'existing-database' : 'prepare';
  const start = (restart: boolean) => commandStart(databaseMode, resolveRuntimeRoot(runtimeRelease), passwordIdentity, restart);
  const commands = {
    start: () => start(false), restart: () => start(true), stop: commandStop, status: commandStatus,
    destroy: commandDestroy, desktop: () => commandDesktop(), 'packaged-profile': () => commandDesktop(true),
    migrate: commandMigrate, anomaly: anomaly === undefined ? undefined : () => commandAnomaly(anomaly),
  };
  const run = Object.hasOwn(commands, command) ? commands[command as keyof typeof commands] : undefined;
  if (!run) {
    fail('Usage: node scripts/synthetic-stack/stack.ts <start [--no-seed] [--foreground] [--existing-database [--runtime-release <absolute-release>]]|stop|restart [--existing-database [--runtime-release <absolute-release>]]|status|destroy|desktop|packaged-profile|migrate|anomaly>');
  }
  if (command !== 'status' && anomaly !== 'status' && isLocalMac()) {
    if (!existingDatabase && (command === 'start' || command === 'restart')) {
      mkdirSync(STACK_ROOT, { recursive: true, mode: 0o700 });
    }
    try {
      stackLock = await open(STACK_ROOT, STACK_LOCK_FLAGS | constants.O_NONBLOCK);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EAGAIN') fail('Stack is busy with another command');
      if (code !== 'ENOENT') throw error;
      if (command === 'stop' || command === 'destroy') return log('No stack at ' + STACK_ROOT);
      fail(`no profile at ${PROFILE_FILE}; ${existingDatabase ? 'existing-database requires a provisioned stack' : 'run "start" first'}`);
    }
  }
  try { await run(); }
  finally { await unlockStack(); }
}

void main().catch((error: unknown) => {
  console.error(`[stack] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
