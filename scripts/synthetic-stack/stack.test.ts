import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { seedReferenceData } from './bootstrap.ts';
import { createIdentityProvider } from './identity-provider.ts';
import { createSeatPasswordFile } from '../../apps/api/src/content-intake/seat-password-file.ts';
import { createPasswordIdentityServer } from './password-identity-server.ts';
import { buildAccount, identityProcessEnvironment, isAdmittedHost, loadPasswordAccounts } from './identity-admission.ts';
import { SYNTHETIC_CONTENT_CSV, SYNTHETIC_SCRIPT_IDS, SYNTHETIC_SOURCES, scriptScope } from './content.ts';
import { bindMenokinTestIdentities } from './menokin-test-binding.ts';
import {
  DEFAULT_STACK_ROOT,
  DESKTOP_APP_NAME,
  PRODUCTION_STACK_ROOT,
  WSL_TEST_STACK_ROOT,
  defaultDesktopUserDataDirectory,
  desktopPackagedProfilePath,
  writeDesktopPackagedProfile,
  PID_DIRECTORY, PREFERRED_PORTS, STACK_ROOT, apiEnvironment, loadApiStackConfig, loadContentStackConfig,
  mergeStackOverrides, parseApiEnvFile, parseContentEnvFile, parseFeishuEnvFile,
  parseStackProfile, readProfile, shouldSeedSyntheticCatalog, stackEnvironmentForRoot,
  stackApiEnvironment, stackPortOffset, stackPortPairForRoot, validateStackDatabaseConfig,
} from './profile.ts';
import { RUNTIME_PORT_PAIRS, isReservedSyntheticPort } from '../../apps/desktop/src/shared/runtime-ports.ts';
import {
  forgetProcess, isAlive, isOwnedProcessLive, pidIsAlive, portInUse, processCommandLine,
  processSignature, readProcess, recordProcess, stopProcess,
} from './process.ts';
import { catalogReferences, isCatalogReference } from '../../apps/desktop/src/shared/synthetic-catalog.ts';

function queryable(handler: (sql: string, params?: unknown[]) => readonly Record<string, unknown>[]) {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: readonly T[] }> {
      return { rows: handler(sql, params) as readonly T[] };
    },
  };
}

describe('synthetic seed content', () => {
  it('declares a scope for every row that the catalog can label', () => {
    const header = SYNTHETIC_CONTENT_CSV.toString('utf8').split('\n')[0]!.split(',');
    const refIndex = header.indexOf('product_scope_refs');
    const typeIndex = header.indexOf('product_scope_type');
    assert.notEqual(refIndex, -1);
    assert.notEqual(typeIndex, -1);
    for (const scriptId of SYNTHETIC_SCRIPT_IDS) {
      const scope = scriptScope(scriptId);
      if (scope.type === 'storewide') {
        assert.equal(scope.refs.length, 0, `${scriptId} storewide must not carry refs`);
        continue;
      }
      assert.ok(scope.refs.length > 0, `${scriptId} ${scope.type} must carry refs`);
      for (const reference of scope.refs) {
        assert.ok(isCatalogReference(reference), `${scriptId} references an unknown catalog id: ${reference}`);
      }
    }
  });

  it('keeps every catalog reference contract-safe', () => {
    const references = catalogReferences();
    for (const reference of references) assert.match(reference, /^[A-Za-z0-9_-]{1,128}$/);
    assert.equal(new Set(references).size, references.length);
  });

  it('marks campaign rows with a bounded window', () => {
    const lines = SYNTHETIC_CONTENT_CSV.toString('utf8').trim().split('\n');
    const header = lines[0]!.split(',');
    const categoryIndex = header.indexOf('category');
    const toIndex = header.indexOf('effective_to');
    for (const line of lines.slice(1)) {
      const cells = line.split(',');
      if (cells[categoryIndex] !== 'campaign') continue;
      assert.notEqual(cells[toIndex], '', `campaign row ${cells[0]} needs effective_to`);
    }
  });
});

describe('synthetic stack reconciliation', () => {
  it('refuses to reuse a source whose tenant was written before actor binding', async () => {
    const sourceTenants = new Map(SYNTHETIC_SOURCES.map(source => [source.source_version_id, 'default']));
    const client = queryable(sql => {
      if (sql.includes('SELECT source_version_id, tenant_id')) {
        return [...sourceTenants].map(([source_version_id, tenant_id]) => ({ source_version_id, tenant_id }));
      }
      return [];
    });

    await assert.rejects(
      seedReferenceData(client),
      /expected tenant-menokin.+Destroy and rebuild the synthetic stack/u,
    );
  });

  it('refuses to accept identities under a different current privacy notice', async () => {
    const client = queryable(sql => {
      if (sql.includes('SELECT source_version_id, tenant_id')) {
        return SYNTHETIC_SOURCES.map(source => ({
          source_version_id: source.source_version_id,
          tenant_id: 'tenant-menokin',
        }));
      }
      if (sql.includes("WHERE status = 'current'")) {
        return [{
          notice_version: 'another-current-notice',
          notice_text: 'another notice',
          content_hash: 'a'.repeat(64),
        }];
      }
      return [];
    });

    await assert.rejects(
      seedReferenceData(client),
      /requires synthetic-stack-notice-v1 as its current privacy notice; found another-current-notice/u,
    );
  });

  it('refuses to downgrade an existing store-set before writing grants', async () => {
    const statements: string[] = [];
    const client = queryable((sql, params) => {
      statements.push(sql);
      if (sql.includes('SELECT version FROM content_intake.store_set_current')) {
        return [{ version: '2' }];
      }
      if (sql.includes('INSERT INTO content_intake.store_set_current')) {
        assert.deepEqual(params, ['tenant-menokin', 'app-customer-agent']);
      }
      return [];
    });

    await assert.rejects(
      bindMenokinTestIdentities(client, 'customer_agent_synthetic'),
      /store-set version 2; expected 1.+Destroy and rebuild the synthetic stack/u,
    );
    assert.equal(statements.some(sql => sql.includes('INSERT INTO content_intake.grants')), false);
  });
});

