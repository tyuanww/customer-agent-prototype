import { SOP_CANDIDATE_CONTRACT_SET_ID } from '@customer-agent/contracts/sop-candidates';
import { SOP_RESOURCE_CONTRACT, SOP_UNIFIED_CONTRACT } from '../../src/shared/sop-unified';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNTIME_PORT_PAIRS } from '@customer-agent/unified-contracts/runtime-ports';
import { workbenchKind } from '../../src/shared/workbench-mode';
import { productOrigin, ProductHttpError } from '../../src/main/product-http';
import {
  PackagedProfileError,
  SYNTHETIC_OFFLINE_PROFILE_JSON,
  SYNTHETIC_STACK_PROFILE_FILE,
  developmentProductProfile,
  projectIntakeShellLine,
  readPackagedProductProfile,
  resolveProductProfile,
  seedPackagedOfflineProfile,
} from '../../src/main/product-runtime-config';

const directories: string[] = [];
const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repositoryRoot = path.resolve(desktopRoot, '../..');
const PACKAGED_PROFILE_ERROR = /synthetic-stack\.json/;
const LOOPBACK_ENV = {
  CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'http://127.0.0.1:43110',
  CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'http://127.0.0.1:43111',
};
const STACK_PROFILE = {
  mode: 'synthetic-local',
  apiOrigin: 'http://127.0.0.1:43100',
  identityOrigin: 'http://127.0.0.1:43101',
};

function userDataDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'product-runtime-config-'));
  directories.push(directory);
  return directory;
}

