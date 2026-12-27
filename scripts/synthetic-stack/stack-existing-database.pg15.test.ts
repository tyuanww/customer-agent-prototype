import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { verifyWorkerProbe, workerTarget } from '../../apps/api/src/content-worker-readiness.ts';
import { applyMigrationPrefix, verifyAppliedDatabaseMigrations } from '../../packages/database/dist/index.js';
import { generatedMigrationCatalogue } from '../../packages/database/dist/generated/migrations.generated.js';
import { buildAccount } from './identity-admission.ts';
import { SYNTHETIC_SCRIPT_IDS } from './content.ts';

const mac = process.platform === 'darwin';
const services = ['identity', 'api', 'worker'];
const repository = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(new URL('./stack.ts', import.meta.url));
const currentMigrationCount = generatedMigrationCatalogue.migrations.length;

function field(body: unknown, key: string): string {
  assert.ok(body && typeof body === 'object');
  const value: unknown = Reflect.get(body, key);
  assert.ok(typeof value === 'string' && value.length > 0);
  return value;
}

function launch(args: string[], environment: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [entry, ...args], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += String(chunk); });
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { child, exited, output: () => output };
}

async function withFile(file: string, contents: string, check: () => Promise<void> | void) {
  const before = readFileSync(file);
  try {
    writeFileSync(file, contents);
    await check();
  } finally { writeFileSync(file, before); }
}

async function runCli(args: string[], env: NodeJS.ProcessEnv, expected: 0 | 1) {
  const child = launch(args, env);
  assert.equal(await child.exited, expected, child.output());
  return child.output();
}

async function waitForForeground(service: ReturnType<typeof launch>) {
  await waitFor(() => service.output().includes('Foreground supervisor is active') || service.child.exitCode !== null, service.output);
  assert.equal(service.child.exitCode, null, service.output());
}

async function waitFor(predicate: () => boolean, description: () => string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(description());
    await delay(100);
  }
}

function runtimeFixture(parent: string): string {
  const candidate = path.join(parent, 'candidate');
  mkdirSync(candidate);
  const packages = ['contracts', 'retrieval-core', 'job-roster', 'unified-contracts', 'content-intake', 'database']
    .map((name) => `packages/${name}`).concat('apps/api');
  const archive = execFileSync('git', ['archive', 'HEAD',
    '.gitignore', 'package.json', 'VERSION', 'scripts/synthetic-stack',
    'apps/api/src/content-intake/seat-password-file.ts',
    'apps/desktop/src/shared/synthetic-catalog.ts',
    'packages/database/migrations/manifest.generated.json',
    ...packages.map((directory) => `${directory}/package.json`),
  ], { cwd: repository, maxBuffer: 8 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', candidate], { input: archive });
  writeFileSync(path.join(candidate, 'scripts/synthetic-stack/stack.ts'), 'throw new Error("release bootstrap must never execute");\n');
  for (const relative of [
    'packages/unified-contracts/package.json', 'packages/unified-contracts/src/runtime-ports.ts',
    ...['password-identity-server', 'password-identity-routes', 'identity-admission', 'seat-binding-lookup', 'profile']
      .map(name => `scripts/synthetic-stack/${name}.ts`),
  ]) {
    cpSync(path.join(repository, relative), path.join(candidate, relative));
  }
  for (const directory of packages) {
    cpSync(path.join(repository, directory, 'dist'), path.join(candidate, directory, 'dist'), { recursive: true });
  }
  for (const directory of ['', ...packages]) {
    const source = path.join(repository, directory, 'node_modules');
    const target = path.join(candidate, directory, 'node_modules');
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source).filter((name) => !name.startsWith('.'))) {
      if (name === '@customer-agent') {
        mkdirSync(path.join(target, name));
        for (const dependency of readdirSync(path.join(source, name))) {
          symlinkSync(path.relative(path.join(target, name), path.join(candidate, 'packages', dependency)), path.join(target, name, dependency), 'dir');
        }
      } else {
        symlinkSync(realpathSync(path.join(source, name)), path.join(target, name), 'dir');
      }
    }
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', candidate, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8',
  }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Synthetic test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'runtime fixture');
  const release = path.join(parent, git('rev-parse', 'HEAD'));
  renameSync(candidate, release);
  return release;
}

