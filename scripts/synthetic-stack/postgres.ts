/** Stack-local PostgreSQL 15. No shared service or TCP listener. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync, closeSync, existsSync, lstatSync, openSync, readdirSync, realpathSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { processCommandLine } from './process.ts';
import {
  DATABASE_ROLES, PG_DATA_DIRECTORY, PG_PORT, PG_SOCKET_DIRECTORY,
  STACK_ROOT, ensureStackDirectories, pgEnvironment, stackEnvironmentForRoot,
} from './profile.ts';

const TEMPORARY_OWNER = 'stack_owner';
const POSTGRES_WAIT_MS = 60_000;

function checkControlFile(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.())) throw new Error('Invalid PostgreSQL control file');
  return !!stat;
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function run(file: string, arguments_: readonly string[], timeout = 120_000): string {
  return execFileSync(file, [...arguments_], {
    encoding: 'utf8',
    env: pgEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  }).replace(/\r?\n$/u, '');
}

export function discoverPg15Bin(): string {
  const candidates: string[] = [];
  if (process.env.CUSTOMER_AGENT_PG15_BIN) candidates.push(path.resolve(process.env.CUSTOMER_AGENT_PG15_BIN));
  try { candidates.push(run('pg_config', ['--bindir'], 20_000)); } catch { /* pg_config absent */ }
  candidates.push(
    '/Users/hutou/homebrew/opt/postgresql@15/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
    '/usr/local/opt/postgresql@15/bin',
    '/usr/lib/postgresql/15/bin',
  );
  const reasons: string[] = [];
  for (const candidate of candidates) {
    const binary = path.join(candidate, 'postgres');
    if (!existsSync(binary)) continue;
    let version: string;
    try { version = run(binary, ['--version'], 20_000); } catch (error) {
      reasons.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const major = Number(version.match(/PostgreSQL\)\s+(\d+)/)?.[1]);
    if (major !== 15) { reasons.push(`${candidate}: ${version}`); continue; }
    const missing = ['initdb', 'pg_ctl', 'createdb', 'psql', 'pg_isready']
      .filter((required) => !existsSync(path.join(candidate, required)));
    if (missing.length > 0) { reasons.push(`${candidate}: missing ${missing.join(', ')}`); continue; }
    return candidate;
  }
  throw new Error(
    `PostgreSQL 15 binaries not found. Install with "brew install postgresql@15" or set CUSTOMER_AGENT_PG15_BIN.`
    + (reasons.length > 0 ? ` Tried: ${reasons.join('; ')}` : ''),
  );
}

export type ClusterState = 'absent' | 'stopped' | 'running';
type Postmaster = Readonly<{ pid: number; generation: string }>;

export class SyntheticCluster {
  readonly bin = discoverPg15Bin();
  readonly data = PG_DATA_DIRECTORY;
  readonly socket = PG_SOCKET_DIRECTORY;
  readonly log = path.join(STACK_ROOT, 'logs', 'postgres.log');

  state(): ClusterState {
    const current = this.inspect();
    return typeof current === 'string' ? current : 'running';
  }