function write(directory: string, value: unknown): void {
  writeFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), JSON.stringify(value));
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('packaged synthetic product profile', () => {
  it('uses the same remote origin rules at startup and when sending requests', () => {
    const directory = userDataDirectory();
    const remote = { mode: 'product-remote', identityOrigin: 'https://identity.example.test' };
    const canonical = 'https://api.example.test';
    const apiOrigin = 'https://API.example.test:443/';
    write(directory, { ...remote, apiOrigin });
    expect(readPackagedProductProfile(directory)).toEqual({ ...remote, apiOrigin: canonical });
    expect(productOrigin(apiOrigin)).toBe(canonical);
    for (const invalid of ['http://api.example.test', 'https://127.0.0.1', 'https://api.localhost',
      'https://user@api.example.test', canonical + ':8443', canonical + '/path', canonical + '?q=a', canonical + '#hash']) {
      write(directory, { ...remote, apiOrigin: invalid });
      expect(() => readPackagedProductProfile(directory)).toThrow(PackagedProfileError);
      expect(() => productOrigin(invalid)).toThrow(ProductHttpError);
    }
  });

  it('accepts a product-remote https profile', () => {
    const directory = userDataDirectory();
    const remote = {
      mode: 'product-remote',
      apiOrigin: 'https://agent-auth.jianghua.site',
      identityOrigin: 'https://agent-id.jianghua.site',
    };
    write(directory, remote);
    expect(readPackagedProductProfile(directory)).toEqual(remote);
    for (const overrides of [{ apiOrigin: 'https://10.0.0.5' }, { mode: 'synthetic-local' }]) {
      write(directory, { ...remote, ...overrides });
      expect(() => readPackagedProductProfile(directory)).toThrow(PACKAGED_PROFILE_ERROR);
    }
  });

  it('restricts account-only profiles to explicit local origins and isolates packaged settings', () => {
    const directory = userDataDirectory();
    const env = { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_LOGIN_MODE: 'account' };
    const local = { ...STACK_PROFILE, loginMode: 'account' };
    expect(developmentProductProfile(env)?.loginMode).toBe('account');
    write(directory, STACK_PROFILE);
    expect(resolveProductProfile(true, directory, env)).toEqual(STACK_PROFILE);
    write(directory, local);
    expect(resolveProductProfile(true, directory, LOOPBACK_ENV)).toEqual(local);
    for (const mode of ['both', '', false, null]) {
      write(directory, { ...local, loginMode: mode });
      expect(() => readPackagedProductProfile(directory)).toThrow();
    }
    expect(() => developmentProductProfile({ ...env, CUSTOMER_AGENT_DESKTOP_LOGIN_MODE: 'both' })).toThrow();
    expect(() => developmentProductProfile({ CUSTOMER_AGENT_DESKTOP_LOGIN_MODE: 'account' })).toThrow();
  });

  it('accepts the exact loopback profile the stack writes', () => {
    const directory = userDataDirectory();
    write(directory, STACK_PROFILE);
    expect(readPackagedProductProfile(directory)).toEqual(STACK_PROFILE);
  });

  it('accepts the WSL test pair and rejects production or cross-wired loopback pairs', () => {
    const directory = userDataDirectory();
    const pair = {
      mode: 'synthetic-local',
      apiOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.wslTest.api)}`,
      identityOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.wslTest.identity)}`,
      contentIntake: 'faq-v2',
    };
    write(directory, pair);
    expect(readPackagedProductProfile(directory)).toEqual(pair);

    for (const [api, identity] of [
      [RUNTIME_PORT_PAIRS.production.api, RUNTIME_PORT_PAIRS.production.identity],
      [RUNTIME_PORT_PAIRS.wslTest.api + 2, RUNTIME_PORT_PAIRS.wslTest.api + 10],
    ] as const) {
      write(directory, {
        mode: 'synthetic-local',
        apiOrigin: `http://127.0.0.1:${String(api)}`,
        identityOrigin: `http://127.0.0.1:${String(identity)}`,
      });
      expect(() => readPackagedProductProfile(directory), String(api)).toThrow(PACKAGED_PROFILE_ERROR);
    }
  });

  it.each([43209, 43210, 43211])('isolates Mac business ports from a synthetic pair starting at %i', api => {
    const directory = userDataDirectory();
    const apiOrigin = `http://127.0.0.1:${String(api)}`;
    const identityOrigin = `http://127.0.0.1:${String(api + 1)}`;
    write(directory, { mode: 'synthetic-local', apiOrigin, identityOrigin, contentIntake: 'faq-v2' });
    expect(() => readPackagedProductProfile(directory)).toThrow(PACKAGED_PROFILE_ERROR);
    expect(() => developmentProductProfile({
      CUSTOMER_AGENT_DESKTOP_API_ORIGIN: apiOrigin,
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: identityOrigin,
    })).toThrow();
  });

  it.each([
    ['https://api.example.test', 'http://127.0.0.1:43211'],
    ['https://api.example.test', 'http://127.1:043211/'],
    ['http://2130706433:043210', 'https://identity.example.test'],
    ['http://127.0.0.1:43210', 'https://identity.example.test'],
  ])('refuses to mix a remote origin and a Mac business service (%s, %s)', (apiOrigin, identityOrigin) => {
    expect(() => developmentProductProfile({
      CUSTOMER_AGENT_DESKTOP_API_ORIGIN: apiOrigin,
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: identityOrigin,
    })).toThrow();
  });

  it('fail-closes for a missing, malformed or widened profile', () => {
    const directory = userDataDirectory();
    expect(() => readPackagedProductProfile(directory)).toThrow(PACKAGED_PROFILE_ERROR);

    // A userinfo origin must be rejected. Built from parts so this fixture is
    // not itself a credential-shaped literal.
    const withUserinfo = `http://${['user', 'pass'].join(':')}@127.0.0.1:43100`;
    const cases: readonly unknown[] = [
      { mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:43100' },
      { mode: 'production', apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: 'http://10.0.0.5:43100', identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: 'https://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:80', identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:43100/v1', identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: withUserinfo, identityOrigin: 'http://127.0.0.1:43101' },
      { mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43100' },
      { mode: 'synthetic-local', apiOrigin: 'http://localhost:43100', identityOrigin: 'http://127.0.0.1:43101' },
    ];
    for (const value of cases) {
      write(directory, value);
      expect(() => readPackagedProductProfile(directory), JSON.stringify(value)).toThrow(PACKAGED_PROFILE_ERROR);
    }

    writeFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), 'not json');
    expect(() => readPackagedProductProfile(directory)).toThrow(PACKAGED_PROFILE_ERROR);
    writeFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), '');
    expect(() => readPackagedProductProfile(directory)).toThrow(PACKAGED_PROFILE_ERROR);
  });

  it('starts packaged S0 only from an explicit synthetic-offline file, not from a missing file', () => {
    const directory = userDataDirectory();
    expect(() => resolveProductProfile(true, directory, LOOPBACK_ENV)).toThrow(
      expect.objectContaining({ kind: 'missing' }),
    );

    write(directory, { mode: 'synthetic-offline' });
    expect(readPackagedProductProfile(directory)).toBeUndefined();
    expect(resolveProductProfile(true, directory, LOOPBACK_ENV)).toBeUndefined();

    write(directory, { mode: 'synthetic-offline', apiOrigin: 'http://127.0.0.1:43100' });
    expect(() => readPackagedProductProfile(directory)).toThrow(
      expect.objectContaining({ kind: 'invalid' }),
    );
    write(directory, { mode: 'synthetic-offline', extra: true });
    expect(() => readPackagedProductProfile(directory)).toThrow(
      expect.objectContaining({ kind: 'invalid' }),
    );
  });

  it('seeds userData from an exact bundled offline document and never overwrites an existing profile', () => {
    const directory = userDataDirectory();
    const bundle = path.join(directory, 'bundle');
    mkdirSync(bundle);
    const bundled = path.join(bundle, 'synthetic-offline.json');
    writeFileSync(bundled, '{\n  "mode": "synthetic-offline"\n}\n');

    expect(seedPackagedOfflineProfile({
      userDataDirectory: directory,
      bundledOfflinePath: bundled,
    })).toBe('seeded');
    expect(readFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), 'utf8')).toBe(
      SYNTHETIC_OFFLINE_PROFILE_JSON,
    );
    expect(resolveProductProfile(true, directory, LOOPBACK_ENV, bundled)).toBeUndefined();

    write(directory, STACK_PROFILE);
    expect(seedPackagedOfflineProfile({
      userDataDirectory: directory,
      bundledOfflinePath: bundled,
    })).toBe('present');
    expect(JSON.parse(readFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), 'utf8'))).toEqual(
      STACK_PROFILE,
    );

    const empty = userDataDirectory();
    expect(() => resolveProductProfile(true, empty, LOOPBACK_ENV)).toThrow(
      expect.objectContaining({ kind: 'missing' }),
    );
    writeFileSync(bundled, JSON.stringify({ mode: 'synthetic-offline', extra: true }));
    const poisoned = userDataDirectory();
    expect(seedPackagedOfflineProfile({
      userDataDirectory: poisoned,
      bundledOfflinePath: bundled,
    })).toBe('skipped');
    expect(() => readPackagedProductProfile(poisoned)).toThrow(
      expect.objectContaining({ kind: 'missing' }),
    );
  });

  function expectProfileError(directory: string, kind: PackagedProfileError['kind']) {
    try {
      readPackagedProductProfile(directory);
      expect.unreachable('invalid profile loaded');
    } catch (error) {
      expect(error).toBeInstanceOf(PackagedProfileError);
      expect(error).toMatchObject({ kind });
    }
  }

  it('distinguishes a missing profile from a rejected one so the notice can differ', () => {
    const directory = userDataDirectory();
    expectProfileError(directory, 'missing');
    write(directory, { ...STACK_PROFILE, mode: 'production' });
    expectProfileError(directory, 'invalid');
    writeFileSync(path.join(directory, SYNTHETIC_STACK_PROFILE_FILE), 'not json');
    expectProfileError(directory, 'invalid');
  });

  it.each(['directory', 'file'])('reports an unreadable profile %s as unreadable', kind => {
    const directory = path.join(userDataDirectory(), 'locked');
    mkdirSync(directory);
    write(directory, STACK_PROFILE);
    const target = kind === 'directory' ? directory : path.join(directory, SYNTHETIC_STACK_PROFILE_FILE);
    chmodSync(target, 0o000);
    try {
      expectProfileError(directory, 'unreadable');
    } finally {
      chmodSync(target, kind === 'directory' ? 0o700 : 0o600);
    }
  });

  it('refuses a symlinked profile file', () => {
    const directory = userDataDirectory();
    const target = path.join(directory, 'real.json');
    writeFileSync(target, JSON.stringify(STACK_PROFILE));
    const nested = path.join(directory, 'nested');
    mkdirSync(nested);
    symlinkSync(target, path.join(nested, SYNTHETIC_STACK_PROFILE_FILE));
    expect(() => readPackagedProductProfile(nested)).toThrow(PACKAGED_PROFILE_ERROR);
  });

  it('ignores environment origins in packaged mode and does not read the file unpackaged', () => {
    const directory = userDataDirectory();
    expect(() => resolveProductProfile(true, directory, LOOPBACK_ENV)).toThrow(PACKAGED_PROFILE_ERROR);

    write(directory, STACK_PROFILE);
    expect(resolveProductProfile(true, directory, LOOPBACK_ENV)).toEqual(STACK_PROFILE);
    expect(resolveProductProfile(false, directory, {})).toBeUndefined();
    expect(resolveProductProfile(false, directory, LOOPBACK_ENV)).toEqual({
      mode: 'synthetic-local',
      apiOrigin: 'http://127.0.0.1:43110',
      identityOrigin: 'http://127.0.0.1:43111',
    });
    expect(resolveProductProfile(false, directory, {
      CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'https://agent-auth.jianghua.site',
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'https://agent-id.jianghua.site',
    })).toEqual({
      mode: 'product-remote',
      apiOrigin: 'https://agent-auth.jianghua.site',
      identityOrigin: 'https://agent-id.jianghua.site',
    });
  });

  it('wires packaged startup through resolveProductProfile and the stack userData path', () => {
    const main = readFileSync(path.join(desktopRoot, 'src/main/main.ts'), 'utf8');
    const stackProfile = readFileSync(path.join(repositoryRoot, 'scripts/synthetic-stack/profile.ts'), 'utf8');
    const packageJson = JSON.parse(readFileSync(path.join(desktopRoot, 'package.json'), 'utf8')) as {
      build: { productName: string };
    };
    expect(packageJson.build.productName).toBe('客服话术浮窗');
    expect(main).toContain("app.setName('客服话术浮窗 Demo')");
    expect(main.indexOf("app.setName('客服话术浮窗 Demo')")).toBeLessThan(
      main.indexOf('app.requestSingleInstanceLock()'),
    );
    expect(main).toContain('resolveProductProfile(');
    expect(main).toContain('bundledOfflineProfilePath(process.resourcesPath)');
    expect(main).not.toContain('developmentProductProfile(process.env)');
    expect(main).not.toContain('readPackagedProductProfile(userDataDirectory)');
    expect(stackProfile).toContain('defaultDesktopUserDataDirectory');
    expect(stackProfile).toContain('desktopPackagedProfilePath');
    expect(stackProfile).toContain("'Library', 'Application Support', DESKTOP_APP_NAME");
    expect(stackProfile).toContain("'AppData', 'Roaming'");
    expect(stackProfile).toContain("'.config'");
    expect(stackProfile).toContain('XDG_CONFIG_HOME');
    expect(stackProfile).toContain("'synthetic-stack.json'");
  });

  it('normalizes loopback development origins and rejects incomplete or invalid origins', () => {
    expect(developmentProductProfile({})).toBeUndefined();
    expect(developmentProductProfile({
      CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'http://127.0.0.1:43100/',
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'http://127.0.0.1:43101/',
    })).toEqual({ mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101' });
    // A half-configured or widened pair must fail loudly rather than silently
    // falling back to the offline fixture profile.
    for (const environment of [
      { CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'http://127.0.0.1:43100' },
      { CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'http://127.0.0.1:43101' },
      { CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'http://example.com:43100', CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'http://127.0.0.1:43101' },
      { CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'http://127.0.0.1:43100', CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'not-a-url' },
      {
        CUSTOMER_AGENT_DESKTOP_API_ORIGIN: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.api)}`,
        CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.identity)}`,
      },
    ]) {
      expect(() => developmentProductProfile(environment), JSON.stringify(environment)).toThrow(/loopback/);
    }
  });
});

