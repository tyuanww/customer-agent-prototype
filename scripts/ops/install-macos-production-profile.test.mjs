import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  equal(f.install('--enable-sop').status, 0);
  const current = JSON.parse(readFileSync(f.profile, 'utf8'));
  equal(current.sopQuery, 'menokin-sop-unified-v12');
  match(current.sopContractSet, /^cs-ai-c11-openapi-/u);
  deepEqual(JSON.parse(readFileSync(join(f.directory, 'synthetic-stack.before-sop.json'), 'utf8')), installed);
  equal(f.install().status, 0);
  equal(f.install('--enable-sop').status, 0);
  deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')), current);
});

test('ordinary and SOP installs in the same directory preserve the SOP opt-in', supported, async (t) => {
  const f = profileFixture(t, '{"mode":"synthetic-offline"}');
  const launch = (...args) => once(spawn(process.execPath, [installer, f.directory, ...args], { stdio: 'ignore' }), 'exit');
  const results = await Promise.all([launch(), launch('--enable-sop'), launch(), launch('--enable-sop')]);
  deepEqual(results, [[0, null], [0, null], [0, null], [0, null]]);
  const current = JSON.parse(readFileSync(f.profile, 'utf8'));
  equal(current.sopQuery, 'menokin-sop-unified-v12');
});