describe('stack profile', () => {
  it('builds loopback-only API environment with distinct login roles', () => {
    const profile = {
      version: 1, environment: 'synthetic-local', createdAt: new Date().toISOString(), stackRoot: '/tmp/stack',
      apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101',
      apiPort: 43100, identityPort: 43101, databaseName: 'db', pgPort: 43199,
      pgSocketDirectory: '/tmp/socket', objectStoreDirectory: '/tmp/objects', clientId: 'desk_x',
    } as const;
    const environment = apiEnvironment(profile);
    assert.equal(environment.CUSTOMER_AGENT_PROFILE, 'formal-dev');
    assert.equal(environment.CUSTOMER_AGENT_STACK_ROOT, profile.stackRoot);
    assert.equal(apiEnvironment(profile, { CUSTOMER_AGENT_STACK_ROOT: '/tmp/other' }).CUSTOMER_AGENT_STACK_ROOT, profile.stackRoot);
    assert.equal(environment.CUSTOMER_AGENT_API_HOST, '127.0.0.1');
    assert.equal(environment.SYNTHETIC_IDENTITY_PROVIDER_ORIGIN, 'http://127.0.0.1:43101');
    const logins = ['DATABASE_URL', 'CONTENT_ADMIN_DATABASE_URL', 'AUTH_DATABASE_URL', 'CONTENT_REVIEW_DATABASE_URL', 'CONTENT_WORKER_DATABASE_URL']
      .map((key) => new URL(String(environment[key])).username);
    assert.equal(new Set(logins).size, logins.length, 'each pool must use its own login role');
    assert.ok(logins.every((login) => login.startsWith('stack_')));
    assert.equal(new URL(String(environment.INTAKE_BUSINESS_DATABASE_URL)).username, 'stack_intake_business');
    assert.equal(new URL(String(environment.INTAKE_USAGE_DATABASE_URL)).username, 'stack_intake_usage');
    assert.equal(new URL(String(environment.INTAKE_WORKER_DATABASE_URL)).username, 'stack_intake_worker');
    assert.notEqual(environment.IDEMPOTENCY_HMAC_KEYS, undefined);
    assert.notEqual(environment.LOG_HASH_KEY, undefined);
  });

  it('enables Feishu OAuth while keeping the loopback password origin', () => {
    const profile = {
      version: 1, environment: 'synthetic-local', createdAt: new Date().toISOString(), stackRoot: '/tmp/stack',
      apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101',
      apiPort: 43100, identityPort: 43101, databaseName: 'db', pgPort: 43199,
      pgSocketDirectory: '/tmp/socket', objectStoreDirectory: '/tmp/objects', clientId: 'desk_x',
    } as const;
    const feishu = parseFeishuEnvFile([
      'AUTH_MODE=feishu',
      'FEISHU_APP_ID=cli_aaaaaaaaaaaaaaaa',
      'FEISHU_APP_SECRET=test-feishu-secret-material-0001',
      'FEISHU_REDIRECT_URI=https://oauth.test.invalid/v1/auth/callback',
      'FEISHU_BINDINGS=ou_abcdef:agent',
    ].join('\n'));
    const environment = apiEnvironment(profile, {}, feishu);
    assert.equal(environment.AUTH_MODE, 'feishu');
    assert.equal(environment.SYNTHETIC_IDENTITY_PROVIDER_ORIGIN, 'http://127.0.0.1:43101');
    assert.equal(environment.FEISHU_APP_ID, 'cli_aaaaaaaaaaaaaaaa');
  });

  it('writes only loopback origins to the packaged desktop profile', () => {
    // The packaged file path is fixed by Electron's userData directory; assert
    // the location and the exact shape without disturbing a real installation.
    const packagedPath = desktopPackagedProfilePath();
    assert.match(path.basename(packagedPath), /^synthetic-stack\.json$/u);
    assert.ok(packagedPath.includes('客服话术浮窗 Demo'));
    if (process.platform === 'darwin') {
      assert.ok(packagedPath.includes('Library/Application Support'));
    } else if (process.platform === 'win32') {
      assert.ok(packagedPath.includes('AppData'));
    } else {
      assert.ok(packagedPath.includes('.config'));
    }
    const source = readFileSync(new URL('./profile.ts', import.meta.url), 'utf8');
    const start = source.indexOf('export function writeDesktopPackagedProfile');
    assert.notEqual(start, -1);
    // Bound the slice at the next top-level declaration so unrelated helpers
    // (which legitimately build DSNs) are not mistaken for profile content.
    const rest = source.slice(start);
    const end = rest.indexOf('\nexport function apiEnvironment');
    const written = end === -1 ? rest : rest.slice(0, end);
    for (const key of ['mode', 'apiOrigin', 'identityOrigin']) assert.ok(written.includes(key), `packaged profile must carry ${key}`);
    for (const forbidden of ['access_token', 'DATABASE_URL', 'IDEMPOTENCY_HMAC', 'LOG_HASH_KEY']) {
      assert.equal(written.includes(forbidden), false, `packaged profile must not carry ${forbidden}`);
    }
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    const desktop = stack.slice(stack.indexOf('function commandDesktop()'));
    assert.ok(desktop.includes('writeDesktopPackagedProfile(profile)'), 'desktop handoff must refresh the packaged profile');
    assert.ok(stack.includes("case 'packaged-profile': commandPackagedProfile()"), 'packaged-profile must print the userData file path');
    assert.match(stack, /<start \[--no-seed\] \[--foreground\] \[--existing-database \[--runtime-release <absolute-release>\]\]\|stop\|restart\|status\|destroy\|desktop\|packaged-profile\|migrate\|anomaly>/u);
    assert.ok(written.includes('desktopPackagedProfilePath(locator)'), 'packaged profile path must be resolved at write time');
  });

  it('bootstraps the recorded database without rewriting the desktop profile', () => {
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    const start = stack.indexOf('async function commandMigrate()');
    assert.notEqual(start, -1);
    const rest = stack.slice(start);
    const end = rest.indexOf('\nasync function commandAnomaly');
    const body = end === -1 ? rest : rest.slice(0, end);
    assert.ok(body.includes('bootstrapDatabase('), 'migrate must bootstrap the recorded database');
    assert.ok(body.includes('syntheticReferenceData: false'), 'migrate must not seed synthetic reference data');
    assert.ok(body.includes('resolveProfile(undefined, { reuse: true })'), 'migrate must reuse the recorded profile');
    assert.ok(body.includes("cluster.state() !== 'running'"), 'migrate must refuse to start postgres');
    for (const forbidden of [
      'writeProfile(',
      'writeDesktopPackagedProfile(',
      'commandStop(',
      'startProcesses(',
      'waitReady(',
      'ensureRunning(',
    ]) {
      assert.equal(body.includes(forbidden), false, `migrate must not call ${forbidden}`);
    }
  });

  it('keeps synthetic reference validation out of no-seed startup', () => {
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    const bootstrap = readFileSync(new URL('./bootstrap.ts', import.meta.url), 'utf8');
    assert.ok(
      stack.includes('bootstrapDatabase(database, { syntheticReferenceData: !noSeed })'),
      'startup must gate synthetic reference data on the seed decision',
    );
    assert.match(bootstrap, /if \(syntheticReferenceData\) steps\.push\(await seedReferenceData\(client\)\)/u);
  });

  it('refuses production destroy before stopping any owned process', () => {
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    const start = stack.indexOf('async function commandDestroy()');
    const end = stack.indexOf('\nfunction commandDesktop()', start);
    const body = stack.slice(start, end);
    assert.ok(body.indexOf('stackEnvironmentForRoot(STACK_ROOT)') < body.indexOf('stopProcess'));
  });

  it('rejects a profile whose declared environment disagrees with its root', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'packaged-profile-environment-'));
    const locator = {
      env: { CUSTOMER_AGENT_DESKTOP_USERDATA: directory },
      platform: 'darwin' as const,
      home: '/tmp/unused-home',
    };
    try {
      assert.throws(() => writeDesktopPackagedProfile({
        version: 1,
        environment: 'wsl-test',
        createdAt: '2026-10-14T00:00:00.000Z',
        stackRoot: '/tmp/synthetic-stack',
        apiOrigin: 'http://127.0.0.1:43110',
        identityOrigin: 'http://127.0.0.1:43111',
        apiPort: 43110,
        identityPort: 43111,
        databaseName: 'customer_agent_synthetic',
        pgPort: 43199,
        pgSocketDirectory: '/tmp/synthetic-stack/data/pg15-socket',
        objectStoreDirectory: '/tmp/synthetic-stack/objects',
        clientId: 'desk_x',
      }, locator), /environment does not match stack root/u);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps an existing faq-v2 marker only for two different loopback origins', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'packaged-profile-'));
    const locator = {
      env: { CUSTOMER_AGENT_DESKTOP_USERDATA: directory },
      platform: 'darwin' as const,
      home: '/tmp/unused-home',
    };
    const file = desktopPackagedProfilePath(locator);
    const profile = {
      version: 1 as const,
      environment: 'synthetic-local' as const,
      createdAt: '2026-10-14T00:00:00.000Z',
      stackRoot: '/tmp/stack',
      apiOrigin: 'http://127.0.0.1:43110',
      identityOrigin: 'http://127.0.0.1:43111',
      apiPort: 43110,
      identityPort: 43111,
      databaseName: 'customer_agent_synthetic',
      pgPort: 43199,
      pgSocketDirectory: '/tmp/socket',
      objectStoreDirectory: '/tmp/objects',
      clientId: 'desk_x',
    };
    try {
      writeFileSync(file, `${JSON.stringify({
        mode: 'synthetic-local',
        apiOrigin: 'http://127.0.0.1:43100',
        identityOrigin: 'http://127.0.0.1:43101',
        contentIntake: 'faq-v2',
      })}\n`);
      writeDesktopPackagedProfile(profile, locator);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
        mode: 'synthetic-local',
        apiOrigin: 'http://127.0.0.1:43110',
        identityOrigin: 'http://127.0.0.1:43111',
        contentIntake: 'faq-v2',
      });

      writeFileSync(file, `${JSON.stringify({
        mode: 'synthetic-local',
        apiOrigin: 'http://127.0.0.1:43100',
        identityOrigin: 'http://127.0.0.1:43101',
      })}\n`);
      writeDesktopPackagedProfile(profile, locator);
      assert.equal('contentIntake' in JSON.parse(readFileSync(file, 'utf8')), false);

      writeFileSync(file, `${JSON.stringify({
        mode: 'synthetic-local',
        apiOrigin: 'http://127.0.0.1:43100',
        identityOrigin: 'http://127.0.0.1:43101',
        contentIntake: 'faq-v2',
      })}\n`);
      assert.throws(() => writeDesktopPackagedProfile({
        ...profile,
        apiOrigin: 'http://127.0.0.1:43100',
        identityOrigin: 'http://127.0.0.1:43100',
        apiPort: 43100,
        identityPort: 43100,
      }, locator), /non-production loopback origins/u);
      assert.equal('contentIntake' in JSON.parse(readFileSync(file, 'utf8')), true);

      writeFileSync(file, `${JSON.stringify({
        mode: 'product-remote',
        contentIntake: 'faq-v2',
        apiOrigin: 'https://api.example.test',
        identityOrigin: 'https://id.example.test',
      })}\n`);
      assert.throws(
        () => writeDesktopPackagedProfile(profile, locator),
        /existing product-remote desktop profile/u,
      );
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).mode, 'product-remote');

      rmSync(file);
      writeDesktopPackagedProfile(profile, locator);
      assert.equal('contentIntake' in JSON.parse(readFileSync(file, 'utf8')), false);

      writeFileSync(file, `${JSON.stringify({ mode: 'synthetic-offline' })}\n`);
      writeDesktopPackagedProfile(profile, locator);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).mode, 'synthetic-local');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('follows Electron Linux userData, including XDG_CONFIG_HOME', () => {
    const linuxHome = '/home/operator';
    assert.equal(
      defaultDesktopUserDataDirectory({ platform: 'linux', home: linuxHome, env: {} }),
      path.join(linuxHome, '.config', DESKTOP_APP_NAME),
    );
    assert.equal(
      desktopPackagedProfilePath({
        platform: 'linux',
        home: linuxHome,
        env: { XDG_CONFIG_HOME: '/var/xdg' },
      }),
      path.join('/var/xdg', DESKTOP_APP_NAME, 'synthetic-stack.json'),
    );
    assert.equal(
      desktopPackagedProfilePath({
        platform: 'linux',
        home: linuxHome,
        env: {
          XDG_CONFIG_HOME: '/var/xdg',
          CUSTOMER_AGENT_DESKTOP_USERDATA: '/tmp/explicit-userdata',
        },
      }),
      path.join('/tmp/explicit-userdata', 'synthetic-stack.json'),
    );
  });

  it('rejects a profile file that is not the current version or root', () => {
    const base = {
      version: 1 as const,
      environment: 'synthetic-local' as const,
      createdAt: '2026-09-30T00:00:00.000Z',
      stackRoot: STACK_ROOT,
      apiOrigin: 'http://127.0.0.1:43100',
      identityOrigin: 'http://127.0.0.1:43101',
      apiPort: 43100,
      identityPort: 43101,
      databaseName: 'customer_agent_synthetic',
      pgPort: 43199,
      pgSocketDirectory: path.join(STACK_ROOT, 'data', 'pg15-socket'),
      objectStoreDirectory: path.join(STACK_ROOT, 'objects'),
      clientId: 'desk_x',
    };
    assert.throws(() => parseStackProfile({ ...base, version: 2 }, STACK_ROOT), /version|malformed/u);
    assert.throws(() => parseStackProfile({ ...base, stackRoot: '/tmp/other' }, STACK_ROOT), /root mismatch/u);
    assert.throws(
      () => parseStackProfile({ ...base, apiOrigin: 'http://127.0.0.1:43100/admin' }, STACK_ROOT),
      /origins do not match/u,
    );
    assert.throws(
      () => parseStackProfile({ ...base, apiOrigin: 'not-a-url' }, STACK_ROOT),
      /apiOrigin must be a valid URL/u,
    );
  });
});