  private inspect(): 'absent' | 'stopped' | Postmaster {
    if (!existsSync(this.data)) return 'absent';
    if (realpathSync.native(this.data) !== this.data) throw new Error('Invalid PostgreSQL path');
    if (!readdirSync(this.data).length) return 'absent';
    checkControlFile(path.join(this.data, 'PG_VERSION'));
    if (clusterVersionText() !== '15') {
      throw new Error('Expected a private PostgreSQL 15 data directory');
    }
    const pidFile = path.join(this.data, 'postmaster.pid');
    const options = path.join(this.data, 'postmaster.opts');
    checkControlFile(options);
    checkControlFile(pidFile);
    try {
      run(path.join(this.bin, 'pg_ctl'), ['-D', this.data, 'status'], 20_000);
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 3) return 'stopped';
      throw error;
    }
    // pg_ctl status tests PID liveness only. PG15 records the same first five
    // lines in postmaster.pid and its Unix socket lock, even across config edits.
    const socket = path.join(this.socket, `.s.PGSQL.${PG_PORT}`);
    checkControlFile(socket + '.lock');
    const pid = readFileSync(pidFile, 'utf8').split('\n');
    const generation = pid.slice(0, 5).join('\n') + '\n';
    const postmasterPid = Number(pid[0]);
    // Homebrew can retarget the selected installation while this process is live.
    const command = processCommandLine(postmasterPid);
    const binary = command?.match(/^(\/.*\/postgres) -D /u)?.[1];
    if (!lstatSync(socket, { throwIfNoEntry: false })?.isSocket() || realpathSync.native(this.socket) !== this.socket
      || !/^[1-9]\d*$/u.test(pid[0] ?? '') || pid[1] !== this.data || !/^[1-9]\d*$/u.test(pid[2] ?? '')
      || pid[3] !== String(PG_PORT) || pid[4] !== this.socket || pid[5] !== ''
      || !binary || command !== `${binary} -D ${this.data}`
      || readFileSync(options, 'utf8') !== `${binary} "-D" "${this.data}"\n`
      || !readFileSync(socket + '.lock', 'utf8').startsWith(generation)) {
      throw new Error('PostgreSQL process and socket do not match this stack');
    }
    return { pid: postmasterPid, generation };
  }

  ensureRunning(allowInit = true): void {
    ensureStackDirectories();
    const state = this.state();
    if (state === 'absent') {
      if (!allowInit) throw new Error('Existing PostgreSQL cluster is missing');
      this.init();
    }
    if (state !== 'running') {
      this.start();
      if (this.state() !== 'running') throw new Error('PostgreSQL did not start');
    }
    this.checkEndpoint();
  }

  async ensureExistingRunning(registerRollback: ((stop: () => Promise<void>) => void) | undefined): Promise<void> {
    ensureStackDirectories();
    const state = this.state();
    if (state === 'running') return this.checkEndpoint();
    if (!registerRollback || state === 'absent') throw new Error('PostgreSQL must already be running');

    this.checkSettings();
    const binary = realpathSync.native(path.join(this.bin, 'postgres'));
    const out = openSync(this.log, 'a', 0o600);
    let child: ChildProcess;
    try {
      child = spawn(binary, ['-D', this.data], {
        detached: true, env: pgEnvironment(), stdio: ['ignore', out, out],
      });
    } finally { closeSync(out); }
    let childError = false;
    child.on('error', () => { childError = true; });

    child.unref();
    if (child.pid === undefined) throw new Error('Could not launch PostgreSQL');
    const started: { generation?: string } = {};
    registerRollback(() => this.rollbackStart(child, started.generation));
    const deadline = performance.now() + POSTGRES_WAIT_MS;
    while (!this.postmasterReady(child.pid)) {
      if (childError || childExited(child)) throw new Error('PostgreSQL exited before startup completed');
      if (performance.now() >= deadline) throw new Error('PostgreSQL did not become ready');
      await delay(100);
    }
    started.generation = this.verifyChild(child);
    this.checkEndpoint();
  }

  private postmasterReady(pid: number): boolean {
    const file = path.join(this.data, 'postmaster.pid');
    if (!checkControlFile(file)) return false;
    const lines = readFileSync(file, 'utf8').split('\n');
    return lines[0] === String(pid) && /^(ready|standby)$/u.test(lines[7]?.trim() ?? '');
  }

  private verifyChild(child: ChildProcess, generation?: string): string {
    const current = this.inspect();
    if (childExited(child) || typeof current === 'string' || current.pid !== child.pid || (generation && current.generation !== generation)) {
      throw new Error('PostgreSQL instance changed during startup');
    }
    return current.generation;
  }

  private checkEndpoint(): void {
    const live = run(path.join(this.bin, 'psql'), [
      '-XwAt', '-h', this.socket, '-p', String(PG_PORT), '-U', TEMPORARY_OWNER, '-d', 'postgres',
      '-c', `SELECT current_setting('server_version_num')::int/10000, current_setting('data_directory'),
        current_setting('unix_socket_directories'), current_setting('listen_addresses')=''`,
    ], 30_000);
    if (live !== `15|${this.data}|${this.socket}|t`) throw new Error('Unexpected PostgreSQL endpoint');
  }

  private async rollbackStart(child: ChildProcess, generation?: string): Promise<void> {
    if (childExited(child)) return;
    try { this.verifyChild(child, generation); }
    catch (cause) { throw new Error('Cannot verify PostgreSQL ownership', { cause }); }
    // pg_ctl stop would reread the PID file and could target a replacement.
    try {
      if (!child.kill('SIGINT')) throw new Error('Signal refused');
    } catch (cause) { throw new Error('Could not request PostgreSQL fast shutdown', { cause }); }
    const deadline = performance.now() + POSTGRES_WAIT_MS;
    while (!childExited(child)) {
      if (performance.now() >= deadline) throw new Error('PostgreSQL did not exit after fast shutdown');
      await delay(100);
    }
  }

  private init(): void {
    run(path.join(this.bin, 'initdb'), [
      '-D', this.data,
      `--username=${TEMPORARY_OWNER}`,
      '--auth-local=trust',
      '--auth-host=reject',
      '--encoding=UTF8',
      '--locale=C',
      '--no-sync',
    ]);
    if (this.socket.includes("'")) throw new Error('Unsafe synthetic socket path');
    appendFileSync(path.join(this.data, 'postgresql.conf'), [
      '',
      '# Managed by scripts/synthetic-stack. Local synthetic use only.',
      "listen_addresses = ''",
      `unix_socket_directories = '${this.socket}'`,
      'unix_socket_permissions = 0700',
      `port = ${PG_PORT}`,
      "timezone = 'Asia/Shanghai'",
      'logging_collector = off',
      '',
    ].join('\n'));
  }

  checkSettings(): void {
    // Let postgres resolve includes and postgresql.auto.conf before starting anything.
    for (const [setting, expected] of Object.entries({
      data_directory: this.data, unix_socket_directories: this.socket, port: String(PG_PORT), listen_addresses: '',
    })) {
      if (run(path.join(this.bin, 'postgres'), ['-D', this.data, '-C', setting]) !== expected) {
        throw new Error(`PostgreSQL ${setting} does not match this stack`);
      }
    }
  }

  private start(): void {
    this.checkSettings();
    run(path.join(this.bin, 'pg_ctl'), ['-D', this.data, '-l', this.log, '-w', 'start']);
  }

  stop(): string {
    const state = this.state();
    if (state === 'absent') return 'postgres: no cluster';
    if (state === 'stopped') return 'postgres: already stopped';
    run(path.join(this.bin, 'pg_ctl'), ['-D', this.data, '-m', 'fast', '-w', 'stop'], 60_000);
    return 'postgres: stopped (data retained)';
  }

  destroy(): string {
    if (stackEnvironmentForRoot(STACK_ROOT) === 'production') {
      throw new Error('Production cluster removal is disabled');
    }
    this.stop();
    const resolved = path.resolve(this.data);
    if (resolved !== path.resolve(PG_DATA_DIRECTORY)
      || !resolved.startsWith(`${path.resolve(STACK_ROOT)}${path.sep}`)
      || (existsSync(resolved) && lstatSync(resolved).isSymbolicLink())) {
      throw new Error(`Refusing to remove a cluster outside the stack root: ${resolved}`);
    }
    rmSync(resolved, { recursive: true, force: true });
    if (existsSync(resolved)) throw new Error('Synthetic cluster removal was incomplete');
    return 'postgres: cluster removed';
  }

  connect(database: string, user = TEMPORARY_OWNER, timeoutMs?: number): Client {
    return new Client({
      host: this.socket, port: PG_PORT, user, database,
      ...(timeoutMs === undefined ? {} : {
        connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs, statement_timeout: timeoutMs,
      }),
    });
  }
}