test('existing database CLI enforces the runtime schema floor and preserves state through supervision', {
  skip: process.env.CUSTOMER_AGENT_STACK_PG15_INTEGRATION !== '1', timeout: 240_000,
}, async (t) => {
  const root = realpathSync(mkdtempSync('/tmp/stack-existing-'));
  const previousRoot = process.env.CUSTOMER_AGENT_STACK_ROOT;
  process.env.CUSTOMER_AGENT_STACK_ROOT = root;
  const { SyntheticCluster, ensureDatabase, ensureLoginRoles, writeClusterMarker } = await import('./postgres.ts');
  const { PG_PORT, PID_DIRECTORY, stackApiEnvironment, stackPortPairForRoot, writeProfile } = await import('./profile.ts');
  const { readProcess, stopProcess, isOwnedProcessLive } = await import('./process.ts');
  const cluster = new SyntheticCluster();
  const ports = stackPortPairForRoot(root);
  const profile = {
    version: 1 as const, environment: 'synthetic-local' as const, createdAt: new Date().toISOString(), stackRoot: root,
    apiOrigin: `http://127.0.0.1:${ports.api}`, identityOrigin: `http://127.0.0.1:${ports.identity}`,
    apiPort: ports.api, identityPort: ports.identity, databaseName: 'existing_synthetic_test', pgPort: PG_PORT,
    pgSocketDirectory: cluster.socket, objectStoreDirectory: path.join(root, 'objects'), clientId: 'existing_synthetic_test',
  };
  const { apiOrigin, identityOrigin, databaseName } = profile;
  const desktop = path.join(root, 'desktop');
  const environment = { ...process.env, CUSTOMER_AGENT_PILOT_IDENTITY_MODE: undefined,
    CUSTOMER_AGENT_STACK_ROOT: root, CUSTOMER_AGENT_DESKTOP_USERDATA: desktop };
  const passwordEnvironment = { ...environment, CUSTOMER_AGENT_PILOT_IDENTITY_MODE: 'password' };
  writeProfile(profile);
  mkdirSync(desktop);
  const desktopFile = path.join(desktop, 'synthetic-stack.json');
  writeFileSync(desktopFile, '{"mode":"synthetic-offline"}\n');
  const config = path.join(root, 'api.env');
  writeFileSync(config, 'CUSTOMER_AGENT_QUERY_MODE=intake-compat\n');
  const profileFile = path.join(root, 'profile.json');
  const profileBefore = readFileSync(profileFile);
  const desktopBefore = readFileSync(desktopFile);
  let admin: ReturnType<typeof cluster.connect> | undefined;
  let supervisor: ReturnType<typeof launch> | undefined;
  const run = (args: string[], env: NodeJS.ProcessEnv = environment) => runCli(args, env, 0);
  const rejected = (args: string[], env: NodeJS.ProcessEnv = environment) => runCli(args, env, 1);
  const existing = ['start', '--existing-database'];
  const connect = async (database = databaseName) => {
    const client = cluster.connect(database);
    await client.connect();
    return client;
  };
  const checkServices = async (check: (command: string) => boolean) => {
    assert.equal((await fetch(apiOrigin + '/ready')).status, 200);
    for (const name of services) {
      const record = readProcess(name);
      assert.ok(record && isOwnedProcessLive(record));
      assert.ok(check(record.command), record.command);
    }
  };
  const boot = () => readFileSync(path.join(cluster.data, 'postmaster.pid'), 'utf8').split('\n')[0];
  const pids = () => services.map(name => readProcess(name)?.pid);
  const stopChildren = async () => {
    for (const name of [...services].reverse()) await stopProcess(name);
  };
  const assertNoChildren = () => {
    for (const name of [...services, 'stack-foreground']) {
      const record = readProcess(name);
      assert.ok(!record || !isOwnedProcessLive(record), `${name} still running`);
    }
  };
  const denied = async (reason?: RegExp, env: NodeJS.ProcessEnv = environment, release?: string) => {
    const args = [...existing];
    if (release) args.push('--runtime-release', release);
    const output = await rejected(args, env);
    if (reason) assert.match(output, reason);
    assert.doesNotMatch(output, /PRIVATE_SENTINEL/u);
    assertNoChildren();
  };
  try {
    await t.test('explicit password identity requires the existing database startup path', async () => {
      assert.match(await rejected(['start'], passwordEnvironment), /requires start --existing-database/u);
      assertNoChildren();
    });
    await t.test('invalid pilot identity mode is rejected before starting services', async () => {
      const invalid = { ...environment, CUSTOMER_AGENT_PILOT_IDENTITY_MODE: 'invalid' };
      await denied(/CUSTOMER_AGENT_PILOT_IDENTITY_MODE must be password/u, invalid);
    });
    await t.test('missing PG is rejected without initialization', async () => {
      await denied(/existing stack-owned PostgreSQL cluster/u);
      assert.equal(existsSync(path.join(cluster.data, 'PG_VERSION')), false);
    });
    mkdirSync(cluster.data);
    cluster.ensureRunning();
    writeClusterMarker();
    await t.test('a live PID alone cannot authorize a missing PostgreSQL socket', () => {
      const moved = path.join(root, 'moved');
      renameSync(cluster.socket, moved);
      try { assert.throws(() => cluster.state(), /PostgreSQL process/u); }
      finally { renameSync(moved, cluster.socket); }
      assert.equal(cluster.state(), 'running');
    });
    await t.test('live command must match the recorded PG startup', async () => {
      const file = path.join(cluster.data, 'postmaster.opts');
      await withFile(file, '/wrong/postgres "-D" "' + cluster.data + '"\n', () => {
        assert.throws(() => cluster.state(), /PostgreSQL process/u);
      });
    });
    cluster.stop();
    await t.test('socket drift is rejected before PostgreSQL starts', async () => {
      const conf = path.join(cluster.data, 'postgresql.auto.conf');
      await withFile(conf, `unix_socket_directories='${root}'\n`, async () => {
        await denied(/PostgreSQL unix_socket_directories/u);
        assert.equal(cluster.state(), 'stopped');
      });
    });
    for (const [name, port] of Object.entries(ports)) {
      await t.test(`a busy ${name} port blocks reuse before PG starts`, async () => {
        const busy = createServer(socket => socket.destroy());
        busy.listen(port, '127.0.0.1');
        await once(busy, 'listening');
        try {
          await denied(new RegExp(`Port ${port} .*already in use`, 'u'));
          assert.equal(cluster.state(), 'stopped');
          assert.ok(busy.listening);
        } finally {
          busy.close();
          await once(busy, 'close');
        }
      });
    }
    const accountsFile = path.join(root, 'password-accounts.json');
    await t.test('pilot rejects missing, unsafe or unusable accounts before PG without leaking values', async () => {
      const reject = async (reason = /pilot password accounts/u) => {
        await denied(reason, passwordEnvironment);
        assert.equal(cluster.state(), 'stopped');
      };
      try {
        await reject();
        symlinkSync(desktopFile, accountsFile);
        await reject();
        rmSync(accountsFile);
        writeFileSync(accountsFile, 'PRIVATE_SENTINEL', { mode: 0o600 });
        await reject();
        writeFileSync(accountsFile, JSON.stringify([buildAccount('synthetic_agent', 'synthetic_agent', 'test')]));
        await reject();
        writeFileSync(accountsFile, JSON.stringify([buildAccount('a', 'synthetic_seat_a', 'test')]));
        chmodSync(accountsFile, 0o644);
        await reject();
        chmodSync(accountsFile, 0o600);
        await withFile(config, 'CUSTOMER_AGENT_REVIEW_LOGIN_PORT=43112\n', () => reject(/without Feishu or review login/u));
        await withFile(config, 'INTAKE_BUSINESS_DATABASE_URL=PRIVATE_SENTINEL\n', () => reject(/must use the stack database/u));
      } finally { rmSync(accountsFile, { force: true }); }
    });
    if (mac) await t.test('startup rollback spares a replacement on the same socket', async () => {
      let rollback: (() => Promise<void>) | undefined;
      await cluster.ensureExistingRunning(stop => { rollback = stop; });
      assert.ok(rollback);
      cluster.stop();
      cluster.ensureRunning(false);
      const replacement = boot();
      await assert.rejects(rollback(), /Cannot verify PostgreSQL ownership/u);
      await cluster.ensureExistingRunning(undefined);
      assert.equal(boot(), replacement);
      cluster.stop();
    });
    await t.test('missing database is rejected without creation', async () => {
      await denied();
      if (mac) {
        assert.equal(cluster.state(), 'stopped');
        cluster.ensureRunning(false);
      }
      const owner = await connect('postgres');
      try {
        assert.equal((await owner.query('SELECT 1 FROM pg_database WHERE datname=$1', [databaseName])).rowCount, 0);
      } finally { await owner.end(); }
    });
    await ensureDatabase(cluster, databaseName);
    admin = await connect();
    await applyMigrationPrefix(admin, 81);
    await ensureLoginRoles(cluster, databaseName);
    const { seedIntakeSyntheticHost } = await import('../../apps/api/tests/support/intake-synthetic-seed.ts');
    await seedIntakeSyntheticHost(admin);
    await admin.query("UPDATE content_intake.grants SET version=version+1, revoked_at=clock_timestamp(), last_change_reason='synthetic retained revocation' WHERE grant_id='business-agent-query'");
    await admin.query(`INSERT INTO backend_identity.subject_bindings
      (binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role)
      VALUES ('synthetic_agent','synthetic','retained-test','synthetic_agent','retained-agent',repeat('a',64),false,'agent')`);
    const ledger = async () => {
      assert.ok(admin);
      return (await admin.query('SELECT * FROM customer_agent_meta.schema_migrations ORDER BY position')).rows;
    };
    await t.test('a runtime requiring later migrations is rejected before launching children', async () => {
      assert.ok(admin);
      const before = await ledger();
      await denied(new RegExp(`Runtime release requires ${currentMigrationCount} migrations; applied database has 81`, 'u'));
      assert.deepEqual(await ledger(), before);
    });
    await applyMigrationPrefix(admin, currentMigrationCount);
    const masterBinding = 'binding-pilot-master';
    const masterUser = 'user-pilot-master';
    await admin.query(`INSERT INTO backend_identity.subject_bindings
      (binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role,authorization_version)
      VALUES ($1,'synthetic','tenant-a',$1,$2,repeat('c',64),true,'owner',1)`, [masterBinding, masterUser]);
    await admin.query("INSERT INTO public.app_users(user_id,display_name,role) VALUES ($1,'Synthetic pilot master','owner')", [masterUser]);
    const approved = Buffer.from(JSON.stringify({
      purpose: 'customer-agent:first-production-admin', version: 1,
      databaseName, tenantId: 'tenant-a', appId: 'app-a', departmentId: 'dept-a',
      bindingId: masterBinding, authorizationVersion: '1',
      verifiedAt: new Date(Date.now() - 1_000).toISOString(), validUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
    }));
    const pin = createHash('sha256').update(approved).digest('hex');
    await admin.query(`ALTER DATABASE ${admin.escapeIdentifier(databaseName)}
      SET customer_agent.first_admin_record_sha256 TO ${admin.escapeLiteral(pin)}`);
    const { registerFirstProductionAdmin } = await import('../ops/register-first-production-admin.mjs');
    assert.equal((await registerFirstProductionAdmin(admin, { recordBytes: approved, apply: true, environment: profile.environment })).status, 'registered');

    const seat = (await admin.query<{ out_binding_id: string; out_user_id: string }>(
      `SELECT out_binding_id, out_user_id FROM backend_identity.create_seat(
        'pilot-seat','Synthetic pilot seat','客服','tenant-a','app-a','dept-a','user-director')`,
    )).rows[0];
    assert.ok(seat);
    const password = randomBytes(24).toString('hex');
    const post = (url: string, body: Record<string, string>) => fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const withoutBinding = (check: () => Promise<void>) =>
      withFile(accountsFile, JSON.stringify([buildAccount('unlisted', 'no-binding', password)]), check);
    const requestsUrl = apiOrigin + '/v1/auth/login-requests';
    const requestCode = (username: string) => post(identityOrigin + '/password', { username, password });
    const codeFor = async (name: string) => {
      const response = await requestCode(name);
      assert.equal(response.status, 200);
      return field(await response.json(), 'code');
    };
    const swap = async (code: string) => (await post(identityOrigin + '/exchange', { code })).status;
    const ready = async () => (await fetch(identityOrigin + '/ready')).status;

    const snapshot = async () => {
      assert.ok(admin);
      return {
        bindings: (await admin.query('SELECT * FROM backend_identity.subject_bindings ORDER BY binding_id')).rows,
        ledger: await ledger(),
        stores: (await admin.query('SELECT count(*) FROM content_intake.store_set_members')).rows,
        grants: (await admin.query('SELECT * FROM content_intake.grants ORDER BY grant_id')).rows,
        roles: (await admin.query('SELECT rolname,rolcanlogin,rolinherit FROM pg_roles ORDER BY rolname')).rows,
      };
    };
    const retained = await snapshot();
    const assertRetained = async () => {
      assert.deepEqual(await snapshot(), retained);
      assert.deepEqual(readFileSync(profileFile), profileBefore);
      assert.deepEqual(readFileSync(desktopFile), desktopBefore);
    };
    await t.test('identity startup failure cleans newly launched processes', async () => {
      await denied();
      await assertRetained();
    });
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', password),
      buildAccount('pilot-seat', seat.out_binding_id, password),
      buildAccount('pilot-master', masterBinding, password),
      buildAccount('pilot-unregistered', 'binding-pilot-unregistered', password),
    ]), { mode: 0o600 });
    if (mac) {
      await t.test('Mac pilot API rejects bad generations, ordinary TCP and production before listening', () => {
        const env = stackApiEnvironment({ profile, content: undefined, feishu: undefined, apiConfig: undefined });
        const stale = databaseName + ':1:1.000000';
        const refuse = (args: string[], runtime = env, reason = /stack_database_target:invalid/u) => {
          const child = spawnSync(process.execPath, ['apps/api/dist/stack-api-main.js', ...args], {
            cwd: repository, env: runtime, encoding: 'utf8', timeout: 8_000,
          });
          assert.equal(child.status, 1);
          assert.equal(child.stdout, '');
          assert.match(child.stderr, reason);
          assert.doesNotMatch(child.stderr, /postgresql:|PRIVATE_SENTINEL|existing_synthetic_test/u);
        };
        for (const args of [[], [stale, 'extra'], [stale + '\n'], ['PRIVATE_SENTINEL'], ['other:1:1.000000']]) refuse(args);
        refuse([stale], { ...env, CUSTOMER_AGENT_PROFILE: 'production' });
        refuse([stale], { ...env, CUSTOMER_AGENT_REVIEW_LOGIN_PORT: '43112' }, /CUSTOMER_AGENT_REVIEW_LOGIN_PORT:invalid/u);
        const tcp = { ...env };
        for (const [key, value] of Object.entries(tcp)) {
          if (value && key.endsWith('DATABASE_URL')) tcp[key] = value.split('?')[0];
        }
        refuse([stale], tcp);
        refuse([stale], env, /\[STARTUP_FAILED\]/u);
      });
      await t.test('password startup requires one usable binding and cleans only new children', async () => {
        try { await withoutBinding(() => denied(/password identity not ready/iu, passwordEnvironment)); }
        finally { await stopChildren(); }
        await assertRetained();
      });
      await t.test('existing startup refuses a worker that cannot connect and cleans only new children', async () => {
        assert.ok(admin);
        await admin.query('ALTER ROLE stack_backend_worker CONNECTION LIMIT 0');
        try {
          await denied(/worker.*(unavailable|not ready)/iu);
        } finally {
          await admin.query('ALTER ROLE stack_backend_worker CONNECTION LIMIT -1');
          await stopChildren();
        }
        await assertRetained();
      });
    }
    const release = runtimeFixture(root);
    const current = path.join(root, 'current');
    symlinkSync(release, current, 'dir');
    const released = [...existing, '--runtime-release', current];
    const startPilot = () => run(released, passwordEnvironment);
    const pilotApi = path.join(release, 'apps/api/dist/stack-api-main.js');
    const withoutEntry = async (entry: string, check: () => Promise<void>) => {
      const held = entry + '.retained';
      renameSync(entry, held);
      try { await check(); } finally { renameSync(held, entry); }
    };
    const rejectHandoff = async (reason: RegExp, mode: 'default' | 'pilot' | 'partial' = 'default') => {
      const before = pids();
      const attempts = [() => rejected(['desktop']), () => rejected(['packaged-profile'])];
      if (mode !== 'partial') attempts.unshift(mode === 'pilot' ? () => rejected(released, passwordEnvironment) : () => rejected(existing));
      for (const attempt of attempts) {
        const output = await attempt();
        assert.match(output, reason);
        assert.doesNotMatch(output, /ready:|postgresql:|PRIVATE_SENTINEL|pnpm dev/u);
        assert.deepEqual(pids(), before);
        await assertRetained();
      }
    };
    await t.test('default runtime starts from the stopped existing PG without modifying retained state', async (startup) => {
      assert.ok(admin);
      const owner = { data: cluster.data, login: 'stack_backend_worker' };
      const prior = await workerTarget(admin, owner);
      await admin.end();
      admin = undefined;
      const db = await connect('postgres');
      try { await db.query('CREATE DATABASE second_test TEMPLATE existing_synthetic_test'); }
      finally { await db.end(); }
      cluster.stop();
      assert.match(await run(existing), new RegExp(`applied database prefix: ${currentMigrationCount} \\(PASS\\)`, 'u'));
      await checkServices(command => command.includes(repository.slice(0, -1)));
      admin = await connect();
      await assertRetained();
      const identities = pids();
      await run(existing);
      assert.deepEqual(pids(), identities);
      assert.equal((await requestCode('pilot-seat')).status, 200);
      assert.equal((await requestCode('pilot-master')).status, 401);
      if (mac) {
        await startup.test('restarting PG at the same socket invalidates the previous instance proof', async () => {
          assert.ok(admin);
          const pid = readProcess('worker')?.pid;
          assert.ok(pid);
          await assert.rejects(verifyWorkerProbe(PID_DIRECTORY, pid, prior, false), /target mismatch/u);
          await verifyWorkerProbe(PID_DIRECTORY, pid, await workerTarget(admin, owner), false);
        });
        await startup.test('reusing the same worker rechecks its role without consuming a job', async () => {
          assert.ok(admin);
          assert.match(await run(['status']), /worker access: ready/u);
          await admin.query('REVOKE app_backend_worker FROM stack_backend_worker');
          try {
            assert.match(await run(['status']), /worker access: not ready/u);
            await rejectHandoff(/worker.*not ready/iu);
            assert.deepEqual(pids(), identities);
          } finally {
            await admin.query('GRANT app_backend_worker TO stack_backend_worker');
          }
          await run(existing);
          assert.deepEqual(pids(), identities);
          await assertRetained();
        });
        await startup.test('a live API pid cannot stand in for the identity listener', async () => {
          const file = path.join(PID_DIRECTORY, 'identity.json');
          await withFile(file, JSON.stringify({ ...readProcess('api'), name: 'identity' }), async () => {
            assert.match(await rejected(existing), /Cannot verify identity listener/u);
          });
        });
      }
      assert.match(await rejected(existing, passwordEnvironment), /requires stopping the existing stack/u);
      assert.deepEqual(pids(), identities);
      await startup.test('refuses a desktop handoff when configuration differs from the running API', async () => {
        const original = readFileSync(config);
        try {
          writeFileSync(config, 'CUSTOMER_AGENT_QUERY_MODE=unified\n');
          await rejectHandoff(/query mode/u);
          writeFileSync(config, 'CUSTOMER_AGENT_PROFILE=single-host\n');
          assert.match(await rejected(['restart']), /CUSTOMER_AGENT_PROFILE/u);
          assert.deepEqual(pids(), identities);
          await assertRetained();
        } finally { writeFileSync(config, original); writeFileSync(desktopFile, desktopBefore); }
      });
      assert.match(await rejected(released), /belongs to another runtime release/u);
      assert.deepEqual(pids(), identities);
      await assertRetained();
      if (mac) await startup.test('a stale API cannot start a replacement worker', async () => {
        await stopProcess('worker');
        const log = path.join(root, 'logs/worker.log');
        renameSync(log, log + '.previous');
        await withFile(config, 'CUSTOMER_AGENT_QUERY_MODE=unified\n', async () => {
          await rejectHandoff(/query mode/u);
          assert.equal(existsSync(log), false);
        });
      });
      await stopChildren();
    });
    await t.test('opt-in password login through the supervised runtime preserves grants for both accounts', async () => {
      supervisor = launch([...released, '--foreground'], passwordEnvironment);
      await waitForForeground(supervisor);
      await checkServices(command => command.startsWith(`${process.execPath} ${release}/`));
      await assertRetained();
      if (mac) {
        assert.ok(admin);
        const before = pids();
        const apiRecord = path.join(PID_DIRECTORY, 'api.json');
        const record = readProcess('api');
        assert.ok(record);
        const command = process.execPath + ' ' + release + '/apps/api/dist/main.js';
        await withFile(apiRecord, JSON.stringify({ ...record, command }), () => rejectHandoff(/API database target/iu, 'pilot'));
        const access = /password identity not ready/iu;
        await admin.query('ALTER ROLE stack_intake_business CONNECTION LIMIT 0');
        try {
          assert.equal((await requestCode('pilot-seat')).status, 503);
          assert.equal((await fetch(identityOrigin + '/health')).status, 200);
          assert.equal(await ready(), 503);
          await rejectHandoff(access, 'pilot');
          assert.match(await run(['status']), access);
        } finally { await admin.query('ALTER ROLE stack_intake_business CONNECTION LIMIT -1'); }
        const id = 'obj_' + randomBytes(32).toString('hex');
        const file = path.join(profile.objectStoreDirectory, 'objects', id);
        await admin.query(`INSERT INTO content_intake.objects
          (object_id,actor_id,tenant_id,app_id,object_key,sha256,bytes,mime,purpose,received_at)
          VALUES ($1,'enabler','tenant-a','app-a',$2,$3,2,'application/json','review-package',now())`,
        [id, 'intake/' + id, createHash('sha256').update('{}').digest('hex')]);
        await rejectHandoff(/object/iu, 'pilot');
        writeFileSync(file, '[]');
        await rejectHandoff(/object/iu, 'pilot');
        writeFileSync(file, '{}');
        await startPilot();
        assert.deepEqual(pids(), before);
        assert.equal(await ready(), 204);
        await assertRetained();
      }
      assert.equal((await requestCode('pilot-unregistered')).status, 401);
      assert.equal((await requestCode('synthetic_agent')).status, 401);
      const beforeDrift = await codeFor('pilot-seat');
      writeProfile({ ...profile, databaseName: 'second_test' });
      try {
        const { passwordBindingAllowedFromStack } = await import('./seat-binding-lookup.ts');
        assert.equal(await passwordBindingAllowedFromStack(seat.out_binding_id), true);
        assert.equal((await requestCode('pilot-seat')).status, 401);
        assert.equal(await swap(beforeDrift), 401);
      } finally { writeProfile(profile); }
      assert.equal(await swap(beforeDrift), 401);
      const pending = await codeFor('pilot-seat');
      chmodSync(accountsFile, 0o644);
      try {
        if (mac) assert.equal(await ready(), 503);
        assert.equal((await requestCode('pilot-seat')).status, 503);
        assert.equal(await swap(pending), 401);
      } finally { chmodSync(accountsFile, 0o600); }
      assert.equal(await swap(pending), 401);
      if (mac) assert.equal(await ready(), 204);
      const login = 'CUSTOMER_AGENT_DESKTOP_LOGIN_MODE=account ';
      expectPilot(supervisor.output());
      function expectPilot(output: string) {
        assert.match(output, /CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE=faq-v2 /u);
        assert.equal(output.includes(login), mac);
      }
      const checkFile = () => {
        const saved = JSON.parse(readFileSync(desktopFile, 'utf8'));
        assert.equal(saved.contentIntake, 'faq-v2');
        assert.equal(saved.loginMode, mac ? 'account' : undefined);
      };
      const handoff = await run(['desktop']);
      try {
        expectPilot(handoff);
        checkFile();
        writeFileSync(desktopFile, desktopBefore);
        assert.equal((await run(['packaged-profile'])).trim(), desktopFile);
        checkFile();
      } finally { writeFileSync(desktopFile, desktopBefore); }
      for (const [username, userId, role] of [
        ['pilot-seat', seat.out_user_id, 'agent'],
        ['pilot-master', masterUser, 'owner'],
      ] as const) {
        const code = await codeFor(username);
        const verifier = randomBytes(32).toString('base64url');
        const login = await post(requestsUrl, {
          client_challenge: createHash('sha256').update(verifier).digest('base64url'), challenge_method: 'S256',
        });
        assert.equal(login.status, 201);
        const ticket = await login.json();
        const loginId = field(ticket, 'login_id');
        const authorizeUrl = field(ticket, 'authorize_url');
        const state = new URL(authorizeUrl).searchParams.get('state');
        assert.ok(state);
        const callback = new URL('/v1/auth/callback', apiOrigin);
        callback.search = new URLSearchParams({ state, code }).toString();
        assert.equal((await fetch(callback)).status, 200);
        const exchanged = await post(`${requestsUrl}/${loginId}/exchange`, { client_verifier: verifier });
        assert.equal(exchanged.status, 200);
        const token = field(await exchanged.json(), 'access_token');
        const me = await fetch(`${apiOrigin}/v1/auth/me`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(me.status, 200);
        const account = await me.json();
        assert.equal(field(account, 'user_id'), userId);
        assert.equal(field(account, 'role'), role);
      }
      await assertRetained();
      await stopProcess('worker');
      assert.equal(await supervisor.exited, 1, supervisor.output());
      assert.match(supervisor.output(), /foreground child worker exited/u);
      supervisor = undefined;
      assertNoChildren();
      await assertRetained();
    });
    if (mac) await t.test('Mac password profile preserves identity on restart and cold startup', async () => {
      assert.ok(admin);
      const restart = ['restart', ...released.slice(1)];
      await startPilot();
      const ids = pids();
      await rejected(restart);
      assert.deepEqual(pids(), ids);
      const code = await codeFor('pilot-seat');
      const pg = boot();
      await admin.end();
      admin = undefined;
      const pinned = JSON.stringify({ ...profile, version: 2, identityMode: 'password' });
      writeFileSync(profileFile, pinned);
      try {
        const { loadStackProfile } = await import('../ops/backup-set.mjs');
        assert.equal(loadStackProfile({ stackRoot: root }).databaseName, databaseName);
        const result = await run(restart);
        assert.match(result, /seed: skipped \(--existing-database\)/u);
        assert.match(result, /CUSTOMER_AGENT_DESKTOP_LOGIN_MODE=account/u);
        assert.notEqual(boot(), pg);
        assert.ok(pids().every(pid => pid && !ids.includes(pid)));
        assert.equal(await swap(code), 401);
        assert.equal(await swap(await codeFor('pilot-seat')), 200);
        const live = [boot(), ...pids()];
        const refuse = async (args = restart) => {
          await rejected(args);
          assert.deepEqual([boot(), ...pids()], live);
        };
        for (const action of ['start', 'restart']) {
          await refuse([action]);
          await refuse([action, '--no-seed']);
        }
        await withoutEntry(pilotApi, refuse);
        chmodSync(accountsFile, 0o644);
        try { await refuse(); } finally { chmodSync(accountsFile, 0o600); }
        for (const [file, value] of [
          [config, 'CONTENT_INTENT_ID=conflict'],
          [config, 'CUSTOMER_AGENT_PROFILE=production'],
          [config, 'DB_CONNECTION_TIMEOUT_MS=invalid'],
          [config, 'CUSTOMER_AGENT_PILOT_IDENTITY_MODE=password'],
          [path.join(cluster.data, 'postgresql.auto.conf'), 'port = 42996'],
        ] as const) {
          await withFile(file, readFileSync(file, 'utf8') + '\n' + value + '\n', refuse);
        }
        assert.equal(await ready(), 204);
        await run(['stop']);
        for (const command of ['desktop', 'packaged-profile']) {
          assert.match(await rejected([command]), /password identity/u);
        }
        assert.deepEqual(readFileSync(desktopFile), desktopBefore);
        await withoutBinding(() => denied(/password identity not ready/iu, environment, current));
        assert.equal(cluster.state(), 'stopped');
        assert.match(await run(released), /CUSTOMER_AGENT_DESKTOP_LOGIN_MODE=account/u);
        assert.equal(await swap(await codeFor('pilot-master')), 200);
        assert.equal(readFileSync(profileFile, 'utf8'), pinned);
        await run(['packaged-profile']);
        assert.equal(JSON.parse(readFileSync(desktopFile, 'utf8')).loginMode, 'account');
      } finally {
        await stopChildren();
        writeFileSync(profileFile, profileBefore);
        writeFileSync(desktopFile, desktopBefore);
        admin = await connect();
      }
      await assertRetained();
      assert.match(await rejected(['start']), /named database/u);
      assertNoChildren();
      await assertRetained();
    });
    await t.test('unknown ledger and physical drift fail before launching runtime children', async () => {
      assert.ok(admin);
      await admin.query("UPDATE customer_agent_meta.schema_migrations SET migration_sha256=repeat('0',64) WHERE position=81");
      await denied();
      assert.equal((await admin.query('SELECT migration_sha256 FROM customer_agent_meta.schema_migrations WHERE position=81')).rows[0]?.migration_sha256, '0'.repeat(64));
      await admin.query('UPDATE customer_agent_meta.schema_migrations SET migration_sha256=$1 WHERE position=81', [retained.ledger.find(row => row.position === 81)?.migration_sha256]);
      await admin.query('REVOKE EXECUTE ON FUNCTION public.content_question_hash(jsonb) FROM intake_runtime_fn_owner');
      await denied();
      await admin.query('GRANT EXECUTE ON FUNCTION public.content_question_hash(jsonb) TO intake_runtime_fn_owner');
      assert.equal((await verifyAppliedDatabaseMigrations(admin)).migrationCount, currentMigrationCount);
    });
    const main = 'apps/api/dist/main.js';
    const invalidEntry = /Runtime release entry must be a regular file/u;
    async function rejectEntry(file: string, reason: RegExp, link?: string) {
      const entry = path.join(release, file);
      await withoutEntry(entry, async () => {
        if (link) symlinkSync(path.join(repository, link), entry);
        await denied(reason, environment, current);
      });
    }
    await t.test('dirty and incomplete releases fail before launching children', async () => {
      const tracked = path.join(release, 'VERSION');
      await withFile(tracked, 'dirty\n', () => denied(/Runtime release must be clean/u, environment, current));
      await rejectEntry(main, invalidEntry);
      await assertRetained();
    });
    await t.test('mismatched Git identity, symlinked entry and foreign workspace dependency fail closed', async () => {
      const wrongName = path.join(root, 'wrong-release-name');
      renameSync(release, wrongName);
      try { await denied(/Runtime release directory must match its full Git SHA/u, environment, wrongName); }
      finally { renameSync(wrongName, release); }
      await rejectEntry(main, invalidEntry, main);
      await rejectEntry('apps/api/node_modules/@customer-agent/contracts', /Runtime workspace dependency escapes its release/u, 'packages/contracts');
      await assertRetained();
    });
    if (mac) await t.test('password pilot cannot fall back to an unbound API entry', async () => {
      const reject = () => denied(/API database target/u, passwordEnvironment, current);
      await withoutEntry(pilotApi, async () => {
        await reject();
        symlinkSync(path.basename(main), pilotApi);
        await reject();
      });
      await assertRetained();
    });
    if (mac) for (const change of ['PG restart', 'same-name replacement']) {
      await t.test(`old API and password listener refuse ${change} at the same address`, async (changed) => {
        assert.ok(admin);
        const name = 'pilot-seat';
        const account = buildAccount(name, seat.out_binding_id, password);
        writeFileSync(accountsFile, JSON.stringify([
          { ...account, initialPasswordRequired: true }, buildAccount('pilot-master', masterBinding, password),
        ]));
        const original = readFileSync(accountsFile);
        const firstChange = () => post(`${identityOrigin}/password/first-change`, {
          username: name, currentPassword: password, newPassword: password + 'x',
        });
        await startPilot();
        const identity = readProcess('identity');
        assert.ok(identity);
        assert.equal((await requestCode(name)).status, 409);
        const code = await codeFor('pilot-master');
        const api = readProcess('api');
        assert.ok(api);
        const login = async () => (await post(requestsUrl, {
          client_challenge: randomBytes(32).toString('base64url'), challenge_method: 'S256',
        })).status;
        assert.equal(await login(), 201);
        await stopProcess('worker');
        await admin.end();
        if (change === 'PG restart') {
          cluster.stop();
          const live = pids();
          assert.match(await rejected(released, passwordEnvironment), /PostgreSQL must already be running/u);
          assert.equal(cluster.state(), 'stopped');
          assert.deepEqual(pids(), live);
          cluster.ensureRunning();
        } else {
          const owner = await connect('postgres');
          try {
            await owner.query('SELECT pg_terminate_backend(pid,3000) FROM pg_stat_activity WHERE datname=$1', [databaseName]);
            await owner.query('ALTER DATABASE existing_synthetic_test RENAME TO previous_test');
            await owner.query('ALTER DATABASE second_test RENAME TO existing_synthetic_test');
          } finally { await owner.end(); }
        }
        admin = await connect();
        await assertRetained();
        assert.ok(isOwnedProcessLive(identity));
        assert.equal(await ready(), 503);
        assert.deepEqual([
          (await requestCode('pilot-master')).status,
          await swap(code),
          (await firstChange()).status,
        ], [401, 401, 401]);
        assert.ok(original.equals(readFileSync(accountsFile)));
        await changed.test('the old API rejects login without writing to the replacement', async () => {
          assert.ok(admin);
          const database = admin;
          const requests = async () => (await database.query<{ count: number }>('SELECT count(*)::int FROM backend_identity.login_requests')).rows[0]!.count;
          const before = await requests();
          const status = await login();
          const readiness = (await fetch(apiOrigin + '/ready')).status;
          assert.ok(isOwnedProcessLive(api));
          assert.deepEqual({ status, readiness, writes: await requests() - before }, { status: 503, readiness: 503, writes: 0 });
        });
        await stopProcess('api');
        await rejectHandoff(/password identity not ready/iu, 'partial');
        assert.match(await rejected(released, passwordEnvironment), /Changing the identity service/u);
        await stopProcess('identity');
        await startPilot();
        assert.equal(await login(), 201);
        assert.equal((await firstChange()).status, 204);
        const fresh = await codeFor('pilot-master');
        assert.equal(await swap(fresh), 200);
        await stopProcess('api');
        await rejectHandoff(/API not running/u, 'partial');
        await stopProcess('identity');
        await rejectHandoff(/identity listener/u, 'partial');
        await stopChildren();
      });
    }
    if (mac) await t.test('no-seed leaves pilot bindings and store membership intact', async () => {
      const result = await run(['start', '--no-seed']);
      assert.deepEqual(await snapshot(), retained);
      assert.match(result, /seed: skipped/u);
    });
  } finally {
    await stopChildren();
    if (supervisor) {
      supervisor.child.kill('SIGTERM');
      await supervisor.exited;
    }
    await admin?.end();
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.CUSTOMER_AGENT_STACK_ROOT;
    else process.env.CUSTOMER_AGENT_STACK_ROOT = previousRoot;
  }
});