describe('process ownership', () => {
  it('records and re-reads the current process signature', () => {
    const name = `probe-${String(process.pid)}`;
    const record = recordProcess(name, process.pid, 'node --test');
    try {
      assert.equal(record.pid, process.pid);
      assert.equal(isOwnedProcessLive(record), true);
      assert.deepEqual(readProcess(name)?.signature, processSignature(process.pid));
    } finally {
      forgetProcess(name);
    }
    assert.equal(readProcess(name), undefined);
  });

  it('refuses to signal a stale record instead of killing an unrelated pid', async () => {
    // PID_DIRECTORY is resolved at import time, so this exercises the real
    // directory with a name no other test or run uses.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(PID_DIRECTORY, { recursive: true, mode: 0o700 });
    const name = `ghost-${String(process.pid)}`;
    // pid 1 exists but its signature will never match a forged record, so the
    // stop path must drop the record and leave the process alone.
    const forged = { name, pid: 1, signature: 'not-a-real-signature', startedAt: '', command: '' };
    writeFileSync(path.join(PID_DIRECTORY, `${name}.json`), JSON.stringify(forged));
    assert.equal(isAlive(1), true);
    const result = await stopProcess(name);
    assert.match(result, /no longer matches/);
    assert.equal(readProcess(name), undefined);
    assert.equal(isAlive(1), true, 'an unrelated process must not be signalled');
  });

  it('reports a free and a busy loopback port', async () => {
    const { createServer } = await import('node:net');
    const free = createServer();
    await new Promise<void>((resolve) => { free.listen(0, '127.0.0.1', resolve); });
    const freeAddress = free.address();
    assert.ok(freeAddress !== null && typeof freeAddress === 'object');
    const freePort = freeAddress.port;
    await new Promise<void>((resolve) => { free.close(() => resolve()); });
    assert.equal(await portInUse(freePort), false);

    const busy = createServer();
    await new Promise<void>((resolve) => { busy.listen(0, '127.0.0.1', resolve); });
    const busyAddress = busy.address();
    assert.ok(busyAddress !== null && typeof busyAddress === 'object');
    assert.equal(await portInUse(busyAddress.port), true);
    await new Promise<void>((resolve) => { busy.close(() => resolve()); });
  });

  it('rejects an unsafe process name', () => {
    assert.throws(() => recordProcess('../escape', process.pid, 'x'), /Unsafe process name/);
  });

  it('keeps the marker file out of the seed path', () => {
    // Guard against accidentally writing stack state into the repository.
    assert.equal(existsSync(path.join(process.cwd(), 'profile.json')), false);
  });
});

describe('anomaly checks', () => {
  it('refuses to put non-Latin-1 text into an Authorization header', async () => {
    const { requireHeaderByteString } = await import('./header-bytes.ts');
    assert.doesNotThrow(() => requireHeaderByteString('token', 'a'.repeat(43)));
    assert.throws(() => requireHeaderByteString('token', '什么时候发货'), /U\+4ec0/);
  });

  it('keeps rollback staleness on the desktop adapter, not raw adoption HTTP', () => {
    const check = readFileSync(new URL('./anomaly-check.ts', import.meta.url), 'utf8');
    const adapter = readFileSync(new URL('../../apps/desktop/tests/unit/stack-desktop-adapter.ts', import.meta.url), 'utf8');
    const rollback = readFileSync(new URL('../../apps/desktop/tests/unit/stack-anomaly-rollback.test.ts', import.meta.url), 'utf8');
    assert.match(adapter, /ProductSearch/);
    assert.match(adapter, /ProductAnnounce/);
    assert.match(check, /stack-anomaly-rollback\.test\.ts/);
    assert.match(rollback, /code: 'STALE'/);
    assert.match(rollback, /CUSTOMER_AGENT_STACK_ANOMALY/);
    assert.equal(rollback.includes("fetch(`${profile.apiOrigin}/v1/events/adoption`"), false);
    assert.equal(check.includes("search(await loginAs"), false);
  });

  it('reads the source-suspend id from argv[4]', () => {
    const source = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    assert.match(source, /sourceVersionId = process\.argv\[4\]/);
    assert.match(source, /case 'anomaly': await commandAnomaly\(process\.argv\[3\]\)/);
  });
});

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => { if (error) reject(error); else resolve(port); });
    });
    server.on('error', reject);
  });
}

async function issuedPasswordCode(response: Response): Promise<string> {
  assert.equal(response.status, 200);
  const issued: unknown = await response.json();
  assert.ok(issued && typeof issued === 'object');
  const code: unknown = Reflect.get(issued, 'code');
  assert.equal(typeof code, 'string');
  assert.match(code, /^[0-9a-f]{64}$/);
  assert.deepEqual(issued, { code });
  return code;
}

