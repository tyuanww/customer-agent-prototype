import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';

const supported = { skip: process.platform === 'win32' };
const installer = fileURLToPath(new URL('./install-macos-production-profile.mjs', import.meta.url));
const installed = {
  mode: 'product-remote',
  apiOrigin: 'https://agent-auth.jianghua.site',
  identityOrigin: 'https://agent-pass.jianghua.site',
};
const sopContract = JSON.parse(readFileSync(new URL(
  '../../packages/contracts/src/generated/sop-resource-disable/codegen-manifest.generated.json', import.meta.url,
), 'utf8')).contract_set_id;
const appIdentity = { productVersion: '0.3.44', gitSha: 'a'.repeat(40) };

function appFixture(t, identity = { ...appIdentity, formalSopContractSet: sopContract }) {
  const root = mkdtempSync(join(tmpdir(), 'mac-sop-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, '客服话术浮窗.app');
  const contents = join(app, 'Contents');
  const resources = join(contents, 'Resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(contents, 'Info.plist'), '<plist/>');
  writeFileSync(join(resources, 'app.asar'), 'fixture');
  if (identity !== null) writeFileSync(join(resources, 'build-identity.json'), JSON.stringify(identity));
  return app;
}

function profileFixture(t, startingProfile) {
  const directory = mkdtempSync(join(tmpdir(), 'mac-production-profile-'));
  const profile = join(directory, 'synthetic-stack.json');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (startingProfile !== undefined) writeFileSync(profile, startingProfile);
  return {
    directory,
    profile,
    install: (...args) => spawnSync(process.execPath, [installer, directory, ...args], { encoding: 'utf8' }),
  };
}

test('a new install writes the production profile privately and a repeated run keeps it', supported, (t) => {
  const f = profileFixture(t);
  equal(f.install().status, 0);
  deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')), installed);
  equal(statSync(f.profile).mode & 0o777, 0o600);
  const originalInode = statSync(f.profile).ino;
  match(f.install().stdout, /正式配置已存在/u);
  equal(statSync(f.profile).ino, originalInode);
});

test('upgrading a bundled offline profile keeps its original bytes for recovery', supported, (t) => {
  const original = '{ "mode": "synthetic-offline" }\n';
  const f = profileFixture(t, original);
  equal(f.install().status, 0);
  deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')), installed);
  equal(readFileSync(join(f.directory, 'synthetic-stack.offline-before-release.json'), 'utf8'), original);
});

test('an alternate connection profile is retained for a deployment decision', supported, (t) => {
  const original = '{"mode":"synthetic-local","apiOrigin":"http://127.0.0.1:43100","identityOrigin":"http://127.0.0.1:43101"}';
  const f = profileFixture(t, original);
  const result = f.install();
  equal(result.status, 1);
  match(result.stderr, /其他连接配置/u);
  equal(readFileSync(f.profile, 'utf8'), original);
});

test('SOP is explicit and a repeated install preserves the enabled production profile', supported, (t) => {
  const f = profileFixture(t, JSON.stringify(installed));
  const opts = ['--enable-sop', '--app', appFixture(t)];
  const result = f.install(...opts);
  equal(result.status, 0, result.stderr);
  const current = JSON.parse(readFileSync(f.profile, 'utf8'));
  deepEqual(current, { ...installed, sopQuery: 'menokin-sop-unified-v12', sopContractSet: sopContract });
  deepEqual(JSON.parse(readFileSync(join(f.directory, 'synthetic-stack.before-sop.json'), 'utf8')), installed);
  equal(f.install().status, 0);
  equal(f.install(...opts).status, 0);
  deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')), current);
});

test('SOP opt-in only changes a validated equivalent connection and backs up its exact bytes', supported, (t) => {
  const original = JSON.stringify({
    ...installed,
    apiOrigin: 'https://AGENT-AUTH.jianghua.site:443/',
    identityOrigin: 'https://agent-pass.jianghua.site/',
  }, null, 2) + '\n';
  const f = profileFixture(t, original);
  equal(f.install().status, 0);
  equal(readFileSync(f.profile, 'utf8'), original);
  const result = f.install('--enable-sop', '--app', appFixture(t));
  equal(result.status, 0, result.stderr);
  deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')), {
    ...installed, sopQuery: 'menokin-sop-unified-v12', sopContractSet: sopContract,
  });
  equal(readFileSync(join(f.directory, 'synthetic-stack.before-sop.json'), 'utf8'), original);

  const unsafe = JSON.stringify({ ...installed, apiOrigin: installed.apiOrigin + '/api' });
  const other = profileFixture(t, unsafe);
  const refused = other.install('--enable-sop', '--app', appFixture(t));
  equal(refused.status, 1);
  match(refused.stderr, /其他连接配置/u);
  equal(readFileSync(other.profile, 'utf8'), unsafe);
  equal(existsSync(join(other.directory, 'synthetic-stack.before-sop.json')), false);
});

test('missing or mismatched packaged capability fails before any profile or backup write', supported, (t) => {
  const original = JSON.stringify(installed);
  const f = profileFixture(t, original);
  const noTarget = f.install('--enable-sop');
  equal(noTarget.status, 1);
  match(noTarget.stderr, /--app/u);

  for (const identity of [appIdentity, null, { ...appIdentity, formalSopContractSet: sopContract + '-other' }]) {
    const result = f.install('--enable-sop', '--app', appFixture(t, identity));
    equal(result.status, 1);
    match(result.stderr, /未声明匹配的正式 SOP v12 合同/u);
    equal(readFileSync(f.profile, 'utf8'), original);
    deepEqual(readdirSync(f.directory), ['synthetic-stack.json']);
  }

  const absent = join(f.directory, 'new-profile');
  const result = spawnSync(process.execPath, [installer, absent, '--enable-sop', '--app', appFixture(t, appIdentity)]);
  equal(result.status, 1);
  equal(existsSync(absent), false);
});

test('ordinary and SOP installs in the same directory preserve the SOP opt-in', supported, async (t) => {
  const f = profileFixture(t, '{"mode":"synthetic-offline"}');
  const opts = ['--enable-sop', '--app', appFixture(t)];
  const launch = (...args) => once(spawn(process.execPath, [installer, f.directory, ...args], { stdio: 'ignore' }), 'exit');
  const results = await Promise.all([launch(), launch(...opts), launch(), launch(...opts)]);
  deepEqual(results, [[0, null], [0, null], [0, null], [0, null]]);
  const current = JSON.parse(readFileSync(f.profile, 'utf8'));
  equal(current.sopQuery, 'menokin-sop-unified-v12');
});