test('normal start and restart retain their preparation defaults', {
  skip: process.env.CUSTOMER_AGENT_STACK_PG15_INTEGRATION !== '1', timeout: 180_000,
}, async () => {
  const root = realpathSync(mkdtempSync('/tmp/stack-prepare-'));
  const environment = { ...process.env, CUSTOMER_AGENT_PILOT_IDENTITY_MODE: undefined, CUSTOMER_AGENT_STACK_ROOT: root, CUSTOMER_AGENT_DESKTOP_USERDATA: path.join(root, 'desktop') };
  writeFileSync(path.join(root, 'password-accounts.json'), JSON.stringify([
    ...['agent', 'coach', 'quality', 'owner'].map((role) => buildAccount(role, `synthetic_${role}`, 'synthetic-normal-start-password')),
  ]));
  const run = (...args: string[]) => runCli(args, environment, 0);
  let service: ReturnType<typeof launch> | undefined;
  try {
    const first = await run('start');
    assert.ok(first.includes(`seeded ${SYNTHETIC_SCRIPT_IDS.length} scripts`), first);
    assert.ok(existsSync(path.join(root, 'profile.json')));
    assert.ok(existsSync(path.join(root, 'desktop/synthetic-stack.json')));
    const restart = await run('restart');
    assert.match(restart, /seed: already published/u);
    assert.match(restart, /ready:/u);
    if (mac) {
      await run('stop');
      service = launch(['start', '--foreground'], environment);
      await waitForForeground(service);
      const stop = await run('stop');
      assert.equal(await service.exited, 1, service.output());
      for (const name of [...services].reverse()) assert.ok(stop.includes(name + ': stopped (pid'), stop);
      assert.doesNotMatch(service.output(), /\[stack\] (worker|api|identity):/u);
    }
  } finally {
    if (service?.child.exitCode === null) {
      service.child.kill();
      await service.exited;
    }
    await run('stop');
    rmSync(root, { recursive: true, force: true });
  }
});