/** Use the same explicit database name as the profile-derived DSNs. */
export async function ensureDatabase(cluster: SyntheticCluster, database: string): Promise<string> {
  const admin = cluster.connect('postgres');
  await admin.connect();
  try {
    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (existing.rowCount === 0) await admin.query(`CREATE DATABASE ${database}`);
    return `database: ${database} present`;
  } finally {
    await admin.end();
  }
}

/** Each login has a single capability. Older schemas may lack intake roles. */
export async function ensureLoginRoles(cluster: SyntheticCluster, database: string): Promise<string> {
  const admin = cluster.connect(database);
  await admin.connect();
  try {
    const roleSpecs: readonly (readonly [string, string])[] = [
      [DATABASE_ROLES.runtime, 'app_runtime'],
      [DATABASE_ROLES.admin, 'app_content_admin'],
      [DATABASE_ROLES.auth, 'app_backend_auth'],
      [DATABASE_ROLES.review, 'app_backend_review'],
      [DATABASE_ROLES.worker, 'app_backend_worker'],
    ];
    const intakeSpecs = [
      ['stack_intake_business', 'intake_business'],
      ['stack_intake_usage', 'intake_usage'],
      ['stack_intake_worker', 'intake_worker'],
    ] as const;
    const ensureRole = async (login: string, capability: string, optional = false) => {
      const capabilityRole = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [capability]);
      if (optional && capabilityRole.rowCount === 0) return false;
      if (capabilityRole.rowCount === 0) throw new Error(`Capability role ${capability} is missing; apply migrations first`);
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [login]);
      if (exists.rowCount === 0) {
        const noInherit = login === DATABASE_ROLES.runtime || login === DATABASE_ROLES.admin ? '' : ' NOINHERIT';
        await admin.query(`CREATE ROLE ${login} LOGIN${noInherit}`);
      }
      const member = await admin.query(
        `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles g ON g.oid = m.member
         WHERE r.rolname = $1 AND g.rolname = $2`, [capability, login],
      );
      if (member.rowCount === 0) await admin.query(`GRANT ${capability} TO ${login}`);
      return true;
    };
    for (const [login, capability] of roleSpecs) await ensureRole(login, capability);
    let intakeRoles = 0;
    for (const [login, capability] of intakeSpecs) {
      if (await ensureRole(login, capability, true)) intakeRoles += 1;
    }
    return `roles: ${String(roleSpecs.length)} login roles ensured; intake logins ${String(intakeRoles)}`;
  } finally {
    await admin.end();
  }
}

export function writeClusterMarker(): void {
  const marker = path.join(PG_DATA_DIRECTORY, 'SYNTHETIC-STACK-MARKER');
  if (!existsSync(marker)) {
    writeFileSync(marker, [
      'This PostgreSQL 15 cluster belongs to scripts/synthetic-stack.',
      'It uses a Unix socket only and contains synthetic data only.',
      'Remove it with: node scripts/synthetic-stack/stack.ts destroy',
      '',
    ].join('\n'), { mode: 0o600 });
  }
}

export function clusterVersionText(): string {
  try {
    return readFileSync(path.join(PG_DATA_DIRECTORY, 'PG_VERSION'), 'utf8').trim();
  } catch {
    return 'absent';
  }
}