describe('synthetic identity password', () => {
  it('grants a seeded binding and rejects unknown credentials without enumerating', async () => {
    const port = await freeLoopbackPort();
    // The provider no longer has a built-in password; it reads the account file. Pass
    // it explicitly: the module-level default is fixed at import time, so an
    // environment variable set inside a test would have no effect.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-accounts-'));
    const password = 'probe-password-not-a-default';
    const accountsFile = path.join(dir, 'password-accounts.json');
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', password),
      buildAccount('synthetic_owner', 'synthetic_owner', password),
    ]));
    try {
      const provider = createIdentityProvider({ port, accountsFile });
      const origin = await provider.listen();
      try {
        const ok = await fetch(`${origin}/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'synthetic_agent', password }),
        });
        const agentCode = await issuedPasswordCode(ok);
        const ownerResponse = await fetch(`${origin}/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'synthetic_owner', password }),
        });
        const ownerCode = await issuedPasswordCode(ownerResponse);
        const exchange = (code: string) => fetch(`${origin}/exchange`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
        });
        assert.deepEqual(await (await exchange(agentCode)).json(), { provider: 'synthetic', binding_id: 'synthetic_agent' });
        assert.deepEqual(await (await exchange(ownerCode)).json(), { provider: 'synthetic', binding_id: 'synthetic_owner' });
        const authorize = new URL('/authorize', origin);
        authorize.searchParams.set('state', 'synthetic-state');
        authorize.searchParams.set('redirect_uri', `${origin}/v1/auth/callback`);
        const browser = await fetch(authorize, { redirect: 'manual' });
        assert.equal(browser.status, 302);
        const target = new URL(browser.headers.get('location') ?? '');
        assert.equal(target.searchParams.get('state'), 'synthetic-state');
        assert.equal(target.searchParams.get('code'), 'synthetic_agent');
        assert.deepEqual(await (await exchange('synthetic_agent')).json(), { provider: 'synthetic', binding_id: 'synthetic_agent' });
        const bad = await fetch(`${origin}/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'synthetic_agent', password: 'wrong' }),
        });
        assert.equal(bad.status, 401);
        assert.deepEqual(await bad.json(), { error: 'invalid_credentials' });
        const unknown = await fetch(`${origin}/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'not_a_subject', password }),
        });
        assert.equal(unknown.status, 401);
        assert.deepEqual(await unknown.json(), { error: 'invalid_credentials' });
      } finally {
        await provider.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no longer accepts the historical hardcoded password', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-accounts-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_owner', 'synthetic_owner', 'a-random-one-off-password'),
    ]));
    try {
      const provider = createIdentityProvider({ port, accountsFile });
      const origin = await provider.listen();
      try {
        // This is the string the previous version shipped as a default for every
        // subject, including owner. It must now be rejected.
        const response = await fetch(`${origin}/password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'synthetic_owner', password: 'synthetic-password' }),
        });
        assert.equal(response.status, 401);
      } finally {
        await provider.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a password written after startup and refuses a broken file', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-accounts-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    const first = 'password-before-reload';
    const second = 'password-after-reload';
    const postPassword = async (origin: string, username: string, password: string) => fetch(`${origin}/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', first),
    ]));
    try {
      const provider = createIdentityProvider({ port, accountsFile });
      const origin = await provider.listen();
      try {
        assert.equal((await postPassword(origin, 'synthetic_agent', first)).status, 200);
        writeFileSync(accountsFile, JSON.stringify([
          buildAccount('synthetic_agent', 'synthetic_agent', second),
        ]));
        assert.equal((await postPassword(origin, 'synthetic_agent', first)).status, 401);
        assert.equal((await postPassword(origin, 'synthetic_agent', second)).status, 200);
        writeFileSync(accountsFile, '{');
        assert.equal((await postPassword(origin, 'synthetic_agent', second)).status, 503);
        writeFileSync(accountsFile, JSON.stringify([
          buildAccount('synthetic_agent', 'synthetic_agent', second),
          buildAccount('seatok', 'synthetic_seatok', 'seat-password'),
        ]));
        assert.equal((await postPassword(origin, 'seatok', 'seat-password')).status, 401);
        assert.equal((await postPassword(origin, 'synthetic_agent', second)).status, 200);
        writeFileSync(accountsFile, JSON.stringify([
          buildAccount('synthetic_agent', 'synthetic_agent', second),
          buildAccount('alice', 'synthetic_seat_alice', 'seat-password'),
        ]));
        assert.equal((await postPassword(origin, 'alice', 'seat-password')).status, 401);
      } finally {
        await provider.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts an enabled seat and still refuses a disabled one, without touching the fixed list', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-seat-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    const password = 'seat-password-enabled';
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', password),
      buildAccount('alice', 'synthetic_seat_alice', password),
      buildAccount('bob', 'synthetic_owner', password),
    ]));
    const enabled = new Set(['synthetic_seat_alice']);
    const provider = createIdentityProvider({
      port,
      accountsFile,
      seatBindingEnabled: async (bindingId) => enabled.has(bindingId),
    });
    const origin = await provider.listen();
    const post = (username: string, secret = password) => fetch(`${origin}/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: secret }),
    });
    try {
      const seated = await post('alice');
      const code = await issuedPasswordCode(seated);
      const exchanged = await fetch(`${origin}/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      assert.equal(exchanged.status, 200);
      assert.deepEqual(await exchanged.json(), { provider: 'synthetic', binding_id: 'synthetic_seat_alice' });
      await issuedPasswordCode(await post('synthetic_agent'));
      // A file row whose binding is not the seat id derived from the username.
      assert.equal((await post('bob')).status, 401);
      const codeBeforeDisable = await issuedPasswordCode(await post('alice'));
      enabled.delete('synthetic_seat_alice');
      assert.equal((await post('alice')).status, 401);
      const afterDisable = await fetch(`${origin}/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: codeBeforeDisable }),
      });
      assert.equal(afterDisable.status, 401);
    } finally {
      await provider.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to start when the account file is absent, instead of seeding a default', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-accounts-'));
    try {
      assert.throws(
        () => createIdentityProvider({ port, accountsFile: path.join(dir, 'absent.json') }),
        /identity accounts file is missing/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('password identity server reload', () => {
  it('requires an enabled seat binding and still accepts a seeded account', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'password-identity-seat-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    const password = 'password-server-seat';
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', password),
      buildAccount('alice', 'synthetic_seat_alice', password),
    ]));
    const enabled = new Set(['synthetic_seat_alice']);
    const server = createPasswordIdentityServer({
      port,
      accountsFile,
      seatBindingEnabled: async (bindingId) => enabled.has(bindingId),
    });
    const post = (username: string) => fetch(`http://127.0.0.1:${String(port)}/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    try {
      await server.listen();
      assert.equal((await post('synthetic_agent')).status, 200);
      const seated = await post('alice');
      assert.equal(seated.status, 200);
      enabled.delete('synthetic_seat_alice');
      assert.equal((await post('alice')).status, 401);
      assert.equal((await post('synthetic_agent')).status, 200);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a seat password written after startup and refuses a broken file', async () => {
    const port = await freeLoopbackPort();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'password-identity-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    const first = 'server-password-before';
    const second = 'server-password-after';
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('synthetic_agent', 'synthetic_agent', first),
    ]));
    const postPassword = (username: string, password: string) => fetch(`http://127.0.0.1:${String(port)}/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    try {
      const server = createPasswordIdentityServer({
        port,
        accountsFile,
        bindingAllowed: async (bindingId) => bindingId === 'synthetic_seatok',
      });
      await server.listen();
      try {
        assert.equal((await postPassword('synthetic_agent', first)).status, 200);
        writeFileSync(accountsFile, JSON.stringify([
          buildAccount('synthetic_agent', 'synthetic_agent', second),
          buildAccount('seatok', 'synthetic_seatok', 'seat-password'),
        ]));
        assert.equal((await postPassword('synthetic_agent', first)).status, 401);
        const seated = await postPassword('seatok', 'seat-password');
        assert.equal(seated.status, 200);
        const issued = await seated.json() as { code: string };
        const exchanged = await fetch(`http://127.0.0.1:${String(port)}/exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: issued.code }),
        });
        assert.equal(exchanged.status, 200);
        assert.deepEqual(await exchanged.json(), { provider: 'synthetic', binding_id: 'synthetic_seatok' });
        writeFileSync(accountsFile, '{');
        assert.equal((await postPassword('seatok', 'seat-password')).status, 503);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const [name, createIdentity] of [
  ['default synthetic identity', createIdentityProvider],
  ['dedicated password identity', createPasswordIdentityServer],
] as const) {
  describe(name, () => {
    it('holds codes until first change and binds them to the active credential revision', async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'password-initial-change-'));
      const accountsFile = path.join(dir, 'password-accounts.json');
      const oldPassword = 'old';
      const temporary = ' synthetic-temporary ';
      const reset = ' synthetic-temporary-reset ';
      const replacement = ' synthetic-replacement ';
      writeFileSync(accountsFile, JSON.stringify([
        buildAccount('legacy', 'synthetic_seat_legacy', oldPassword),
        buildAccount('seeded-alias', 'synthetic_owner', temporary),
      ]));
      const file = createSeatPasswordFile(accountsFile);
      const enrolled = { requireInitialChangeIfMissing: true } as const;
      const enabled = new Set(['synthetic_seat_legacy', 'synthetic_seat_alice', 'synthetic_seat_limited']);
      const bindingAllowed = async (binding: string) => enabled.has(binding);
      const server = createIdentity({ port: await freeLoopbackPort(), accountsFile, bindingAllowed });
      try {
        const origin = await server.listen();
        const post = (route: string, body: object) => fetch(`${origin}${route}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const login = (username: string, password: string) => post('/password', { username, password });
        const firstChange = (username: string, currentPassword: string, newPassword: string) =>
          post('/password/first-change', { username, currentPassword, newPassword });
        const invalid = (response: Response) => assert.equal(response.status, 401);
        const exchange = async (reply: Response, binding: string) => {
          const code = await issuedPasswordCode(reply);
          const session = await post('/exchange', { code });
          assert.equal(session.status, 200);
          assert.deepEqual(await session.json(), { provider: 'synthetic', binding_id: binding });
          invalid(await post('/exchange', { code }));
        };
        invalid(await login('legacy', ''));
        await exchange(await login('legacy', oldPassword), 'synthetic_seat_legacy');
        invalid(await firstChange('legacy', oldPassword, replacement));
        invalid(await login('unconfigured', temporary));
        invalid(await login('seeded-alias', temporary));
        await file.upsert('alice', 'synthetic_seat_alice', temporary, enrolled);
        await file.upsert('alice', 'synthetic_seat_alice', reset, enrolled);
        invalid(await login('alice', temporary));
        const firstLogin = await login('alice', reset);
        assert.equal(firstLogin.status, 409);
        assert.deepEqual(await firstLogin.json(), { error: 'password_change_required' });
        await file.upsert('synthetic_agent', 'synthetic_seat_synthetic_agent', temporary, enrolled);
        enabled.add('synthetic_seat_synthetic_agent');
        assert.equal((await login('synthetic_agent', temporary)).status, 409);
        assert.equal((await firstChange('synthetic_agent', temporary, replacement)).status, 204);
        await exchange(await login('synthetic_agent', replacement), 'synthetic_seat_synthetic_agent');
        enabled.delete('synthetic_seat_alice');
        invalid(await login('alice', reset));
        const beforeDeniedChange = readFileSync(accountsFile, 'utf8');
        invalid(await firstChange('alice', reset, replacement));
        assert.equal(readFileSync(accountsFile, 'utf8'), beforeDeniedChange);
        enabled.add('synthetic_seat_alice');
        invalid(await firstChange('alice', temporary, replacement));
        const invalidNew = await firstChange('alice', reset, 'invalid-new\npassword');
        assert.equal(invalidNew.status, 400);
        assert.deepEqual(await invalidNew.json(), { error: 'invalid_new_password' });
        const changed = await firstChange('alice', reset, replacement);
        assert.equal(changed.status, 204);
        assert.equal(await changed.text(), '');
        invalid(await login('alice', reset));
        await exchange(await login('alice', replacement), 'synthetic_seat_alice');
        const oldRevisionCode = await issuedPasswordCode(await login('alice', replacement));
        // A reset to the same plaintext still creates a new credential revision.
        await file.upsert('alice', 'synthetic_seat_alice', replacement, enrolled);
        invalid(await post('/exchange', { code: oldRevisionCode }));
        await exchange(await login('alice', replacement), 'synthetic_seat_alice');
        const codeBeforeSelfChange = await issuedPasswordCode(await login('alice', replacement));
        const selfReplacement = 'synthetic-updated-password';
        assert.equal(await file.change({
          kind: 'signed-in', username: 'alice', currentPassword: replacement,
          newPassword: selfReplacement, receipt: 'a'.repeat(64), authorizeReplace: replace => replace(),
        }), 'changed');
        invalid(await post('/exchange', { code: codeBeforeSelfChange }));
        await exchange(await login('alice', selfReplacement), 'synthetic_seat_alice');
        await file.upsert('alice', 'synthetic_seat_alice', reset, enrolled);
        await exchange(await login('alice', reset), 'synthetic_seat_alice');
        assert.equal(readFileSync(accountsFile, 'utf8').includes(reset), false);

        await file.upsert('limited', 'synthetic_seat_limited', temporary, enrolled);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          invalid(await firstChange('limited', 'wrong-password', replacement));
        }
        invalid(await firstChange('limited', temporary, replacement));
        invalid(await login('limited', temporary));
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

describe('identity admission', () => {
  it('admits loopback Host headers and rejects a public one', () => {
    for (const host of ['127.0.0.1', '127.0.0.1:43101', 'localhost:43101', '[::1]:43101']) {
      assert.equal(isAdmittedHost(host), true, `${host} should be admitted`);
    }
    // The tunnel forwards the public hostname; this is the request the old
    // remoteAddress-only check let straight through.
    assert.equal(isAdmittedHost('agent-pass.jianghua.site'), false);
    assert.equal(isAdmittedHost('agent-pass.jianghua.site:443'), false);
    assert.equal(isAdmittedHost(undefined), false);
    assert.equal(isAdmittedHost(''), false);
  });

  it('permits an extra hostname only when explicitly configured', () => {
    const environment = { CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS: 'probe.example.test' };
    assert.equal(isAdmittedHost('probe.example.test', environment), true);
    assert.equal(isAdmittedHost('probe.example.test:443', environment), true);
    assert.equal(isAdmittedHost('agent-pass.jianghua.site', environment), false);
  });

  it('forwards an explicit identity host into the password process environment', () => {
    const plain = identityProcessEnvironment({ PATH: '/bin' }, '/srv/customer-agent/stack');
    assert.equal(plain.CUSTOMER_AGENT_STACK_ROOT, '/srv/customer-agent/stack');
    assert.equal(plain.CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS, undefined);
    const named = identityProcessEnvironment({
      PATH: '/bin',
      CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS: 'agent-pass.jianghua.site',
    }, '/srv/customer-agent/stack');
    assert.equal(named.CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS, 'agent-pass.jianghua.site');
  });

  it('refuses to load accounts from a missing file instead of seeding a default', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-accounts-'));
    try {
      assert.throws(
        () => loadPasswordAccounts(path.join(dir, 'absent.json')),
        /identity accounts file is missing/,
      );
      const empty = path.join(dir, 'empty.json');
      writeFileSync(empty, '[]');
      assert.throws(() => loadPasswordAccounts(empty), /contains no usable account/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps legacy synthetic entry closed to private administrator bindings', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'identity-private-admin-'));
    const accountsFile = path.join(dir, 'password-accounts.json');
    const password = 'private-admin-password';
    writeFileSync(accountsFile, JSON.stringify([
      buildAccount('a', 'synthetic_seat_a', password),
      buildAccount('master', 'binding-private-admin', password),
    ]));
    const legacyPort = await freeLoopbackPort();
    const productPort = await freeLoopbackPort();
    const legacy = createIdentityProvider({
      port: legacyPort,
      accountsFile,
      bindingAllowed: async (bindingId) =>
        bindingId === 'binding-private-admin' || bindingId === 'synthetic_seat_a',
    });
    const product = createPasswordIdentityServer({
      port: productPort,
      accountsFile,
      bindingAllowed: async (bindingId) => bindingId === 'binding-private-admin',
    });
    try {
      const legacyOrigin = await legacy.listen();
      await product.listen();
      const post = (origin: string, username: string) => fetch(`${origin}/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      assert.equal((await post(legacyOrigin, 'master')).status, 401);
      assert.equal((await post(legacyOrigin, 'a')).status, 200);
      const issued = await post(`http://127.0.0.1:${String(productPort)}`, 'master');
      assert.equal(issued.status, 200);
      const code = await issuedPasswordCode(issued);
      const exchanged = await fetch(`http://127.0.0.1:${String(productPort)}/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      assert.equal(exchanged.status, 200);
      assert.deepEqual(await exchanged.json(), {
        provider: 'synthetic',
        binding_id: 'binding-private-admin',
      });
    } finally {
      await legacy.close();
      await product.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stack content env', () => {
  it('reads a real deployment database name and content constants', () => {
    const config = parseContentEnvFile([
      'DATABASE_NAME=customer_agent_formal',
      'CONTENT_INTENT_TAXONOMY_VERSION=itax_prod_v1',
      'CONTENT_INTENT_ID=intent_prod_shipping',
      'CONTENT_REVIEW_EVIDENCE_ID=EVD-PROD-001',
    ].join('\n'));
    assert.equal(config.databaseName, 'customer_agent_formal');
    assert.equal(config.intentTaxonomyVersion, 'itax_prod_v1');
    assert.equal(config.intentId, 'intent_prod_shipping');
    assert.equal(config.reviewEvidenceId, 'EVD-PROD-001');
  });

  it('treats an absent file as "use the synthetic defaults"', () => {
    assert.equal(loadContentStackConfig(path.join(tmpdir(), 'no-such-stack-content.env')), undefined);
  });

  it('fails closed on a present but invalid file rather than falling back', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stack-content-env-'));
    const file = path.join(directory, 'content.env');
    writeFileSync(file, 'DATABASE_NAME=customer_agent_formal\nCONTENT_INTENT_TAXONOMY_VERSION=\n');
    // A quiet fallback would leave the stack filing reviews under `synthetic_coach`.
    assert.throws(
      () => loadContentStackConfig(file),
      /content\.env: CONTENT_INTENT_TAXONOMY_VERSION must not be empty/u,
    );
  });

  it('rejects a misspelled key instead of ignoring it', () => {
    assert.throws(
      () => parseContentEnvFile('DATABASE_NAM=customer_agent_formal'),
      /content\.env: unknown key DATABASE_NAM/u,
    );
  });

  it('rejects duplicate keys and a non-identifier database name', () => {
    assert.throws(
      () => parseContentEnvFile('CONTENT_INTENT_ID=a\nCONTENT_INTENT_ID=b'),
      /content\.env: duplicate CONTENT_INTENT_ID/u,
    );
    assert.throws(
      () => parseContentEnvFile('DATABASE_NAME=Customer-Agent'),
      /content\.env: DATABASE_NAME must be a lower-case SQL identifier/u,
    );
  });

  it('keeps two stacks off each other\'s ports, not merely on different offsets', () => {
    // The same offset is added to every preferred port and those ports are one
    // apart, so an offset that is not a multiple of the span interleaves two
    // stacks. Offsets 75 and 76 - which `/tmp/stack-0` and `/tmp/stack-1` used to
    // produce - put one stack's `identity` port and the next stack's `api` port
    // on 43176. The old test only asserted that the offset was stable and in
    // range, which is exactly what made it pass while the collision was real.
    assert.equal(stackPortOffset(DEFAULT_STACK_ROOT), 0, 'the default root keeps the ports it has always used');
    // A root has to resolve to the same ports before profile.json exists and
    // after it is deleted, so the offset cannot be random.
    assert.equal(stackPortOffset('/tmp/second-stack'), stackPortOffset('/tmp/second-stack'));

    const span = Math.max(...Object.values(PREFERRED_PORTS)) - Math.min(...Object.values(PREFERRED_PORTS)) + 1;
    const offsets = new Set<number>();
    for (let i = 0; i < 400; i++) offsets.add(stackPortOffset(`/tmp/stack-${String(i)}`));
    assert.ok(offsets.size > 10, `expected several distinct offsets, got ${String(offsets.size)}`);
    for (const offset of offsets) {
      assert.equal(offset % span, 0, `offset ${String(offset)} must be a multiple of the ${String(span)}-port span`);
    }
    const claimed = new Map<number, number>();
    for (const offset of offsets) {
      for (const port of Object.values(PREFERRED_PORTS)) {
        assert.equal(isReservedSyntheticPort(port + offset), false, `${String(port + offset)} is reserved`);
        const previous = claimed.get(port + offset);
        assert.equal(
          previous,
          undefined,
          `port ${String(port + offset)} is claimed by both offset ${String(previous)} and offset ${String(offset)}`,
        );
        claimed.set(port + offset, offset);
      }
    }
  });

  it('maps managed stack roots to their fixed environments and ports', () => {
    assert.deepEqual(stackPortPairForRoot(DEFAULT_STACK_ROOT), RUNTIME_PORT_PAIRS.macSynthetic);
    assert.equal(stackEnvironmentForRoot(PRODUCTION_STACK_ROOT), 'production');
    assert.deepEqual(stackPortPairForRoot(PRODUCTION_STACK_ROOT), RUNTIME_PORT_PAIRS.production);
    assert.equal(stackEnvironmentForRoot(WSL_TEST_STACK_ROOT), 'wsl-test');
    assert.deepEqual(stackPortPairForRoot(WSL_TEST_STACK_ROOT), RUNTIME_PORT_PAIRS.wslTest);
    assert.throws(
      () => stackEnvironmentForRoot('/srv/customer-agent/unknown-stack'),
      /Unregistered stack root/u,
    );
  });
});

describe('stack production env', () => {
  it('reads the portable secrets a production stack cannot invent', () => {
    const config = parseApiEnvFile([
      'CUSTOMER_AGENT_PROFILE=production',
      'CUSTOMER_AGENT_BUILD_VERSION=0.3.25',
      'IDEMPOTENCY_HMAC_KEYS={"hmac-idempotency-v1":"material"}',
      'LOG_HASH_KEY=material',
    ].join('\n'));
    assert.equal(config.CUSTOMER_AGENT_PROFILE, 'production');
    assert.equal(config.CUSTOMER_AGENT_BUILD_VERSION, '0.3.25');
    assert.equal(config.LOG_HASH_KEY, 'material');
  });

  it('treats an absent file as "run with the synthetic secrets"', () => {
    assert.equal(loadApiStackConfig(path.join(tmpdir(), 'no-such-api.env')), undefined);
  });

  it('refuses every value the stack root can derive instead of merging it', () => {
    // Carrying another machine's api.env over is the deploy step most likely to
    // happen, and the damage is uneven: a wrong socket directory fails loudly,
    // but a stale object store directory keeps accepting uploads somewhere
    // nobody looks. Each of these must be a start-time error naming the key.
    const derived = [
      'PATH=/usr/bin',
      'CUSTOMER_AGENT_STACK_ROOT=/tmp/other-stack',
      'CUSTOMER_AGENT_API_HOST=127.0.0.1',
      'CUSTOMER_AGENT_API_PORT=43110',
      'DATABASE_URL=postgresql://stack_runtime@localhost/db',
      'CONTENT_ADMIN_DATABASE_URL=postgresql://stack_content_admin@localhost/db',
      'AUTH_DATABASE_URL=postgresql://stack_backend_auth@localhost/db',
      'CONTENT_REVIEW_DATABASE_URL=postgresql://stack_backend_review@localhost/db',
      'CONTENT_WORKER_DATABASE_URL=postgresql://stack_backend_worker@localhost/db',
      'SYNTHETIC_IDENTITY_PROVIDER_ORIGIN=http://127.0.0.1:43101',
      'CONTENT_OBJECT_STORE_DIR=/Users/someone/.customer-agent-formal/objects',
      'AUTH_MODE=feishu',
      'FEISHU_APP_ID=cli_aaaaaaaa',
      'FEISHU_APP_SECRET=secret-material',
      'FEISHU_REDIRECT_URI=https://agent-auth.jianghua.site/v1/auth/callback',
      'FEISHU_BINDINGS=ou_aaaaaa:owner',
      'NODE_EXTRA_CA_CERTS=/etc/ssl/cert.pem',
    ];
    for (const line of derived) {
      const key = line.slice(0, line.indexOf('='));
      assert.throws(
        () => parseApiEnvFile(line),
        new RegExp(`api\\.env: ${key} is derived from the stack root`, 'u'),
        `${key} must be refused`,
      );
    }
  });

  it('fails closed on an empty value and a malformed profile name', () => {
    assert.throws(() => parseApiEnvFile('LOG_HASH_KEY='), /api\.env: LOG_HASH_KEY must not be empty/u);
    assert.throws(
      () => parseApiEnvFile('CUSTOMER_AGENT_PROFILE=Production'),
      /api\.env: CUSTOMER_AGENT_PROFILE must be a lower-case profile name/u,
    );
    assert.throws(
      () => parseApiEnvFile('LOG_HASH_KEY=a\nLOG_HASH_KEY=b'),
      /api\.env: duplicate LOG_HASH_KEY/u,
    );
  });

  it('lets a portable key replace the synthetic constant', () => {
    // The synthetic defaults are non-secret local material. A production stack
    // that silently kept them would write idempotency and log-hash rows under
    // keys the migrated data was not hashed with.
    const profile = {
      version: 1 as const, environment: 'production' as const, createdAt: '2026-09-29T00:00:00.000Z', stackRoot: PRODUCTION_STACK_ROOT,
      apiOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.api)}`,
      identityOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.identity)}`,
      apiPort: RUNTIME_PORT_PAIRS.production.api, identityPort: RUNTIME_PORT_PAIRS.production.identity,
      databaseName: 'customer_agent_formal', pgPort: 43199,
      pgSocketDirectory: path.join(PRODUCTION_STACK_ROOT, 'data', 'pg15-socket'),
      objectStoreDirectory: path.join(PRODUCTION_STACK_ROOT, 'objects'), clientId: 'desk_x',
    };
    const environment = apiEnvironment(profile, parseApiEnvFile('LOG_HASH_KEY=real-material'));
    assert.equal(environment.LOG_HASH_KEY, 'real-material');
    assert.equal(environment.INTAKE_BUSINESS_DATABASE_URL, undefined);
    // The DSN still comes from the profile, never from the file.
    assert.match(String(environment.DATABASE_URL), /host=%2Fsrv%2Fcustomer-agent%2Fstack%2Fdata%2Fpg15-socket&port=43199/u);
  });

  it('refuses a key set in both api.env and content.env', () => {
    // Merge order alone would decide it, and the losing value would look applied.
    assert.throws(
      () => mergeStackOverrides({ CONTENT_INTENT_ID: 'a' }, { CONTENT_INTENT_ID: 'b' }),
      /api\.env and content\.env both set CONTENT_INTENT_ID/u,
    );
    const merged = mergeStackOverrides({ CONTENT_INTENT_ID: 'a' }, { LOG_HASH_KEY: 'b' });
    assert.deepEqual(merged, { CONTENT_INTENT_ID: 'a', LOG_HASH_KEY: 'b' });
  });
});

describe('stack API environment composition', () => {
  function profileFor(stackRoot: string, databaseName: string) {
    const ports = stackPortPairForRoot(stackRoot);
    return parseStackProfile({
      version: 1, createdAt: '2026-11-12T00:00:00Z', stackRoot, databaseName,
      apiOrigin: `http://127.0.0.1:${String(ports.api)}`,
      identityOrigin: `http://127.0.0.1:${String(ports.identity)}`,
      apiPort: ports.api, identityPort: ports.identity, pgPort: 43199,
      pgSocketDirectory: path.join(stackRoot, 'data', 'pg15-socket'),
      objectStoreDirectory: path.join(stackRoot, 'objects'), clientId: 'synthetic-client',
    }, stackRoot);
  }

  const inputs = {
    profile: profileFor(path.join(tmpdir(), 'stack-api-env-fixture'), 'synthetic_recorded'),
    content: undefined,
    feishu: undefined,
    apiConfig: undefined,
  };
  const feishu = parseFeishuEnvFile([
    'AUTH_MODE=feishu',
    'FEISHU_APP_ID=cli_synthetic0001',
    'FEISHU_APP_SECRET=synthetic-feishu-secret-material-0001',
    'FEISHU_REDIRECT_URI=https://synthetic.example/v1/auth/callback',
    'FEISHU_BINDINGS=ou_syntheticowner:owner',
  ].join('\n'));

  it('preserves the complete synthetic defaults and recorded database when optional files are absent', () => {
    assert.deepEqual(stackApiEnvironment(inputs), apiEnvironment(inputs.profile, {
      CONTENT_INTENT_TAXONOMY_VERSION: 'itax_synthetic_stack_v1',
      CONTENT_INTENT_ID: 'intent_synthetic_stack_shipping',
      CONTENT_REVIEW_LEAD_SUBJECT: 'synthetic_coach',
      CONTENT_REVIEW_MANAGER_SUBJECT: 'synthetic_owner',
      CONTENT_REVIEW_EVIDENCE_ID: 'EVD-STACK-REVIEW-001',
    }));
    const content = parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_custom');
    const environment = stackApiEnvironment({ ...inputs, content });
    assert.equal(environment.CONTENT_INTENT_ID, 'intent_synthetic_custom');
    assert.equal(new URL(environment.DATABASE_URL ?? '').pathname, '/synthetic_recorded');
  });

  it('preserves content reviewer precedence, Feishu identity and portable API overrides', () => {
    const content = parseContentEnvFile([
      'DATABASE_NAME=synthetic_recorded',
      'CONTENT_INTENT_TAXONOMY_VERSION=itax_synthetic_custom',
      'CONTENT_INTENT_ID=intent_synthetic_custom',
      'CONTENT_REVIEW_LEAD_SUBJECT=ou_syntheticlead',
      'CONTENT_REVIEW_MANAGER_SUBJECT=ou_syntheticmanager',
      'CONTENT_REVIEW_EVIDENCE_ID=EVD-SYNTHETIC-CUSTOM',
    ].join('\n'));
    const apiConfig = parseApiEnvFile('LOG_HASH_KEY=synthetic-portable-material-00000001');
    const environment = stackApiEnvironment({ ...inputs, content, feishu, apiConfig });
    assert.deepEqual(environment, apiEnvironment(inputs.profile, {
      CONTENT_INTENT_TAXONOMY_VERSION: 'itax_synthetic_custom',
      CONTENT_INTENT_ID: 'intent_synthetic_custom',
      CONTENT_REVIEW_LEAD_SUBJECT: 'ou_syntheticlead',
      CONTENT_REVIEW_MANAGER_SUBJECT: 'ou_syntheticmanager',
      CONTENT_REVIEW_EVIDENCE_ID: 'EVD-SYNTHETIC-CUSTOM',
      LOG_HASH_KEY: 'synthetic-portable-material-00000001',
    }, feishu));
  });

  it('uses the Feishu owner fallback and leaves an omitted manager available to api.env', () => {
    const environment = stackApiEnvironment({ ...inputs, feishu });
    assert.equal(environment.CONTENT_REVIEW_LEAD_SUBJECT, 'ou_syntheticowner');
    assert.equal(environment.CONTENT_REVIEW_MANAGER_SUBJECT, undefined);
    const apiConfig = parseApiEnvFile('CONTENT_REVIEW_MANAGER_SUBJECT=ou_syntheticmanager');
    assert.equal(stackApiEnvironment({ ...inputs, feishu, apiConfig }).CONTENT_REVIEW_MANAGER_SUBJECT, 'ou_syntheticmanager');
    const content = parseContentEnvFile('CONTENT_REVIEW_LEAD_SUBJECT=ou_syntheticlead');
    const withContent = stackApiEnvironment({ ...inputs, feishu, content });
    assert.equal(withContent.CONTENT_REVIEW_LEAD_SUBJECT, 'ou_syntheticlead');
    assert.equal(withContent.CONTENT_REVIEW_MANAGER_SUBJECT, 'ou_syntheticowner');
  });

  it('rejects legal api.env keys colliding with content defaults or explicit content, including equal values', () => {
    const apiConfig = parseApiEnvFile('CONTENT_INTENT_ID=intent_synthetic_stack_shipping');
    for (const content of [undefined, parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_stack_shipping')]) {
      assert.throws(
        () => stackApiEnvironment({ ...inputs, content, apiConfig }),
        /api\.env and content\.env both set CONTENT_INTENT_ID/u,
      );
    }
  });

  it('rejects a content database conflicting with the recorded profile', () => {
    const content = parseContentEnvFile('DATABASE_NAME=synthetic_other');
    assert.throws(
      () => stackApiEnvironment({ ...inputs, content }),
      /Recorded profile database synthetic_recorded does not match content\.env synthetic_other/u,
    );
  });

  it('retains managed-root requirements while permitting content files with only DATABASE_NAME', () => {
    const managedProfiles = [
      { stackRoot: PRODUCTION_STACK_ROOT, databaseName: 'customer_agent_formal', label: 'production' },
      { stackRoot: WSL_TEST_STACK_ROOT, databaseName: 'synthetic_test', label: 'test' },
    ];
    for (const { stackRoot, databaseName, label } of managedProfiles) {
      const profile = profileFor(stackRoot, databaseName);
      for (const content of [undefined, parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_partial')]) {
        assert.throws(
          () => stackApiEnvironment({ ...inputs, profile, content }),
          new RegExp(`${label} stack requires content\\.env with DATABASE_NAME`, 'u'),
        );
      }
      const content = parseContentEnvFile(`DATABASE_NAME=${databaseName}`);
      const environment = stackApiEnvironment({ ...inputs, profile, content });
      assert.equal(new URL(environment.DATABASE_URL ?? '').pathname, `/${databaseName}`);
      assert.equal(environment.CONTENT_INTENT_ID, 'intent_synthetic_stack_shipping');
    }
  });

  it('retains database-source rules before a profile exists', () => {
    validateStackDatabaseConfig({ stackRoot: inputs.profile.stackRoot, content: undefined, profile: undefined });
    validateStackDatabaseConfig({
      stackRoot: WSL_TEST_STACK_ROOT, content: parseContentEnvFile('DATABASE_NAME=synthetic_test'), profile: undefined,
    });
    assert.throws(
      () => validateStackDatabaseConfig({
        stackRoot: PRODUCTION_STACK_ROOT, content: parseContentEnvFile('DATABASE_NAME=customer_agent_formal'), profile: undefined,
      }),
      /Production stack profile is missing/u,
    );
    assert.throws(
      () => validateStackDatabaseConfig({
        stackRoot: PRODUCTION_STACK_ROOT, content: parseContentEnvFile('DATABASE_NAME=synthetic_other'), profile: undefined,
      }),
      /Production stack content\.env must declare customer_agent_formal/u,
    );
    assert.throws(
      () => validateStackDatabaseConfig({
        stackRoot: WSL_TEST_STACK_ROOT, content: parseContentEnvFile('DATABASE_NAME=customer_agent_formal'), profile: undefined,
      }),
      /Test stack content\.env must not declare customer_agent_formal/u,
    );
  });
});