it('preserves the explicit synthetic FAQ shell projection and remote compatibility', () => {
  expect(developmentProductProfile({ ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2' })).toMatchObject({ contentIntake: 'faq-v2' });
  for (const env of [
    { CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2' },
    { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'true' },
    { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'https://synthetic.invalid' },
  ]) expect(() => developmentProductProfile(env)).toThrow();
  const directory = userDataDirectory();
  write(directory, { ...STACK_PROFILE, contentIntake: 'faq-v2' });
  const parsed = readPackagedProductProfile(directory);
  expect(parsed).toMatchObject({ mode: 'synthetic-local', contentIntake: 'faq-v2' });
  expect(projectIntakeShellLine(parsed)).toEqual({ profileMode: 'synthetic-local', contentIntake: 'faq-v2' });
  write(directory, { mode: 'product-remote', apiOrigin: 'https://synthetic-api.invalid', identityOrigin: 'https://synthetic-id.invalid', contentIntake: 'faq-v2' });
  expect(readPackagedProductProfile(directory)).toEqual({
    mode: 'product-remote',
    apiOrigin: 'https://synthetic-api.invalid',
    identityOrigin: 'https://synthetic-id.invalid',
  });
  expect(projectIntakeShellLine(readPackagedProductProfile(directory))).toBeNull();
  expect(projectIntakeShellLine({ contentIntake: 'faq-v2' })).toBeNull();
  expect(projectIntakeShellLine({
    mode: 'synthetic-local',
    apiOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.wslTest.api)}`,
    identityOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.wslTest.identity)}`,
    contentIntake: 'faq-v2',
  })).toEqual({ profileMode: 'synthetic-local', contentIntake: 'faq-v2' });
  expect(JSON.stringify(projectIntakeShellLine({
    mode: 'synthetic-local',
    apiOrigin: 'http://127.0.0.1:43100',
    identityOrigin: 'http://127.0.0.1:43101',
    contentIntake: 'faq-v2',
  }))).not.toMatch(/43100|password|DATABASE|secret/);
  expect(projectIntakeShellLine({ mode: 'synthetic-local', apiOrigin: 'http://127.0.0.1:43100', identityOrigin: 'http://127.0.0.1:43101' })).toBeNull();
  expect(projectIntakeShellLine(null)).toBeNull();
  expect(projectIntakeShellLine(undefined)).toBeNull();
  expect(projectIntakeShellLine({
    mode: 'synthetic-local',
    apiOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.api)}`,
    identityOrigin: `http://127.0.0.1:${String(RUNTIME_PORT_PAIRS.production.identity)}`,
    contentIntake: 'faq-v2',
  })).toBeNull();
});

