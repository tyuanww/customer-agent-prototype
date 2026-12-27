import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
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
  stackApiEnvironment, stackPortOffset, stackPortPairForRoot, validateStackDatabaseConfig, type StackProfile,
} from './profile.ts';
import { RUNTIME_PORT_PAIRS, isReservedSyntheticPort } from '../../packages/unified-contracts/src/runtime-ports.ts';
import {
  forgetProcess, isAlive, isOwnedProcessLive, pidIsAlive, portInUse, processCommandLine,
  processSignature, readProcess, recordProcess, stopProcess,
} from './process.ts';
import { catalogReferences, isCatalogReference } from '../../apps/desktop/src/shared/synthetic-catalog.ts';

function temporaryDirectory(t: TestContext, prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function loopbackOrigin(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

function loopbackPair(apiPort: number, identityPort: number) {
  return { apiPort, identityPort, apiOrigin: loopbackOrigin(apiPort), identityOrigin: loopbackOrigin(identityPort) };
}

function profileFields(stackRoot: string, apiPort: number, identityPort: number) {
  return {
    version: 1 as const,
    createdAt: '2026-10-28T00:00:00.000Z',
    stackRoot,
    ...loopbackPair(apiPort, identityPort),
    databaseName: 'customer_agent_synthetic',
    pgPort: 43199,
    pgSocketDirectory: path.join(stackRoot, 'data', 'pg15-socket'),
    objectStoreDirectory: path.join(stackRoot, 'objects'),
    clientId: 'desk_x',
  };
}

function macPackagedProfile(t: TestContext) {
  const directory = temporaryDirectory(t, 'packaged-profile-');
  const locator = { env: { CUSTOMER_AGENT_DESKTOP_USERDATA: directory }, platform: 'darwin' as const, home: '/tmp/unused-home' };
  const file = desktopPackagedProfilePath(locator);
  const readText = () => readFileSync(file, 'utf8');
  return {
    file,
    readText,
    read: () => JSON.parse(readText()),
    write: (value: object) => writeFileSync(file, JSON.stringify(value) + '\n'),
    update: (profile: StackProfile, intake?: boolean) => writeDesktopPackagedProfile(profile, locator, intake),
  };
}

function sourceOf(file = 'stack.ts'): string {
  return readFileSync(new URL(file, import.meta.url), 'utf8');
}

function assertIncludes(source: string, fragments: readonly string[]): void {
  for (const fragment of fragments) assert.ok(source.includes(fragment), fragment);
}

function between(source: string, start: string, end: string): string {
  const first = source.indexOf(start);
  const last = source.indexOf('\n' + end, first);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}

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
    const client = queryable(sql => sql.includes('SELECT source_version_id, tenant_id')
      ? SYNTHETIC_SOURCES.map(({ source_version_id }) => ({ source_version_id, tenant_id: 'default' })) : []);
    await assert.rejects(
      seedReferenceData(client),
      /expected tenant-menokin.+Destroy and rebuild the synthetic stack/u,
    );
  });

  it('refuses to accept identities under a different current privacy notice', async () => {
    const client = queryable(sql => {
      if (sql.includes('SELECT source_version_id, tenant_id')) {
        return SYNTHETIC_SOURCES.map(({ source_version_id }) => ({ source_version_id, tenant_id: 'tenant-menokin' }));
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
  const profile: StackProfile = {
    ...profileFields('/tmp/stack', 43100, 43101),
    environment: 'synthetic-local',
    databaseName: 'db',
    pgSocketDirectory: '/tmp/socket',
    objectStoreDirectory: '/tmp/objects',
  };

  it('builds loopback-only API environment with distinct login roles', () => {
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
    for (const role of ['business', 'usage', 'worker']) {
      const url = environment[`INTAKE_${role.toUpperCase()}_DATABASE_URL`];
      assert.equal(new URL(String(url)).username, `stack_intake_${role}`);
    }
    assert.notEqual(environment.IDEMPOTENCY_HMAC_KEYS, undefined);
    assert.notEqual(environment.LOG_HASH_KEY, undefined);
  });

  it('enables Feishu OAuth while keeping the loopback password origin', () => {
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

  it('locates the packaged desktop profile on this platform', () => {
    const file = desktopPackagedProfilePath();
    assert.equal(path.basename(file), 'synthetic-stack.json');
    assert.ok(file.includes('客服话术浮窗 Demo'));
    const directory = process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData' : '.config';
    assert.ok(file.includes(directory));
  });

  it('bootstraps the recorded database without rewriting the desktop profile', () => {
    const body = between(sourceOf(), 'async function commandMigrate()', 'async function commandAnomaly');
    assertIncludes(body, [
      'bootstrapDatabase(', 'syntheticReferenceData: false',
      'const profile = readProfile()', "cluster.state() !== 'running'",
    ]);
    assert.doesNotMatch(body, /(?:writeProfile|writeDesktopPackagedProfile|commandStop|startProcesses|waitReady|ensureRunning)\(/u);
  });

  it('keeps synthetic reference validation out of no-seed startup', () => {
    const stack = sourceOf();
    const bootstrap = sourceOf('bootstrap.ts');
    assert.ok(stack.includes('bootstrapDatabase(database, { syntheticReferenceData: !noSeed })'));
    assert.match(bootstrap, /if \(syntheticReferenceData\) steps\.push\(await seedReferenceData\(client\)\)/u);
  });

  it('refuses production destroy before stopping any owned process', () => {
    const body = between(sourceOf(), 'async function commandDestroy()', 'async function commandDesktop(');
    const guard = body.indexOf('stackEnvironmentForRoot(STACK_ROOT)');
    assert.ok(guard >= 0 && guard < body.indexOf('stopProcess'));
  });

  it('rejects a profile whose declared environment disagrees with its root', t => {
    const { update } = macPackagedProfile(t);
    const fields = profileFields('/tmp/synthetic-stack', 43110, 43111);
    assert.throws(
      () => update({ ...fields, environment: 'wsl-test' }),
      /environment does not match stack root/u,
    );
  });

  it('keeps an existing faq-v2 marker only for two different loopback origins', t => {
    const { file, readText, read, write, update } = macPackagedProfile(t);
    const profile = { ...profileFields('/tmp/stack', 43110, 43111), environment: 'synthetic-local' } as const;
    const existing = { mode: 'synthetic-local', apiOrigin: loopbackOrigin(43100), identityOrigin: loopbackOrigin(43101) };
    const withIntake = { ...existing, contentIntake: 'faq-v2' };
    write(withIntake);
    const original = readText();
    for (const [declared, actual] of [[43210, 43210], [43110, 43210], [43110, 43100]] as const) {
      assert.throws(() => update({
        ...profile, ...loopbackPair(actual, actual + 1), apiPort: declared, identityPort: declared + 1,
      }), /non-production loopback origins/u);
      assert.equal(readText(), original);
    }
    assert.equal(update(profile), file);
    assert.doesNotMatch(readText(), /access_token|DATABASE_URL|IDEMPOTENCY_HMAC|LOG_HASH_KEY/u);
    assert.deepEqual(read(), {
      mode: 'synthetic-local',
      apiOrigin: 'http://127.0.0.1:43110',
      identityOrigin: 'http://127.0.0.1:43111',
      contentIntake: 'faq-v2',
    });
    update(profile, false);
    assert.equal('contentIntake' in read(), false);

    write(existing);
    update(profile);
    assert.equal('contentIntake' in read(), false);

    write(withIntake);
    assert.throws(
      () => update({ ...profile, ...loopbackPair(43100, 43100) }),
      /non-production loopback origins/u,
    );
    assert.equal('contentIntake' in read(), true);

    write({
      mode: 'product-remote',
      contentIntake: 'faq-v2',
      apiOrigin: 'https://api.example.test',
      identityOrigin: 'https://id.example.test',
    });
    assert.throws(
      () => update(profile),
      /existing product-remote desktop profile/u,
    );
    assert.equal(read().mode, 'product-remote');

    rmSync(file);
    update(profile);
    assert.equal('contentIntake' in read(), false);

    write({ mode: 'synthetic-offline' });
    update(profile);
    assert.equal(read().mode, 'synthetic-local');
  });

  it('follows Electron Linux userData, including XDG_CONFIG_HOME', () => {
    const linux = { platform: 'linux', home: '/home/operator' } as const;
    const env = { XDG_CONFIG_HOME: '/var/xdg' };
    const direct = '/tmp/explicit-userdata';
    assert.equal(defaultDesktopUserDataDirectory({ ...linux, env: {} }), path.join(linux.home, '.config', DESKTOP_APP_NAME));
    assert.equal(desktopPackagedProfilePath({ ...linux, env }), path.join('/var/xdg', DESKTOP_APP_NAME, 'synthetic-stack.json'));
    assert.equal(desktopPackagedProfilePath({ ...linux, env: { ...env, CUSTOMER_AGENT_DESKTOP_USERDATA: direct } }),
      path.join(direct, 'synthetic-stack.json'));
  });

  it('rejects a profile file that is not the current version or root', () => {
    const base = { ...profileFields(STACK_ROOT, 43100, 43101), environment: 'synthetic-local' };
    for (const [invalid, reason] of [
      [{ version: 2 }, /version|malformed/u],
      [{ stackRoot: '/tmp/other' }, /root mismatch/u],
      [{ apiOrigin: base.apiOrigin + '/admin' }, /origins do not match/u],
      [{ apiOrigin: 'not-a-url' }, /apiOrigin must be a valid URL/u],
    ] as const) assert.throws(() => parseStackProfile({ ...base, ...invalid }, STACK_ROOT), reason);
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
    const server = net.createServer();
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try { assert.equal(await portInUse(addr.port), true); }
    finally { await new Promise<void>(resolve => { server.close(() => resolve()); }); }
    assert.equal(await portInUse(addr.port), false);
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
    const check = sourceOf('anomaly-check.ts');
    const adapter = sourceOf('../../apps/desktop/tests/unit/stack-desktop-adapter.ts');
    const rollback = sourceOf('../../apps/desktop/tests/unit/stack-anomaly-rollback.test.ts');
    assert.match(adapter, /ProductSearch/);
    assert.match(adapter, /ProductAnnounce/);
    assert.match(check, /stack-anomaly-rollback\.test\.ts/);
    assert.match(rollback, /code: 'STALE'/);
    assert.match(rollback, /CUSTOMER_AGENT_STACK_ANOMALY/);
    assert.equal(rollback.includes("fetch(`${profile.apiOrigin}/v1/events/adoption`"), false);
    assert.equal(check.includes("search(await loginAs"), false);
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
  assert.ok(typeof code === 'string');
  assert.match(code, /^[0-9a-f]{64}$/);
  assert.deepEqual(issued, { code });
  return code;
}

type IdentityFactory = typeof createPasswordIdentityServer;
type IdentityOptions = Omit<Parameters<IdentityFactory>[0], 'port' | 'accountsFile'>;
type AccountInput = Parameters<typeof buildAccount>;
const identityFactories = [createIdentityProvider, createPasswordIdentityServer];

function identityFixture(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), 'identity-accounts-'));
  const file = path.join(directory, 'password-accounts.json');
  const servers: ReturnType<IdentityFactory>[] = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const server of servers) {
      try { await server.close(); } catch (error) { failures.push(error); }
    }
    rmSync(directory, { recursive: true, force: true });
    if (failures.length) throw new AggregateError(failures, 'Identity server cleanup failed');
  });
  async function listen(create: IdentityFactory, options: IdentityOptions = {}) {
    const server = create({ port: await freeLoopbackPort(), accountsFile: file, ...options });
    const origin = await server.listen();
    servers.push(server);
    return identityRequests(origin);
  }
  function writeAccounts(rows: readonly AccountInput[], mode?: number): void {
    writeFileSync(file, JSON.stringify(rows.map(row => buildAccount(...row))), { mode });
  }
  return { file, listen, writeAccounts };
}

function identityRequests(origin: string) {
  const post = (route: string, body: object) => fetch(origin + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const exchange = (code: string) => post('/exchange', { code });
  const exchangeBinding = (code: string, bindingId: string) =>
    expectIdentity(exchange(code), 200, { provider: 'synthetic', binding_id: bindingId });
  return {
    authorize: (redirectUri: string) => {
      const url = new URL('/authorize', origin);
      url.searchParams.set('state', 'synthetic-state');
      url.searchParams.set('redirect_uri', redirectUri);
      return fetch(url, { redirect: 'manual' });
    },
    origin,
    exchangeBinding,
    login: (username: string, password: string) => post('/password', { username, password }),
    exchange,
    firstChange: (username: string, currentPassword: string, newPassword: string) =>
      post('/password/first-change', { username, currentPassword, newPassword }),
  };
}

async function expectIdentity(request: Promise<Response>, status: number, body?: object): Promise<void> {
  const response = await request;
  assert.equal(response.status, status, new URL(response.url).pathname);
  if (body !== undefined) assert.deepEqual(await response.json(), body);
}

function invalid(request: Promise<Response>, body?: object): Promise<void> {
  return expectIdentity(request, 401, body);
}

describe('synthetic identity password', () => {
  it('checks both Mac business ports before reading an account file', t => {
    const accountsFile = path.join(temporaryDirectory(t, 'identity-ports-'), 'absent.json');
    for (const port of Object.values(RUNTIME_PORT_PAIRS.macBusiness)) {
      for (const create of identityFactories) {
        assert.throws(() => create({ port, accountsFile }), /identity port/u);
      }
    }
  });

  it('never redirects a fixture login code to a reserved Mac service', async t => {
    const { listen, writeAccounts } = identityFixture(t);
    writeAccounts([['synthetic_agent', 'synthetic_agent', 'fixture-only']]);
    const { authorize } = await listen(createIdentityProvider);
    for (const port of Object.values(RUNTIME_PORT_PAIRS.macBusiness)) {
      const response = await authorize(`http://127.1:0${String(port)}/v1/auth/callback`);
      assert.equal(response.status, 400);
      assert.equal(response.headers.has('location'), false);
      assert.deepEqual(await response.json(), { error: 'invalid_redirect' });
    }
  });

  it('grants a seeded binding and rejects unknown credentials without enumerating', async t => {
    const { listen, writeAccounts } = identityFixture(t);
    const password = 'probe-password-not-a-default';
    writeAccounts([
      ['synthetic_agent', 'synthetic_agent', password],
      ['synthetic_owner', 'synthetic_owner', password],
    ]);
    const { authorize, origin, login, exchangeBinding } = await listen(createIdentityProvider);
    const issued = [];
    for (const binding of ['synthetic_agent', 'synthetic_owner']) {
      issued.push({ binding, code: await issuedPasswordCode(await login(binding, password)) });
    }
    for (const { binding, code } of issued) await exchangeBinding(code, binding);
    const browser = await authorize(origin + '/v1/auth/callback');
    assert.equal(browser.status, 302);
    const target = new URL(browser.headers.get('location') ?? '');
    assert.equal(target.searchParams.get('state'), 'synthetic-state');
    assert.equal(target.searchParams.get('code'), 'synthetic_agent');
    await exchangeBinding('synthetic_agent', 'synthetic_agent');
    for (const [username, secret] of [
      ['synthetic_agent', 'wrong'], ['not_a_subject', password],
      ['synthetic_owner', 'synthetic-password'], // Former shared default, even for the owner.
    ] as const) {
      await invalid(login(username, secret), { error: 'invalid_credentials' });
    }
  });

  it('rejects a missing account file at startup', t => {
    const accountsFile = path.join(temporaryDirectory(t, 'identity-accounts-'), 'absent.json');
    assert.throws(() => createIdentityProvider({ port: 43101, accountsFile }), /identity accounts file is missing/);
  });
});

for (const create of identityFactories) {
  it(`${create.name} reloads credentials and refuses broken files`, async t => {
    const { file, listen, writeAccounts } = identityFixture(t);
    const agent = 'synthetic_agent';
    const first = 'password-before-reload';
    const second = 'password-after-reload';
    const current: AccountInput = [agent, agent, second];
    writeAccounts([[agent, agent, first]]);
    const dedicated = create === createPasswordIdentityServer;
    const { login, exchangeBinding } = await listen(create, dedicated ? {
      bindingAllowed: async bindingId => bindingId === 'synthetic_seatok',
    } : {});
    await expectIdentity(login(agent, first), 200);
    writeAccounts([current]);
    await invalid(login(agent, first));
    await expectIdentity(login(agent, second), 200);
    const password = 'seat-password';
    writeAccounts([current, ['seatok', 'synthetic_seatok', password]]);
    const seat = await login('seatok', password);
    if (dedicated) {
      await exchangeBinding(await issuedPasswordCode(seat), 'synthetic_seatok');
    } else {
      assert.equal(seat.status, 401);
    }
    await expectIdentity(login(agent, second), 200);
    writeFileSync(file, '{');
    await expectIdentity(login(agent, second), 503);
    await expectIdentity(login('seatok', password), 503);
    writeAccounts([current, ['alice', 'synthetic_seat_alice', password]]);
    await invalid(login('alice', password));
  });

  it(`${create.name} checks seat access at login and exchange independently of seeded access`, async t => {
    const { listen, writeAccounts } = identityFixture(t);
    const password = 'seat-password-enabled';
    const seat = 'synthetic_seat_alice';
    const agent = 'synthetic_agent';
    writeAccounts([[agent, agent, password], ['alice', seat, password], ['bob', 'synthetic_owner', password]]);
    const enabled = new Set([seat]);
    const { login, exchange, exchangeBinding } = await listen(create, {
      seatBindingEnabled: async bindingId => enabled.has(bindingId),
    });
    await exchangeBinding(await issuedPasswordCode(await login('alice', password)), seat);
    await issuedPasswordCode(await login(agent, password));
    await invalid(login('bob', password));
    const pending = await issuedPasswordCode(await login('alice', password));
    enabled.delete(seat);
    await invalid(login('alice', password));
    await invalid(exchange(pending));
    await issuedPasswordCode(await login(agent, password));
  });
}

for (const { name, create, registeredOnly } of [
  { name: 'default synthetic identity', create: createIdentityProvider },
  { name: 'dedicated password identity', create: createPasswordIdentityServer },
  { name: 'registered pilot', create: createPasswordIdentityServer, registeredOnly: true },
]) {
  describe(name, () => {
    it('holds codes until first change and binds them to the active credential revision', async t => {
      const { file: accountsFile, listen, writeAccounts } = identityFixture(t);
      const aliceBinding = 'synthetic_seat_alice';
      const legacyBinding = 'synthetic_seat_legacy';
      const agentBinding = 'synthetic_seat_synthetic_agent';
      const oldPassword = 'old';
      const temporary = ' synthetic-temporary ';
      const reset = ' synthetic-temporary-reset ';
      const replacement = ' synthetic-replacement ';
      writeAccounts([
        ['legacy', legacyBinding, oldPassword],
        ['seeded-alias', 'synthetic_owner', temporary],
      ], 0o600);
      const file = createSeatPasswordFile(accountsFile);
      const enabled = new Set([legacyBinding, aliceBinding, 'synthetic_seat_limited']);
      let expose = false;
      let offline = false;
      const bindingAllowed = async (binding: string) => {
        if (offline) throw new Error('database unavailable');
        if (expose) chmodSync(accountsFile, 0o644);
        return enabled.has(binding);
      };
      const { login, firstChange, exchange, exchangeBinding } = await listen(create, {
        bindingAllowed, registeredOnly: registeredOnly ?? false,
      });
      function seat(username: string, binding: string) {
        return {
          enroll: (password: string) => file.upsert(username, binding, password, { requireInitialChangeIfMissing: true }),
          login: (password: string) => login(username, password),
          firstChange: (current: string, next: string) => firstChange(username, current, next),
          async exchangeOnce(password: string) {
            const code = await issuedPasswordCode(await login(username, password));
            await exchangeBinding(code, binding);
            await invalid(exchange(code));
          },
        };
      }
      const legacy = seat('legacy', legacyBinding);
      const alice = seat('alice', aliceBinding);
      const agent = seat('synthetic_agent', agentBinding);
      const limited = seat('limited', 'synthetic_seat_limited');
      await invalid(legacy.login(''));
      await legacy.exchangeOnce(oldPassword);
      await invalid(legacy.firstChange(oldPassword, replacement));
      await invalid(login('unconfigured', temporary));
      await invalid(login('seeded-alias', temporary));
      await alice.enroll(temporary);
      await alice.enroll(reset);
      await invalid(alice.login(temporary));
      const outstanding = await issuedPasswordCode(await legacy.login(oldPassword));
      const before = readFileSync(accountsFile);
      offline = true;
      await expectIdentity(legacy.login(oldPassword), 503);
      await expectIdentity(exchange(outstanding), 503);
      await expectIdentity(alice.firstChange(reset, replacement), 503, { error: 'not_written' });
      assert.deepEqual(readFileSync(accountsFile), before);
      offline = false;
      await invalid(exchange(outstanding));
      await legacy.exchangeOnce(oldPassword);
      await expectIdentity(alice.login(reset), 409, { error: 'password_change_required' });
      await agent.enroll(temporary);
      enabled.add(agentBinding);
      await expectIdentity(agent.login(temporary), 409);
      await expectIdentity(agent.firstChange(temporary, replacement), 204);
      await agent.exchangeOnce(replacement);
      enabled.delete(aliceBinding);
      await invalid(alice.login(reset));
      const beforeDeniedChange = readFileSync(accountsFile, 'utf8');
      await invalid(alice.firstChange(reset, replacement));
      assert.equal(readFileSync(accountsFile, 'utf8'), beforeDeniedChange);
      enabled.add(aliceBinding);
      await invalid(alice.firstChange(temporary, replacement));
      await expectIdentity(alice.firstChange(reset, 'invalid-new\npassword'), 400, { error: 'invalid_new_password' });
      if (registeredOnly) {
        expose = true;
        await expectIdentity(alice.firstChange(reset, replacement), 503);
        expose = false;
        chmodSync(accountsFile, 0o600);
        assert.equal(readFileSync(accountsFile, 'utf8'), beforeDeniedChange);
      }
      const changed = await alice.firstChange(reset, replacement);
      assert.equal(changed.status, 204);
      assert.equal(await changed.text(), '');
      await invalid(alice.login(reset));
      await alice.exchangeOnce(replacement);
      const oldRevisionCode = await issuedPasswordCode(await alice.login(replacement));
      // A reset to the same plaintext still creates a new credential revision.
      await alice.enroll(replacement);
      await invalid(exchange(oldRevisionCode));
      await alice.exchangeOnce(replacement);
      const codeBeforeSelfChange = await issuedPasswordCode(await alice.login(replacement));
      const selfReplacement = 'synthetic-updated-password';
      assert.equal(await file.change({
        kind: 'signed-in', username: 'alice', currentPassword: replacement,
        newPassword: selfReplacement, receipt: 'a'.repeat(64), authorizeReplace: replace => replace(),
      }), 'changed');
      await invalid(exchange(codeBeforeSelfChange));
      await alice.exchangeOnce(selfReplacement);
      await alice.enroll(reset);
      await alice.exchangeOnce(reset);
      assert.equal(readFileSync(accountsFile, 'utf8').includes(reset), false);

      await limited.enroll(temporary);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await invalid(limited.firstChange('wrong-password', replacement));
      }
      await invalid(limited.firstChange(temporary, replacement));
      await invalid(limited.login(temporary));
    });
  });
}

describe('identity admission', () => {
  it('admits loopback Host headers and rejects a public one', () => {
    for (const host of ['127.0.0.1', '127.0.0.1:43101', 'localhost:43101', '[::1]:43101']) {
      assert.equal(isAdmittedHost(host), true, `${host} should be admitted`);
    }
    for (const host of ['agent-pass.jianghua.site', 'agent-pass.jianghua.site:443', undefined, '']) {
      assert.equal(isAdmittedHost(host), false);
    }
  });

  it('permits an extra hostname only when explicitly configured', () => {
    const environment = { CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS: 'probe.example.test' };
    assert.equal(isAdmittedHost('probe.example.test', environment), true);
    assert.equal(isAdmittedHost('probe.example.test:443', environment), true);
    assert.equal(isAdmittedHost('agent-pass.jianghua.site', environment), false);
  });

  it('forwards an explicit identity host into the password process environment', () => {
    for (const host of [undefined, 'agent-pass.jianghua.site']) {
      const env = identityProcessEnvironment({ PATH: '/bin', CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS: host }, PRODUCTION_STACK_ROOT);
      assert.equal(env.CUSTOMER_AGENT_STACK_ROOT, PRODUCTION_STACK_ROOT);
      assert.equal(env.CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS, host);
    }
  });

  it('refuses to load accounts from a missing file instead of seeding a default', t => {
    const dir = temporaryDirectory(t, 'identity-accounts-');
    assert.throws(
      () => loadPasswordAccounts(path.join(dir, 'absent.json')),
      /identity accounts file is missing/,
    );
    const empty = path.join(dir, 'empty.json');
    writeFileSync(empty, '[]');
    assert.throws(() => loadPasswordAccounts(empty), /contains no usable account/);
  });

  it('keeps legacy synthetic entry closed to private administrator bindings', async t => {
    const { listen, writeAccounts } = identityFixture(t);
    const password = 'private-admin-password';
    writeAccounts([
      ['a', 'synthetic_seat_a', password],
      ['master', 'binding-private-admin', password],
    ]);
    const legacy = await listen(createIdentityProvider, {
      bindingAllowed: async bindingId => bindingId === 'binding-private-admin' || bindingId === 'synthetic_seat_a',
    });
    const product = await listen(createPasswordIdentityServer, {
      bindingAllowed: async bindingId => bindingId === 'binding-private-admin',
    });
    await invalid(legacy.login('master', password));
    await expectIdentity(legacy.login('a', password), 200);
    const code = await issuedPasswordCode(await product.login('master', password));
    await product.exchangeBinding(code, 'binding-private-admin');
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

  it('fails closed on a present but invalid file rather than falling back', t => {
    const directory = temporaryDirectory(t, 'stack-content-env-');
    const file = path.join(directory, 'content.env');
    writeFileSync(file, 'DATABASE_NAME=customer_agent_formal\nCONTENT_INTENT_TAXONOMY_VERSION=\n');
    // A quiet fallback would leave the stack filing reviews under `synthetic_coach`.
    assert.throws(
      () => loadContentStackConfig(file),
      /content\.env: CONTENT_INTENT_TAXONOMY_VERSION must not be empty/u,
    );
  });

  for (const [input, reason] of [
    ['DATABASE_NAM=customer_agent_formal', /content\.env: unknown key DATABASE_NAM/u],
    ['CONTENT_INTENT_ID=a\nCONTENT_INTENT_ID=b', /content\.env: duplicate CONTENT_INTENT_ID/u],
    ['DATABASE_NAME=Customer-Agent', /content\.env: DATABASE_NAME must be a lower-case SQL identifier/u],
  ] as const) it(`rejects invalid content.env: ${input.split('=')[0]}`, () => {
    assert.throws(() => parseContentEnvFile(input), reason);
  });

  it('keeps ports stable through mkdir under an alias', t => {
    const root = temporaryDirectory(t, 'ports-');
    const alias = path.join(root, 'alias');
    symlinkSync(root, alias, 'dir');
    const fresh = path.join(alias, 'new');
    const ports = stackPortPairForRoot(fresh);
    mkdirSync(fresh);
    assert.deepEqual(stackPortPairForRoot(realpathSync(fresh)), ports);
  });

  it('keeps shifted port pairs disjoint across roots', () => {
    // Adjacent offsets used to collide at 43176. Check whole pairs, including across roots.
    assert.equal(stackPortOffset(DEFAULT_STACK_ROOT), 0, 'the default root keeps the ports it has always used');
    const span = Math.max(...Object.values(PREFERRED_PORTS)) - Math.min(...Object.values(PREFERRED_PORTS)) + 1;
    const offsets = new Set<number>();
    for (let i = 0; i < 400; i++) offsets.add(stackPortOffset(`/tmp/stack-${String(i)}`));
    assert.ok(offsets.size > 10, `expected several distinct offsets, got ${String(offsets.size)}`);
    const claimed = new Set<number>();
    for (const offset of offsets) {
      assert.equal(offset % span, 0);
      for (const preferred of Object.values(PREFERRED_PORTS)) {
        const port = preferred + offset;
        assert.equal(isReservedSyntheticPort(port), false, `reserved port ${String(port)}`);
        assert.ok(!claimed.has(port), `duplicate port ${String(port)}`);
        claimed.add(port);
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
  function rejectApiEnv(contents: string, reason: RegExp): void {
    assert.throws(() => parseApiEnvFile(contents), reason);
  }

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
      const key = line.split('=')[0];
      rejectApiEnv(line, new RegExp(`api\\.env: ${key} is derived from the stack root`, 'u'));
    }
  });

  it('fails closed on an empty value and a malformed profile name', () => {
    rejectApiEnv('LOG_HASH_KEY=', /api\.env: LOG_HASH_KEY must not be empty/u);
    rejectApiEnv('CUSTOMER_AGENT_PROFILE=Production', /api\.env: CUSTOMER_AGENT_PROFILE must be a lower-case profile name/u);
    rejectApiEnv('LOG_HASH_KEY=a\nLOG_HASH_KEY=b', /api\.env: duplicate LOG_HASH_KEY/u);
  });

  it('lets a portable key replace the synthetic constant', () => {
    // Production HMAC keys must follow the migrated data.
    const profile = {
      ...profileFields(PRODUCTION_STACK_ROOT, RUNTIME_PORT_PAIRS.production.api, RUNTIME_PORT_PAIRS.production.identity),
      environment: 'production',
      databaseName: 'customer_agent_formal',
    } as const;
    const environment = apiEnvironment(profile, parseApiEnvFile('LOG_HASH_KEY=real-material'));
    assert.equal(environment.LOG_HASH_KEY, 'real-material');
    assert.equal(environment.INTAKE_BUSINESS_DATABASE_URL, undefined);
    // The DSN still comes from the profile, never from the file.
    assert.match(String(environment.DATABASE_URL), /host=%2Fsrv%2Fcustomer-agent%2Fstack%2Fdata%2Fpg15-socket&port=43199/u);
  });

  it('rejects unavailable profiles, reserved review ports and a misplaced launcher selector', () => {
    for (const profile of ['demo', 'single-host', 'multi-instance', 'unknown']) {
      rejectApiEnv(`CUSTOMER_AGENT_PROFILE=${profile}`, /CUSTOMER_AGENT_PROFILE/u);
    }
    for (const port of ['43210', '043211']) {
      rejectApiEnv(`CUSTOMER_AGENT_REVIEW_LOGIN_PORT=${port}`, /CUSTOMER_AGENT_REVIEW_LOGIN_PORT/u);
    }
    rejectApiEnv('CUSTOMER_AGENT_PILOT_IDENTITY_MODE=password', /CUSTOMER_AGENT_PILOT_IDENTITY_MODE/u);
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
      ...profileFields(stackRoot, ports.api, ports.identity), databaseName, clientId: 'synthetic-client',
    }, stackRoot);
  }

  const stackRoot = path.join(realpathSync(tmpdir()), 'stack-api-env-fixture');
  const profile = profileFor(stackRoot, 'synthetic_recorded');
  function environmentWith(overrides: Partial<Parameters<typeof stackApiEnvironment>[0]> = {}) {
    return stackApiEnvironment({ profile, content: undefined, feishu: undefined, apiConfig: undefined, ...overrides });
  }
  const feishu = parseFeishuEnvFile([
    'AUTH_MODE=feishu',
    'FEISHU_APP_ID=cli_synthetic0001',
    'FEISHU_APP_SECRET=synthetic-feishu-secret-material-0001',
    'FEISHU_REDIRECT_URI=https://synthetic.example/v1/auth/callback',
    'FEISHU_BINDINGS=ou_syntheticowner:owner',
  ].join('\n'));

  it('preserves the complete synthetic defaults and recorded database when optional files are absent', () => {
    assert.deepEqual(environmentWith(), apiEnvironment(profile, {
      CONTENT_INTENT_TAXONOMY_VERSION: 'itax_synthetic_stack_v1',
      CONTENT_INTENT_ID: 'intent_synthetic_stack_shipping',
      CONTENT_REVIEW_LEAD_SUBJECT: 'synthetic_coach',
      CONTENT_REVIEW_MANAGER_SUBJECT: 'synthetic_owner',
      CONTENT_REVIEW_EVIDENCE_ID: 'EVD-STACK-REVIEW-001',
    }));
    const content = parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_custom');
    const environment = environmentWith({ content });
    assert.equal(environment.CONTENT_INTENT_ID, 'intent_synthetic_custom');
    assert.equal(new URL(environment.DATABASE_URL ?? '').pathname, '/synthetic_recorded');
  });

  it('preserves content reviewer precedence, Feishu identity and portable API overrides', () => {
    const fields = {
      CONTENT_INTENT_TAXONOMY_VERSION: 'itax_synthetic_custom',
      CONTENT_INTENT_ID: 'intent_synthetic_custom',
      CONTENT_REVIEW_LEAD_SUBJECT: 'ou_syntheticlead',
      CONTENT_REVIEW_MANAGER_SUBJECT: 'ou_syntheticmanager',
      CONTENT_REVIEW_EVIDENCE_ID: 'EVD-SYNTHETIC-CUSTOM',
    };
    const overrides = { LOG_HASH_KEY: 'synthetic-portable-material-00000001' };
    const encode = (env: Record<string, string>) => Object.entries(env).map(pair => pair.join('=')).join('\n');
    const content = parseContentEnvFile(encode({ DATABASE_NAME: 'synthetic_recorded', ...fields }));
    const apiConfig = parseApiEnvFile(encode(overrides));
    assert.deepEqual(environmentWith({ content, feishu, apiConfig }),
      apiEnvironment(profile, { ...fields, ...overrides }, feishu));
  });

  it('uses the Feishu owner fallback and leaves an omitted manager available to api.env', () => {
    const environment = environmentWith({ feishu });
    assert.equal(environment.CONTENT_REVIEW_LEAD_SUBJECT, 'ou_syntheticowner');
    assert.equal(environment.CONTENT_REVIEW_MANAGER_SUBJECT, undefined);
    const apiConfig = parseApiEnvFile('CONTENT_REVIEW_MANAGER_SUBJECT=ou_syntheticmanager');
    assert.equal(environmentWith({ feishu, apiConfig }).CONTENT_REVIEW_MANAGER_SUBJECT, 'ou_syntheticmanager');
    const content = parseContentEnvFile('CONTENT_REVIEW_LEAD_SUBJECT=ou_syntheticlead');
    const withContent = environmentWith({ feishu, content });
    assert.equal(withContent.CONTENT_REVIEW_LEAD_SUBJECT, 'ou_syntheticlead');
    assert.equal(withContent.CONTENT_REVIEW_MANAGER_SUBJECT, 'ou_syntheticowner');
  });

  it('rejects legal api.env keys colliding with content defaults or explicit content, including equal values', () => {
    const apiConfig = parseApiEnvFile('CONTENT_INTENT_ID=intent_synthetic_stack_shipping');
    for (const content of [undefined, parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_stack_shipping')]) {
      assert.throws(
        () => environmentWith({ content, apiConfig }),
        /api\.env and content\.env both set CONTENT_INTENT_ID/u,
      );
    }
  });

  it('rejects a content database conflicting with the recorded profile', () => {
    const content = parseContentEnvFile('DATABASE_NAME=synthetic_other');
    assert.throws(
      () => environmentWith({ content }),
      /Recorded profile database synthetic_recorded does not match content\.env synthetic_other/u,
    );
  });

  it('retains managed-root requirements while permitting content files with only DATABASE_NAME', () => {
    const managedProfiles = [
      { stackRoot: PRODUCTION_STACK_ROOT, databaseName: 'customer_agent_formal', label: 'production' },
      { stackRoot: WSL_TEST_STACK_ROOT, databaseName: 'synthetic_test', label: 'test' },
    ];
    for (const { stackRoot, databaseName, label } of managedProfiles) {
      const managedProfile = profileFor(stackRoot, databaseName);
      for (const content of [undefined, parseContentEnvFile('CONTENT_INTENT_ID=intent_synthetic_partial')]) {
        assert.throws(
          () => environmentWith({ profile: managedProfile, content }),
          new RegExp(`${label} stack requires content\\.env with DATABASE_NAME`, 'u'),
        );
      }
      const content = parseContentEnvFile(`DATABASE_NAME=${databaseName}`);
      const environment = environmentWith({ profile: managedProfile, content });
      assert.equal(new URL(environment.DATABASE_URL ?? '').pathname, `/${databaseName}`);
      assert.equal(environment.CONTENT_INTENT_ID, 'intent_synthetic_stack_shipping');
    }
  });

  it('retains database-source rules before a profile exists', () => {
    function validate(stackRoot: string, name?: string) {
      const content = name ? parseContentEnvFile(`DATABASE_NAME=${name}`) : undefined;
      validateStackDatabaseConfig({ stackRoot, content, profile: undefined });
    }
    validate(stackRoot);
    validate(WSL_TEST_STACK_ROOT, 'synthetic_test');
    const formal = 'customer_agent_formal';
    assert.throws(() => validate(PRODUCTION_STACK_ROOT, formal), /Production stack profile is missing/u);
    assert.throws(() => validate(PRODUCTION_STACK_ROOT, 'synthetic_other'), /Production stack content\.env must declare customer_agent_formal/u);
    assert.throws(() => validate(WSL_TEST_STACK_ROOT, formal), /Test stack content\.env must not declare customer_agent_formal/u);
  });
});

describe('stack profile reuse', () => {
  const ports = stackPortPairForRoot(STACK_ROOT);
  const local = { ...profileFields(STACK_ROOT, ports.api, ports.identity), environment: 'synthetic-local' };

  it('requires a Mac local profile to opt into password identity', () => {
    const pilot = { ...local, version: 2, identityMode: 'password' };
    for (const change of [{ version: 1 }, { identityMode: undefined }, { environment: 'wsl-test' }]) {
      assert.throws(() => parseStackProfile({ ...pilot, ...change }, STACK_ROOT), /Invalid stack profile/u);
    }
    const read = () => parseStackProfile(pilot, STACK_ROOT);
    if (process.platform === 'darwin') assert.deepEqual(read(), pilot);
    else assert.throws(read, /Invalid stack profile/u);
  });

  it('validates the recorded database before building DSNs or CREATE DATABASE', t => {
    const file = path.join(temporaryDirectory(t, 'stack-profile-'), 'profile.json');
    writeFileSync(file, JSON.stringify(local));
    assert.equal(readProfile(file)?.databaseName, 'customer_agent_synthetic');
    for (const databaseName of [undefined, '', 'Customer-Agent', 'x; DROP DATABASE y', 42]) {
      writeFileSync(file, JSON.stringify({ ...local, databaseName }));
      assert.throws(() => readProfile(file), typeof databaseName === 'string'
        ? /database name is invalid/u : /missing or malformed fields/u);
    }
  });

  it('accepts the legacy untyped production profile only at the production root', () => {
    const profile = parseStackProfile({
      ...profileFields(PRODUCTION_STACK_ROOT, 43115, 43116),
      databaseName: 'customer_agent_formal',
    }, PRODUCTION_STACK_ROOT);
    assert.equal(profile.environment, 'production');
    assert.throws(
      () => parseStackProfile({ ...profile, stackRoot: STACK_ROOT }, STACK_ROOT),
      /production|environment|root mismatch|port pair|formal database/u,
    );
  });

  it('accepts the legacy test profile and rejects cross-wired ports or databases', () => {
    const legacyTest = {
      ...profileFields(WSL_TEST_STACK_ROOT, 43180, 43181),
      databaseName: 'customer_agent_intake_test',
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
    assert.equal(shouldSeedSyntheticCatalog([], undefined), true, 'a plain synthetic stack still seeds');
    assert.equal(shouldSeedSyntheticCatalog(['start', '--no-seed'], undefined), false);
    for (const op of ['start', 'restart']) assert.equal(shouldSeedSyntheticCatalog([op], 'customer_agent_formal'), false);
  });
});

describe('stack database and environment wiring', () => {
  it('uses the recorded database, even when defaults differ', () => {
    const postgres = sourceOf('postgres.ts');
    assert.doesNotMatch(postgres, /connect\(database = DATABASE_NAME/u);
    assert.doesNotMatch(postgres, /export async function ensureDatabase\(cluster: SyntheticCluster, database = /u);
    assert.doesNotMatch(sourceOf(), /cluster\.connect\(\)/u);
    assert.ok(sourceOf().includes('ensureLoginRoles(cluster, profile.databaseName)'));
  });

  it('shares one content.env snapshot with profile resolution, API and the seed decision', () => {
    const stack = sourceOf();
    assert.equal(stack.match(/loadContentStackConfig\(\)/gu)?.length, 1);
    assertIncludes(stack, [
      'loadApiStackConfig()',
      'const environment = stackApiEnvironment({ profile, content, feishu, apiConfig })',
      'validateStackDatabaseConfig({ stackRoot: STACK_ROOT, content, profile: existingProfile })',
      'shouldSeedSyntheticCatalog(process.argv, content?.databaseName)',
    ]);
  });
});

describe('stack start modes', () => {
  const existingStart = ['start', '--existing-database'];
  const releaseStart = [...existingStart, '--runtime-release'];

  function run(root: string, ...args: string[]) {
    return spawnSync(process.execPath, [new URL('./stack.ts', import.meta.url).pathname, ...args], {
      env: { PATH: process.env.PATH, HOME: root, CUSTOMER_AGENT_STACK_ROOT: root },
      encoding: 'utf8', timeout: 15_000,
    });
  }

  it('excludes Mac writers through aliases and permits status', { skip: process.platform !== 'darwin' }, t => {
    const root = temporaryDirectory(t, 'stack-owner-');
    const alias = path.join(root, 'alias');
    symlinkSync(root, alias);
    const owner = openSync(root, constants.O_DIRECTORY | constants.O_NONBLOCK | 0x20); // Darwin O_EXLOCK
    try {
      for (const args of [
        ['stop'], existingStart, ['restart', '--existing-database'],
        ['destroy'], ['migrate'], ['desktop'], ['packaged-profile'],
        ['anomaly', 'source-suspend', 'fixture'], ['anomaly', 'session-revoke'],
      ]) {
        const result = run(alias, ...args);
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, /busy|in progress/iu);
      }
      assert.equal(run(alias, 'status').status, 0);
      assert.equal(existsSync(path.join(root, 'profile.json')), false);
    } finally { closeSync(owner); }
    const retry = run(alias, ...existingStart);
    assert.equal(retry.status, 1);
    assert.match(retry.stderr, /no profile/u);
  });

  function rejectedStart(t: TestContext, args: string[], reason = /\[stack\] FAILED/u) {
    const root = temporaryDirectory(t, 'stack-invalid-start-');
    const result = run(root, ...args);
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stderr}`);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(path.join(root, 'profile.json')), false);
    assert.equal(existsSync(path.join(root, 'data')), false);
  }

  it('rejects invalid existing-database and runtime-release combinations before changing the stack', t => {
    for (const args of [
      ['restart', '--existing-database'],
      ['start', '--runtime-release', '/absent'],
      ['stop', '--runtime-release', '/absent'],
      releaseStart,
      [...releaseStart, '--foreground'],
      [...releaseStart, '/absent', '--runtime-release', '/other'],
      [...releaseStart, 'relative'],
      [...existingStart, '--unknown'],
    ]) rejectedStart(t, args);
    rejectedStart(t, ['unknown'], /<start \[--no-seed\] \[--foreground\] \[--existing-database \[--runtime-release <absolute-release>\]\]\|stop\|restart \[--existing-database \[--runtime-release <absolute-release>\]\]\|status\|destroy\|desktop\|packaged-profile\|migrate\|anomaly>/u);
    rejectedStart(t, ['anomaly', 'source-suspend'], /source-suspend <source_version_id>/u);
    rejectedStart(t, ['anomaly', 'source-suspend', 'fixture'], /no profile/u);
  });

  it('refuses a missing existing profile through the normal CLI', t => {
    rejectedStart(t, existingStart, /existing-database requires a provisioned stack/u);
  });

  it('can start without importing the synthetic catalog', () => {
    assertIncludes(sourceOf(), ['--no-seed', 'seed: skipped', 'search self-check skipped']);
  });

  it('keeps production children attached for systemd supervision', () => {
    assertIncludes(sourceOf(), [
      "detached: mode === 'detached'", "if (mode === 'detached') child.unref()",
      "process.argv.includes('--foreground')", 'superviseForegroundProcesses(processes.children)',
      'foreground start cannot adopt existing processes', "const FOREGROUND_PROCESS_NAME = 'stack-foreground'",
      'processCommandLine(process.pid)', 'foreground supervisor already running; leaving child ownership to systemd',
    ]);
  });
});

describe('process identity survives a clock correction', () => {
  // NTP moved lstart by 43 minutes on the deploy host. The unchanged command
  // identifies the live child so a restart does not abandon its listener.
  it('treats a record as live when the signature drifted but the command line matches', () => {
    const command = processCommandLine(process.pid);
    assert.ok(command);
    const record = { name: 'drift', pid: process.pid, signature: 'never-matches', startedAt: '', command };
    assert.ok(isOwnedProcessLive(record) && pidIsAlive(record));
  });

  it('refuses reused PIDs and legacy records without a command', () => {
    assert.ok(isAlive(1));
    for (const command of ['/usr/bin/definitely-not-this-process --x', '']) {
      assert.equal(pidIsAlive({ name: 'foreign', pid: 1, signature: 'never-matches', startedAt: '', command }), false);
    }
  });
});