describe('stack profile reuse', () => {
  const freshFile = (): string => path.join(mkdtempSync(path.join(tmpdir(), 'stack-profile-')), 'profile.json');
  const wellFormed = {
    version: 1 as const,
    environment: 'synthetic-local' as const,
    createdAt: '2026-09-30T00:00:00.000Z',
    stackRoot: STACK_ROOT,
    apiOrigin: 'http://127.0.0.1:43100',
    identityOrigin: 'http://127.0.0.1:43101',
    apiPort: 43100,
    identityPort: 43101,
    databaseName: 'customer_agent_synthetic',
    pgPort: 43199,
    pgSocketDirectory: path.join(STACK_ROOT, 'data', 'pg15-socket'),
    objectStoreDirectory: path.join(STACK_ROOT, 'objects'),
    clientId: 'desk_x',
  };

  it('adopts a profile it can use', () => {
    const file = freshFile();
    writeFileSync(file, JSON.stringify(wellFormed));
    assert.equal(readProfile(file)?.databaseName, 'customer_agent_synthetic');
  });

  it('refuses a profile whose database name would reach CREATE DATABASE', () => {
    // Only the first `start` builds a profile; every one after it reuses this
    // file. The name is interpolated into `CREATE DATABASE` and concatenated
    // into five DSNs, and the same name IS validated when it comes from
    // content.env - so leaving this path unchecked put the guard on the
    // one-time entrance instead of the one that runs every day.
    for (const databaseName of [undefined, '', 'Customer-Agent', 'x; DROP DATABASE y', 42]) {
      const profile: Record<string, unknown> = { ...wellFormed };
      if (databaseName === undefined) delete profile.databaseName;
      else profile.databaseName = databaseName;
      const file = freshFile();
      writeFileSync(file, JSON.stringify(profile));
      assert.throws(() => readProfile(file), /profile/u, `must refuse databaseName ${JSON.stringify(databaseName)}`);
    }
  });

  it('accepts the legacy untyped production profile only at the production root', () => {
    const profile = parseStackProfile({
      version: 1,
      createdAt: '2026-10-28T00:00:00.000Z',
      stackRoot: PRODUCTION_STACK_ROOT,
      apiOrigin: 'http://127.0.0.1:43115',
      identityOrigin: 'http://127.0.0.1:43116',
      apiPort: 43115,
      identityPort: 43116,
      databaseName: 'customer_agent_formal',
      pgPort: 43199,
      pgSocketDirectory: path.join(PRODUCTION_STACK_ROOT, 'data', 'pg15-socket'),
      objectStoreDirectory: path.join(PRODUCTION_STACK_ROOT, 'objects'),
      clientId: 'desk_x',
    }, PRODUCTION_STACK_ROOT);
    assert.equal(profile.environment, 'production');
    assert.throws(
      () => parseStackProfile({ ...profile, stackRoot: STACK_ROOT }, STACK_ROOT),
      /production|environment|root mismatch|port pair|formal database/u,
    );
  });

  it('accepts the legacy test profile and rejects cross-wired ports or databases', () => {
    const legacyTest = {
      version: 1,
      createdAt: '2026-10-28T00:00:00.000Z',
      stackRoot: WSL_TEST_STACK_ROOT,
      apiOrigin: 'http://127.0.0.1:43180',
      identityOrigin: 'http://127.0.0.1:43181',
      apiPort: 43180,
      identityPort: 43181,
      databaseName: 'customer_agent_intake_test',
      pgPort: 43199,
      pgSocketDirectory: path.join(WSL_TEST_STACK_ROOT, 'data', 'pg15-socket'),
      objectStoreDirectory: path.join(WSL_TEST_STACK_ROOT, 'objects'),
      clientId: 'desk_x',
    };
    assert.equal(parseStackProfile(legacyTest, WSL_TEST_STACK_ROOT).environment, 'wsl-test');
    assert.throws(
      () => parseStackProfile({ ...legacyTest, apiPort: 43115, apiOrigin: 'http://127.0.0.1:43115' }, WSL_TEST_STACK_ROOT),
      /port pair/u,
    );
    assert.throws(
      () => parseStackProfile({ ...legacyTest, databaseName: 'customer_agent_formal' }, WSL_TEST_STACK_ROOT),
      /formal database/u,
    );
  });
});