it.each([
  { input: STACK_PROFILE, mode: 'synthetic-local', kind: 'legacy' },
  { input: { ...STACK_PROFILE, contentIntake: 'faq-v2' }, mode: 'synthetic-local', kind: 'faq-v2' },
  { input: { mode: 'product-remote', apiOrigin: 'https://api.example.com/', identityOrigin: 'https://id.example.com:443/' }, mode: 'product-remote', kind: 'product-remote' },
  { input: { mode: 'product-remote', apiOrigin: 'https://api.example.com', identityOrigin: 'https://id.example.com', contentIntake: 'faq-v2' }, mode: 'product-remote', kind: 'product-remote' },
  { input: { mode: 'synthetic-offline' }, mode: undefined, kind: 'legacy' },
])('retains $mode and the existing $kind navigation when resolving a packaged profile', ({ input, mode, kind }) => {
  const directory = userDataDirectory();
  write(directory, input);
  const profile = resolveProductProfile(true, directory, LOOPBACK_ENV);
  expect(profile?.mode).toBe(mode);
  expect(workbenchKind(profile)).toBe(kind);
  if (profile) expect(Object.isFrozen(profile)).toBe(true);
});

it.each([
  { api: 'https://api.example.com', identity: 'http://127.0.0.1:43101', mode: 'product-remote' },
  { api: 'http://127.0.0.1:43100', identity: 'https://id.example.com', mode: 'synthetic-local' },
])('preserves existing development origin combinations with API mode $mode', ({ api, identity, mode }) => {
  expect(developmentProductProfile({
    CUSTOMER_AGENT_DESKTOP_API_ORIGIN: api,
    CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: identity,
  })).toEqual({ mode, apiOrigin: api, identityOrigin: identity });
});