describe('stack seed policy', () => {
  it('never seeds a stack that declares its own database', () => {
    // `--no-seed` describes the stack, not the invocation. The systemd unit
    // passes it, but a person repairing the stack types `restart` - and the
    // import publishes the demo catalog as the live one when the database has
    // nothing published yet.
    assert.equal(shouldSeedSyntheticCatalog([], undefined), true, 'a plain synthetic stack still seeds');
    assert.equal(shouldSeedSyntheticCatalog(['start', '--no-seed'], undefined), false);
    assert.equal(shouldSeedSyntheticCatalog(['start'], 'customer_agent_formal'), false);
    assert.equal(shouldSeedSyntheticCatalog(['restart'], 'customer_agent_formal'), false);
  });
});

describe('stack database wiring', () => {
  it('never falls back to the module constant for the database name', () => {
    // connect() used to default to DATABASE_NAME, so a stack whose content.env
    // set DATABASE_NAME created one database and then connected to another.
    // Rehearsing on the Mac could not see it: there the two names are equal, and
    // only a real override exposes it. Nothing in scripts/ is typechecked, so a
    // missing argument would not have been caught either.
    const postgres = readFileSync(new URL('./postgres.ts', import.meta.url), 'utf8');
    assert.equal(/connect\(database = DATABASE_NAME/u.test(postgres), false, 'connect must not default to the constant');
    assert.equal(
      /export async function ensureDatabase\(cluster: SyntheticCluster, database = /u.test(postgres),
      false,
      'ensureDatabase must not default to the constant',
    );

    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    assert.equal(/cluster\.connect\(\)/u.test(stack), false, 'every connection must name its database');
    assert.ok(
      stack.includes('ensureLoginRoles(cluster, profile.databaseName)'),
      'the role bootstrap must use the resolved name too',
    );
  });
});

describe('stack production wiring', () => {
  it('applies api.env, because stack.ts is the production entry point', () => {
    // R2 made stack.ts the production entry and retired formal-dev-up.mjs, which
    // was the only reader of api.env. Without this the stack can only ever come
    // up on AUTH_MODE=mock with the synthetic HMAC material - which looks like a
    // working stack and hashes production rows under keys nothing else shares.
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    assert.ok(stack.includes('loadApiStackConfig()'), 'start must read api.env');
    assert.ok(
      stack.includes('const environment = stackApiEnvironment({ profile, content, feishu, apiConfig })'),
      'startup must use the shared API environment owner',
    );
    assert.ok(
      stack.includes('validateStackDatabaseConfig({ stackRoot: STACK_ROOT, content, profile: existing })'),
      'profile resolution must reuse the database-source checks',
    );
    // content.env is read once and threaded through: two reads could disagree if
    // the file changed between them, leaving the profile naming one catalog and
    // the overrides coming from another.
    assert.equal(
      (stack.match(/loadContentStackConfig\(\)/gu) ?? []).length,
      1,
      'content.env must be read exactly once per run',
    );
    assert.ok(
      stack.includes('shouldSeedSyntheticCatalog(process.argv, content?.databaseName)'),
      'the seed decision must come from the stack, not only from the flag',
    );
  });
});

describe('stack start modes', () => {
  it('rejects invalid existing-database and runtime-release combinations before changing the stack', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'stack-invalid-start-'));
    try {
      for (const args of [
        ['restart', '--existing-database'],
        ['start', '--runtime-release', '/absent'],
        ['stop', '--runtime-release', '/absent'],
        ['start', '--existing-database', '--runtime-release'],
        ['start', '--existing-database', '--runtime-release', '--foreground'],
        ['start', '--existing-database', '--runtime-release', '/absent', '--runtime-release', '/other'],
        ['start', '--existing-database', '--runtime-release', 'relative'],
        ['start', '--existing-database', '--unknown'],
      ]) {
        const result = spawnSync(process.execPath, [new URL('./stack.ts', import.meta.url).pathname, ...args], {
          env: { ...process.env, CUSTOMER_AGENT_STACK_ROOT: root }, encoding: 'utf8', timeout: 15_000,
        });
        assert.equal(result.status, 1, `${args.join(' ')}\n${result.stderr}`);
        assert.match(result.stderr, /\[stack\] FAILED/u);
        assert.equal(existsSync(path.join(root, 'profile.json')), false);
        assert.equal(existsSync(path.join(root, 'data')), false);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a missing existing profile through the normal CLI', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'stack-missing-profile-'));
    try {
      const result = spawnSync(process.execPath, [new URL('./stack.ts', import.meta.url).pathname, 'start', '--existing-database'], {
        env: { ...process.env, CUSTOMER_AGENT_STACK_ROOT: root }, encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /existing-database requires a provisioned stack/u);
      assert.equal(existsSync(path.join(root, 'profile.json')), false);
      assert.equal(existsSync(path.join(root, 'data')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('can start without importing the synthetic catalog', () => {
    // Serving a real catalog must not import the demo CSV: on a freshly prepared
    // database the "already published" probe finds nothing, so the seed would
    // publish synthetic scripts as the live catalog. stack.ts runs main() at
    // import time, so this asserts on its source rather than calling it.
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    assert.ok(stack.includes('--no-seed'), 'start must accept --no-seed');
    assert.ok(stack.includes('seed: skipped'), 'the skip must be visible in the start log');
    assert.ok(
      stack.includes('search self-check skipped'),
      'the search self-check asserts the seeded catalog, so it has to be skipped too',
    );
  });

  it('keeps production children attached for systemd supervision', () => {
    const stack = readFileSync(new URL('./stack.ts', import.meta.url), 'utf8');
    assert.ok(stack.includes("detached: mode === 'detached'"), 'foreground mode must not detach children');
    assert.ok(stack.includes("if (mode === 'detached') child.unref()"), 'only the local mode may unref children');
    assert.ok(stack.includes("process.argv.includes('--foreground')"), 'production mode must be an explicit flag');
    assert.ok(stack.includes('superviseForegroundProcesses(processes.children)'), 'foreground mode must wait on child exits');
    assert.ok(stack.includes('foreground start cannot adopt existing processes'), 'foreground mode must fail closed on an already running stack');
    assert.ok(stack.includes("const FOREGROUND_PROCESS_NAME = 'stack-foreground'"), 'foreground mode must publish an ownership record');
    assert.ok(stack.includes('processCommandLine(process.pid)'), 'foreground ownership must survive a clock correction via the real command line');
    assert.ok(stack.includes('foreground supervisor already running; leaving child ownership to systemd'), 'detached repair must not race a foreground restart');
  });
});

describe('process identity survives a clock correction', () => {
  // Reproduces the failure measured on the deploy host: lstart is recomputed on
  // every call, so once NTP steps the clock the recorded signature never matches
  // again (43 minutes apart there). stop then removed the pid file WITHOUT
  // signalling, leaving the old process running and making the next start trip the
  // port guard. The command line does not drift, so it is the fallback identity.
  it('treats a record as live when the signature drifted but the command line matches', () => {
    const name = `drift-${String(process.pid)}`;
    const live = processCommandLine(process.pid);
    assert.ok(live !== undefined, 'the test process must have a readable command line');
    const record = Object.freeze({
      name,
      pid: process.pid,
      // A signature that can never match, standing in for the post-clock-step value.
      signature: 'Tue Sep 29 23:48:15 2026   99999',
      startedAt: '',
      command: live,
    });
    assert.equal(isOwnedProcessLive(record), true);
    assert.equal(pidIsAlive(record), true);
  });

  it('still refuses a record whose pid belongs to a different command', () => {
    // pid 1 exists but never runs our command, so this must stay false. This is the
    // property the signature check existed for: a reused pid must not be ours.
    const record = Object.freeze({
      name: 'foreign',
      pid: 1,
      signature: 'Tue Sep 29 23:48:15 2026   1',
      startedAt: '',
      command: '/usr/bin/definitely-not-this-process --x',
    });
    assert.equal(isAlive(1), true);
    assert.equal(pidIsAlive(record), false);
  });

  it('does not claim ownership when the record carries no command line', () => {
    // An older record without a usable command must not be adopted by the fallback:
    // with no way to verify, the conservative answer is "not ours".
    const record = Object.freeze({
      name: 'no-command', pid: 1, signature: 'never-matches', startedAt: '', command: '',
    });
    assert.equal(pidIsAlive(record), false);
  });
});