describe('independent SOP synthetic opt-in', () => {
  it('requires explicit loopback FAQ mode and never enables remote profiles', () => {
    const optIn = { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2', CUSTOMER_AGENT_DESKTOP_SOP_QUERY: 'menokin-sop-query-v1' };
    expect(developmentProductProfile(optIn)?.sopQuery).toBe('menokin-sop-query-v1');
    expect(developmentProductProfile(LOOPBACK_ENV)?.sopQuery).toBeUndefined();
    expect(() => developmentProductProfile({ ...optIn, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: undefined })).toThrow();
    expect(() => developmentProductProfile({ ...optIn, CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'https://api.example.com', CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'https://identity.example.com' })).toThrow();
    const directory = userDataDirectory();
    write(directory, { mode:'product-remote', apiOrigin:'https://api.example.com', identityOrigin:'https://identity.example.com', contentIntake:'faq-v2', sopQuery:'menokin-sop-query-v1' });
    expect(() => readPackagedProductProfile(directory)).toThrow();
    write(directory, {...STACK_PROFILE,contentIntake:'faq-v2',sopQuery:'menokin-sop-query-v1'});
    expect(readPackagedProductProfile(directory)?.sopQuery).toBe('menokin-sop-query-v1');
  });
});


describe('explicit unified SOP contract selection', () => {
  it('keeps legacy default and requires exact v11 profile plus manifest', () => {
    expect(developmentProductProfile({ ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2' })?.sopQuery).toBeUndefined();
    const env = { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2', CUSTOMER_AGENT_DESKTOP_SOP_QUERY: 'menokin-sop-unified-v11', CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: SOP_UNIFIED_CONTRACT };
    expect(developmentProductProfile(env)).toMatchObject({ sopQuery: 'menokin-sop-unified-v11', sopContractSet: SOP_UNIFIED_CONTRACT });
    for (const value of [undefined, '', 'cs-ai-c11-openapi-1.29.1-schema-1.33-000000000000']) {
      expect(() => developmentProductProfile({ ...env, CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: value })).toThrow();
    }
  });
  it('validates packaged exact selection and rejects it for remote profiles', () => {
    const directory = userDataDirectory();
    const profile = { ...STACK_PROFILE, contentIntake: 'faq-v2', sopQuery: 'menokin-sop-unified-v11', sopContractSet: SOP_UNIFIED_CONTRACT };
    write(directory, profile);
    expect(readPackagedProductProfile(directory)).toMatchObject({ sopQuery: 'menokin-sop-unified-v11' });
    write(directory, { ...profile, sopContractSet: 'wrong' }); expect(() => readPackagedProductProfile(directory)).toThrow();
    write(directory, { ...profile, mode: 'product-remote' }); expect(() => readPackagedProductProfile(directory)).toThrow();
  });
});


describe('formal v12 SOP profile', () => {
  it('requires the exact v12 manifest and preserves legacy defaults', () => {
    expect(SOP_RESOURCE_CONTRACT).toBe('cs-ai-c11-openapi-1.30.1-schema-1.35-5fb5c1285056');
    const env = { ...LOOPBACK_ENV, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2',
      CUSTOMER_AGENT_DESKTOP_SOP_QUERY: 'menokin-sop-unified-v12', CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: SOP_RESOURCE_CONTRACT };
    expect(developmentProductProfile(env)).toMatchObject({ sopQuery: 'menokin-sop-unified-v12', sopContractSet: SOP_RESOURCE_CONTRACT });
    for (const contract of [undefined, SOP_UNIFIED_CONTRACT,
      'cs-ai-c11-openapi-1.30.0-schema-1.34-0405c5651564', 'cs-ai-c11-openapi-1.30.0-schema-1.34-000000000000']) {
      expect(() => developmentProductProfile({ ...env, CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: contract })).toThrow();
    }
    expect(developmentProductProfile(LOOPBACK_ENV)?.sopQuery).toBeUndefined();
    const directory = userDataDirectory();
    write(directory, { ...STACK_PROFILE, contentIntake: 'faq-v2', sopQuery: 'menokin-sop-unified-v12', sopContractSet: SOP_RESOURCE_CONTRACT });
    expect(readPackagedProductProfile(directory)).toMatchObject({ sopQuery: 'menokin-sop-unified-v12' });
    write(directory, { ...STACK_PROFILE, contentIntake: 'faq-v2', sopQuery: 'menokin-sop-unified-v12',
      sopContractSet: 'cs-ai-c11-openapi-1.30.0-schema-1.34-0405c5651564' });
    expect(() => readPackagedProductProfile(directory)).toThrow();
    write(directory, { ...STACK_PROFILE, contentIntake: 'faq-v2', sopQuery: 'menokin-sop-unified-v12', sopContractSet: SOP_UNIFIED_CONTRACT });
    expect(() => readPackagedProductProfile(directory)).toThrow();
  });
});

describe('managed remote SOP opt-in', () => {
  const remote = { mode: 'product-remote', apiOrigin: 'https://api.example.com', identityOrigin: 'https://identity.example.com' };
  const env = { CUSTOMER_AGENT_DESKTOP_API_ORIGIN: remote.apiOrigin, CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: remote.identityOrigin };
  const v12 = { sopQuery: 'menokin-sop-unified-v12', sopContractSet: SOP_RESOURCE_CONTRACT };
  const v12Env = { CUSTOMER_AGENT_DESKTOP_SOP_QUERY: v12.sopQuery, CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: v12.sopContractSet };

  it('uses the precise v12 contract only when the managed file opts in', () => {
    const directory = userDataDirectory();
    write(directory, remote);
    expect(resolveProductProfile(true, directory, { ...env, ...v12Env })).toEqual(remote);
    write(directory, { ...remote, ...v12 });
    expect(resolveProductProfile(true, directory, LOOPBACK_ENV)).toEqual({ ...remote, ...v12 });
    expect(developmentProductProfile(env)).toEqual(remote);
    expect(() => developmentProductProfile({ ...env, CUSTOMER_AGENT_DESKTOP_LOGIN_MODE: 'account' })).toThrow();
    expect(developmentProductProfile({ ...env, ...v12Env })).toEqual({ ...remote, ...v12 });
  });

  it.each([
    { loginMode: 'account' },
    { sopQuery: ['menokin-sop-unified-v12'] },
    { sopQuery: 'menokin-sop-query-v1', sopContractSet: undefined },
    { sopQuery: 'menokin-sop-unified-v11', sopContractSet: SOP_UNIFIED_CONTRACT },
    { sopContractSet: undefined },
    { sopContractSet: 'cs-ai-c11-openapi-1.30.0-schema-1.34-0405c5651564' },
    { sopCandidateContractSet: SOP_CANDIDATE_CONTRACT_SET_ID },
    { identityOrigin: 'http://127.0.0.1:43101' },
    { apiOrigin: 'http://127.0.0.1:43100' },
  ])('rejects remote packaged opt-in with %j', overrides => {
    const directory = userDataDirectory();
    write(directory, { ...remote, ...v12, ...overrides });
    expect(() => readPackagedProductProfile(directory)).toThrow(PackagedProfileError);
  });

  it('rejects mixed-scheme and W5 development modes for the v12 remote opt-in', () => {
    expect(() => developmentProductProfile({ ...env, ...v12Env, CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: 'http://127.0.0.1:43101' })).toThrow();
    expect(() => developmentProductProfile({ ...env, ...v12Env, CUSTOMER_AGENT_DESKTOP_SOP_CANDIDATE_CONTRACT_SET: SOP_CANDIDATE_CONTRACT_SET_ID })).toThrow();
  });
});

describe('W5 candidate profile', () => {
  it('requires an exact W5 set on the explicit loopback v12 profile', () => {
    const v12 = {
      ...LOOPBACK_ENV,
      CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2',
      CUSTOMER_AGENT_DESKTOP_SOP_QUERY: 'menokin-sop-unified-v12',
      CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET: SOP_RESOURCE_CONTRACT,
    };
    const w5 = { CUSTOMER_AGENT_DESKTOP_SOP_CANDIDATE_CONTRACT_SET: SOP_CANDIDATE_CONTRACT_SET_ID };
    expect(developmentProductProfile(v12)?.sopCandidateContractSet).toBeUndefined();
    expect(developmentProductProfile({ ...v12, ...w5 })?.sopCandidateContractSet).toBe(SOP_CANDIDATE_CONTRACT_SET_ID);
    expect(() => developmentProductProfile({ ...LOOPBACK_ENV, ...w5 })).toThrow();
    expect(() => developmentProductProfile({ ...v12, CUSTOMER_AGENT_DESKTOP_SOP_CANDIDATE_CONTRACT_SET: SOP_RESOURCE_CONTRACT })).toThrow();
    expect(() => developmentProductProfile({ ...v12, ...w5, CUSTOMER_AGENT_DESKTOP_API_ORIGIN: 'https://api.example.com' })).toThrow();
  });

  it('accepts the W5 contract field in userData only with the packaged loopback v12 profile', () => {
    const directory = userDataDirectory();
    const v12 = { ...STACK_PROFILE, contentIntake: 'faq-v2', sopQuery: 'menokin-sop-unified-v12', sopContractSet: SOP_RESOURCE_CONTRACT };
    try {
      write(directory, v12);
      expect(readPackagedProductProfile(directory)?.sopCandidateContractSet).toBeUndefined();
      write(directory, { ...v12, sopCandidateContractSet: SOP_CANDIDATE_CONTRACT_SET_ID });
      expect(readPackagedProductProfile(directory)?.sopCandidateContractSet).toBe(SOP_CANDIDATE_CONTRACT_SET_ID);
      write(directory, { ...v12, sopCandidateContractSet: SOP_RESOURCE_CONTRACT });
      expect(() => readPackagedProductProfile(directory)).toThrow();
      write(directory, { ...v12, mode: 'product-remote', apiOrigin: 'https://api.example.com',
        identityOrigin: 'https://identity.example.com', sopCandidateContractSet: SOP_CANDIDATE_CONTRACT_SET_ID });
      expect(() => readPackagedProductProfile(directory)).toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
