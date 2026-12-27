import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Pg15Harness } from '../../packages/database/dist/testkit/index.js';
import { applyMigrationPrefix } from '../../packages/database/dist/index.js';
import { generatedMigrationCatalogue } from '../../packages/database/dist/generated/migrations.generated.js';
import { verifyReadinessSuccessor } from '../../packages/database/dist/verifier.js';
import { seedIntakeSyntheticHost } from '../../apps/api/tests/support/intake-synthetic-seed.ts';
import { lockDeploymentContent } from './customer-agent-production-release.mjs';
import {
  DATABASE_DUMP_FILE,
  ROLES_FILE,
  MANIFEST_DIGEST_FILE,
  MANIFEST_FILE,
  OBJECTS_ARCHIVE_FILE,
  acquireBackupLock,
  createBackupSet,
  extractObjectArchive,
  inspectObjectArchive,
  verifyBackupSet,
  readRuntimeContentFingerprint,
} from './backup-set.mjs';

const enabled = process.env.CUSTOMER_AGENT_BACKUP_PG15_INTEGRATION === '1';
const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(testDirectory, '../..');
const databaseName = 'customer_agent_intake_test';
const productionApplicationSha = 'f960913314a2927f39daf3acdef19f63a5d1ebdc';
const productionApplicationVersion = '0.3.35';
const productionDesktopVersion = '0.3.34';
const keepDiagnosticClusters = process.env.CUSTOMER_AGENT_BACKUP_KEEP_DIAGNOSTIC_CLUSTERS === '1';
const backupScript = path.join(testDirectory, 'customer-agent-backup.sh');
const restoreScript = path.join(testDirectory, 'customer-agent-restore-drill.sh');
const credentialMarker = 'credential-must-not-appear-in-output';
const loginFixturePrefix = 'synthetic-mac-restore-';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function pg15Bin() {
  return process.env.CUSTOMER_AGENT_PG15_BIN
    ?? execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
}

function runCli(script, arguments_, environment, expectedStatuses, timeout = 10 * 60_000) {
  const result = spawnSync(script, arguments_, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment,
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  });
  assert.equal(
    result.status !== null && expectedStatuses.includes(result.status),
    true,
    `unexpected exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(`${result.stdout}${result.stderr}`.includes(credentialMarker), false);
  return result;
}

function runRestore(args, environment, evidenceFile, expectedStatuses) {
  return runCli(restoreScript, args, {
    ...environment, CUSTOMER_AGENT_RESTORE_EVIDENCE_FILE: evidenceFile,
  }, expectedStatuses);
}

function assertCleanRestoreFailure(evidence, errorCode) {
  assert.equal(evidence.status, 'FAIL');
  assert.equal(evidence.errorCode, errorCode);
  assert.equal(evidence.scratchCleaned, true);
}

function backupSets(backupRoot) {
  const root = path.join(backupRoot, 'backup-sets');
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.endsWith('.partial'))
    .map((entry) => path.join(root, entry.name))
    .sort();
}

function backupSetDigests(directory) {
  return Object.fromEntries(readdirSync(directory, { withFileTypes: true }).map((entry) => {
    assert.equal(entry.isFile(), true);
    return [entry.name, sha256(readFileSync(path.join(directory, entry.name)))];
  }));
}

function stageBackupSet(source, backupRoot) {
  const setsRoot = path.join(backupRoot, 'backup-sets');
  mkdirSync(setsRoot, { recursive: true });
  const destination = path.join(setsRoot, path.basename(source));
  cpSync(source, destination, { recursive: true });
  return destination;
}

function writePgProxies(directory, { failStop = false } = {}) {
  mkdirSync(directory);
  for (const name of ['postgres', 'initdb', 'pg_ctl', 'createdb', 'psql', 'pg_dump', 'pg_dumpall', 'pg_restore']) {
    const executable = JSON.stringify(path.join(pg15Bin(), name));
    // Stop the real test cluster first, then simulate a lost stop acknowledgement.
    const loseAck = failStop && name === 'pg_ctl';
    writeFileSync(path.join(directory, name), `#!/usr/bin/env node
const args = process.argv.slice(2);
const r = require('node:child_process').spawnSync(${executable}, args, { stdio: 'inherit' });
if (r.error) throw r.error;
process.exitCode = ${loseAck} && args.at(-1) === 'stop' ? 1 : (r.status ?? 1);
`, { mode: 0o755 });
  }
}

function createCopyMutationTools(root, copyRoot) {
  const directory = path.join(root, 'mutating-pg-bin');
  writePgProxies(directory);
  const wrapper = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const dump = args.find(value => value.endsWith('/database.dump'));
const marker = ${JSON.stringify(path.join(root, 'copy-mutated'))};
if (dump && path.dirname(dump).startsWith(${JSON.stringify(path.join(copyRoot, 'backup-sets') + '/.')}) && !fs.existsSync(marker)) {
  const directory = path.dirname(dump);
  const manifestFile = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.application.gitSha = 'a'.repeat(40);
  const raw = JSON.stringify(manifest, null, 2) + '\\n';
  fs.writeFileSync(manifestFile, raw);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), createHash('sha256').update(raw).digest('hex') + '  manifest.json\\n');
  fs.writeFileSync(marker, 'mutated');
}

const result = spawnSync(${JSON.stringify(path.join(pg15Bin(), 'pg_restore'))}, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status === null ? 1 : result.status;
`;
  writeFileSync(path.join(directory, 'pg_restore'), wrapper, { mode: 0o755 });
  return directory;
}

function createEarlyCopyMutation(root, copyRoot) {
  const preload = path.join(root, 'mutate-copy-preload.mjs');
  const marker = path.join(root, 'early-copy-mutated');
  const source = `import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const copy = fs.cpSync;
const marker = ${JSON.stringify(marker)};
fs.cpSync = (...args) => {
  const result = copy(...args);
  const target = String(args[1]);
  if (target.startsWith(${JSON.stringify(path.join(copyRoot, 'backup-sets') + '/.')}) && !fs.existsSync(marker)) {
    const manifestFile = path.join(target, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.application.gitSha = 'a'.repeat(40);
    const raw = JSON.stringify(manifest, null, 2) + '\\n';
    fs.writeFileSync(manifestFile, raw);
    fs.writeFileSync(path.join(target, 'manifest.sha256'), createHash('sha256').update(raw).digest('hex') + '  manifest.json\\n');
    fs.writeFileSync(marker, 'mutated');
  }
  return result;
};
syncBuiltinESMExports();
`;
  writeFileSync(preload, source);
  return { preload, marker };
}

async function verifyBuildIdentityInBackup(root, baseEnvironment) {
  const release = path.join(root, 'identity-release');
  const desktopScripts = path.join(release, 'apps/desktop/scripts');
  const backupScripts = path.join(release, 'scripts/ops');
  mkdirSync(desktopScripts, { recursive: true });
  mkdirSync(backupScripts, { recursive: true });
  cpSync(path.join(repositoryRoot, 'apps/desktop/scripts/write-build-identity.mjs'),
    path.join(desktopScripts, 'write-build-identity.mjs'));
  const sopManifestPath = 'packages/contracts/src/generated/sop-resource-disable/codegen-manifest.generated.json';
  mkdirSync(path.dirname(path.join(release, sopManifestPath)), { recursive: true });
  cpSync(path.join(repositoryRoot, sopManifestPath), path.join(release, sopManifestPath));
  cpSync(path.join(testDirectory, 'backup-set.mjs'), path.join(backupScripts, 'backup-set.mjs'));
  cpSync(path.join(testDirectory, 'release-proof.mjs'), path.join(backupScripts, 'release-proof.mjs'));
  writeFileSync(path.join(release, 'VERSION'), '1.2.3\n');
  writeFileSync(path.join(release, '.gitignore'), '/apps/desktop/build/\n/node_modules\n');
  writeFileSync(path.join(release, 'source.txt'), 'original\n');
  symlinkSync(path.join(repositoryRoot, 'node_modules'), path.join(release, 'node_modules'), 'dir');
  const gitOptions = {
    cwd: release,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull },
    encoding: 'utf8',
  };
  execFileSync('git', ['init', '-q'], gitOptions);
  execFileSync('git', ['add', '.'], gitOptions);
  execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture',
  ], gitOptions);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], gitOptions).trim();
  const environment = { ...baseEnvironment };
  delete environment.CUSTOMER_AGENT_BACKUP_GIT_SHA;
  delete environment.CUSTOMER_AGENT_BACKUP_PRODUCT_VERSION;
  delete environment.CUSTOMER_AGENT_BACKUP_COPY_TO;
  delete environment.CUSTOMER_AGENT_BACKUP_COPY_SCOPE;
  const identity = path.join(desktopScripts, 'write-build-identity.mjs');
  const backup = path.join(backupScripts, 'backup-set.mjs');

  for (const state of ['clean', 'dirty']) {
    if (state === 'dirty') writeFileSync(path.join(release, 'source.txt'), 'modified\n');
    runCli(process.execPath, [identity], environment, [0]);
    const stamp = JSON.parse(readFileSync(path.join(release, 'apps/desktop/build/build-identity.json'), 'utf8'));
    assert.equal(stamp.gitSha, state === 'clean' ? head : 'dirty');
    const stateBackupRoot = path.join(root, `identity-backups-${state}`);
    runCli(process.execPath, [backup, 'backup'], {
      ...environment,
      CUSTOMER_AGENT_BACKUP_ROOT: stateBackupRoot,
    }, [3]);
    const sets = backupSets(stateBackupRoot);
    assert.equal(sets.length, 1);
    const verified = await verifyBackupSet(sets[0], { pgBin: pg15Bin() });
    assert.deepEqual(verified.manifest.application, {
      productVersion: '1.2.3',
      productVersionSource: 'release-version-file',
      gitSha: state === 'clean' ? head : null,
      gitShaSource: state === 'clean' ? 'desktop-build-identity' : 'not-provided',
    });
  }
}

function artifactSummary(directory, file) {
  const bytes = readFileSync(path.join(directory, file));
  return { file, bytes: bytes.length, sha256: sha256(bytes) };
}

function writeTar(store, archive) {
  execFileSync('tar', [
    '--format=ustar',
    '--create',
    '--file', archive,
    '--directory', store,
    'objects',
    'batches',
  ]);
}

function rewriteManifest(directory, change) {
  const manifest = JSON.parse(readFileSync(path.join(directory, MANIFEST_FILE), 'utf8'));
  change(manifest);
  const raw = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(path.join(directory, MANIFEST_FILE), raw);
  writeFileSync(path.join(directory, MANIFEST_DIGEST_FILE), `${sha256(raw)}  ${MANIFEST_FILE}\n`);
}

function cloneSet(source, destinationRoot, backupId) {
  const destination = path.join(destinationRoot, backupId);
  cpSync(source, destination, { recursive: true, errorOnExist: true, force: false });
  rewriteManifest(destination, (manifest) => {
    manifest.backupId = backupId;
  });
  return destination;
}

async function seedSyntheticDatabase(client, migrationCount) {
  await applyMigrationPrefix(client, migrationCount);
  await client.query(`
    CREATE ROLE backup_acl_reader LOGIN PASSWORD '${credentialMarker}';
  `);
  const objectBytes = Buffer.from('synthetic database and object backup fixture\n');
  const extraBytes = Buffer.from('synthetic unreferenced legacy object\n');
  const objectId = `obj_${'1'.repeat(64)}`;
  const extraObjectId = `obj_${'2'.repeat(64)}`;
  const batchId = 'imp_backup_pg15_0001';
  const objectSha = sha256(objectBytes);
  const sourceBindingHash = sha256('synthetic-source-binding');
  await client.query('BEGIN');
  try {
    await client.query(`
      INSERT INTO backend_identity.subject_bindings(
        binding_id,provider,tenant,subject,user_id,subject_hash,enabled,role,authorization_version
      ) VALUES(
        'binding-backup-test','synthetic','tenant-backup','subject-backup','user-backup',$1,true,'agent',1
      )
    `, ['a'.repeat(64)]);
    await client.query(`
      INSERT INTO content_intake.principals(
        principal_id,user_id,tenant_id,app_id,identity_scope,person_key,current_facts_version
      ) VALUES(
        'principal-backup','user-backup','tenant-backup','app-backup','scope-backup','person-backup',1
      )
    `);
    await client.query(`
      INSERT INTO content_intake.principal_facts(
        principal_id,facts_version,department_ids,job_id,enabled,checked_at,valid_until,facts_digest
      ) VALUES(
        'principal-backup',1,ARRAY['department-backup'],'job-backup',true,
        clock_timestamp(),clock_timestamp()+interval '4 minutes',$1
      )
    `, ['b'.repeat(64)]);
    await client.query(`
      INSERT INTO content_intake.scopes(
        scope_id,tenant_id,app_id,brand_id,shop_id,domain
      ) VALUES(
        'scope-backup','tenant-backup','app-backup','brand-backup','shop-backup','product'
      )
    `);
    await client.query(`
      INSERT INTO content_intake.sources(
        source_id,scope_id,current_mapping_version,mode
      ) VALUES('src-backup','scope-backup',1,'legacy')
    `);
    await client.query(`
      INSERT INTO content_intake.source_mappings(
        source_id,version,template_version,rule_version,mapping_version,structure_digest
      ) VALUES(
        'src-backup',1,'faq-p1.1','intake-p1.1','mapping-backup',$1
      )
    `, ['c'.repeat(64)]);
    await client.query(`
      INSERT INTO public.import_batches(
        import_batch_id,source_type,source_ref,source_sha256,source_size_bytes,
        source_binding_hash,status,actor_user_id
      ) VALUES($1,'excel',$2,$3,$4,$5,'validating','user-backup')
    `, [batchId, objectId, objectSha, objectBytes.length, sourceBindingHash]);
    await client.query(`
      INSERT INTO content_intake.objects(
        object_id,source_id,actor_id,tenant_id,app_id,object_key,sha256,bytes,mime,purpose,received_at
      ) VALUES(
        $1,'src-backup','principal-backup','tenant-backup','app-backup',$2,$3,$4,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','input',clock_timestamp()
      )
    `, [objectId, `intake/${objectId}`, objectSha, objectBytes.length]);
    await client.query(`INSERT INTO public.import_batches(
      import_batch_id,source_type,source_ref,source_binding_hash,status,actor_user_id
    ) VALUES ('legacy-batch','seed','synthetic-seed',$1,'validating','user-backup')`, [sourceBindingHash]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  return {
    objectBytes,
    extraBytes,
    objectId,
    extraObjectId,
    batchId,
    objectSha,
    sourceBindingHash,
  };
}

async function seedRestoreLogins(client) {
  const verifier = 'V'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  await client.query(`
    INSERT INTO backend_identity.login_requests(
      login_id,state_hash,client_challenge,status,issued_at,expires_at,exchange_started_at,binding_id
    )
    SELECT $1 || label, encode(sha256(convert_to($1 || label, 'UTF8')), 'hex'), $2,
      status, statement_timestamp(), statement_timestamp() + interval '5 minutes',
      CASE WHEN status = 'exchanging' THEN statement_timestamp() END,
      CASE WHEN status = 'ready' THEN 'binding-backup-test' END
    FROM (VALUES ('pending','pending'), ('exchanging','exchanging'), ('ready','ready'),
      ('failed','failed'), ('expired','expired'), ('session-active','ready'),
      ('session-expired','ready'), ('session-revoked','ready')) AS fixtures(label,status)
  `, [loginFixturePrefix, challenge]);
  for (const [state, token] of [['active', 'A'], ['expired', 'E'], ['revoked', 'R']]) {
    await client.query('SELECT backend_identity.exchange($1, $2, $3)', [
      `${loginFixturePrefix}session-${state}`, verifier, token.repeat(43),
    ]);
  }
  await client.query(`
    UPDATE backend_identity.sessions SET issued_at = statement_timestamp() - interval '30 minutes',
      expires_at = statement_timestamp() - interval '15 minutes' WHERE login_id = $1
  `, [`${loginFixturePrefix}session-expired`]);
  await client.query('SELECT backend_identity.logout($1)', ['R'.repeat(43)]);
}

async function readRestoreLogins(client) {
  const { rows: requests } = await client.query(`
    SELECT login_id, status, binding_id, state_hash, client_challenge,
      extract(epoch FROM issued_at)::text AS issued_at, extract(epoch FROM expires_at)::text AS expires_at,
      extract(epoch FROM exchange_started_at)::text AS exchange_started_at,
      extract(epoch FROM consumed_at)::text AS consumed_at
    FROM backend_identity.login_requests WHERE login_id LIKE $1 ORDER BY login_id
  `, [`${loginFixturePrefix}%`]);
  const { rows: sessions } = await client.query(`
    SELECT login_id, binding_id, token_hash,
      extract(epoch FROM issued_at)::text AS issued_at, extract(epoch FROM expires_at)::text AS expires_at,
      extract(epoch FROM revoked_at)::text AS revoked_at
    FROM backend_identity.sessions WHERE login_id LIKE $1 ORDER BY login_id
  `, [`${loginFixturePrefix}%`]);
  return { requests, sessions };
}

async function inspectLoginRestore(harness, backupSet, environment, evidenceFile, args) {
  const result = runRestore([backupSet, ...args], environment, evidenceFile, [0]);
  const rawEvidence = readFileSync(evidenceFile, 'utf8');
  const evidence = JSON.parse(rawEvidence);
  const review = evidence.reviewDiagnostics;
  assert.ok(review);
  let client;
  try {
    assert.equal(evidence.status, 'PASS');
    assert.equal(path.dirname(review.scratchRoot), environment.TMPDIR);
    assert.equal(review.socketDirectory, path.join(review.scratchRoot, 'socket'));
    for (const secret of [loginFixturePrefix, 'binding-backup-test', sha256('A'.repeat(43))]) {
      assert.equal(`${rawEvidence}${result.stdout}${result.stderr}`.includes(secret), false);
    }
    client = await harness.connect({
      host: review.socketDirectory, port: review.port, user: review.databaseOwner, database: review.restoredDatabase,
    });
    return { evidence, ...await readRestoreLogins(client) };
  } finally {
    await client?.end();
    runCli(path.join(pg15Bin(), 'pg_ctl'), [
      '--pgdata', path.join(review.scratchRoot, 'pgdata'), '--mode', 'immediate', '--wait', 'stop',
    ], environment, [0]);
    rmSync(review.scratchRoot, { recursive: true });
  }
}

async function exerciseMacLoginIsolation(harness, client, backupSet, baseEnvironment, evidenceRoot, tmpdir) {
  assert.equal(Buffer.byteLength(tmpdir), 48);
  const environment = { ...baseEnvironment, TMPDIR: tmpdir, CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW: '1' };
  delete environment.LANG;
  delete environment.LC_ALL;
  const before = await readRestoreLogins(client);
  const backupBefore = backupSetDigests(backupSet);
  const faithful = await inspectLoginRestore(harness, backupSet, environment, path.join(evidenceRoot, 'mac-default.json'), []);
  assert.equal(Object.hasOwn(faithful.evidence, 'loginIsolation'), false);
  assert.deepEqual(faithful.requests, before.requests);
  assert.deepEqual(faithful.sessions, before.sessions);

  const isolationArgs = ['--isolate-mac-logins'];
  const mixed = runRestore([backupSet, ...isolationArgs, '--candidate-release', 'unused'],
    environment, path.join(evidenceRoot, 'mac-mixed.json'), [1]);
  assert.match(mixed.stderr, /FATAL INVALID_ARGUMENTS/u);
  assert.equal(readdirSync(evidenceRoot).includes('mac-mixed.json'), false);
  const isolated = await inspectLoginRestore(harness, backupSet, environment, path.join(evidenceRoot, 'mac-isolated.json'), isolationArgs);
  assert.deepEqual(isolated.evidence.loginIsolation, { status: 'PASS', expiredRequests: 3, revokedSessions: 2 });
  assert.deepEqual(isolated.requests, before.requests.map((request) => (
    ['pending', 'exchanging', 'ready'].includes(request.status) ? { ...request, status: 'expired', binding_id: null } : request
  )));
  assert.equal(isolated.sessions.length, before.sessions.length);
  for (const [index, session] of isolated.sessions.entries()) {
    const previous = before.sessions[index];
    assert.deepEqual(session, { ...previous, revoked_at: session.revoked_at });
    if (previous.revoked_at === null) {
      assert.notEqual(session.revoked_at, null);
      assert.ok(Number(session.revoked_at) >= Number(session.issued_at));
    } else {
      assert.equal(session.revoked_at, previous.revoked_at);
    }
  }
  assert.deepEqual(await readRestoreLogins(client), before);
  assert.deepEqual(backupSetDigests(backupSet), backupBefore);

  assert.deepEqual(readdirSync(tmpdir), []);
  const occupiedEvidence = path.join(evidenceRoot, 'occupied-mac-evidence.json');
  writeFileSync(occupiedEvidence, 'existing evidence\n');
  const collision = runRestore([backupSet, ...isolationArgs], environment, occupiedEvidence, [1]);
  assert.doesNotMatch(collision.stdout, /restore drill passed/u);
  assert.equal(readFileSync(occupiedEvidence, 'utf8'), 'existing evidence\n');
  assert.equal(readdirSync(evidenceRoot).some((name) => name.startsWith(`${path.basename(occupiedEvidence)}.`)), false);
  assert.deepEqual(readdirSync(tmpdir), []);
  assert.deepEqual(await readRestoreLogins(client), before);

  const tooLongTmpdir = path.join(tmpdir, '界'.repeat(12));
  mkdirSync(tooLongTmpdir, { mode: 0o700 });
  try {
    const longPathEvidence = path.join(evidenceRoot, 'mac-scratch-path-too-long.json');
    const longPath = runRestore([backupSet, ...isolationArgs],
      { ...environment, TMPDIR: tooLongTmpdir }, longPathEvidence, [1]);
    assert.match(longPath.stderr, /FATAL SCRATCH_INVALID/u);
    assertCleanRestoreFailure(JSON.parse(readFileSync(longPathEvidence, 'utf8')), 'SCRATCH_INVALID');
    assert.deepEqual(readdirSync(tooLongTmpdir), []);
  } finally {
    rmdirSync(tooLongTmpdir);
  }

  // A future-issued session makes the real revocation constraint reject the transaction.
  await client.query(`
    UPDATE backend_identity.sessions SET issued_at = statement_timestamp() + interval '1 hour',
      expires_at = statement_timestamp() + interval '65 minutes' WHERE login_id = $1
  `, [`${loginFixturePrefix}session-active`]);
  const failureSource = await readRestoreLogins(client);
  const failureBackupRoot = path.join(path.dirname(evidenceRoot), 'mac-failure-backup');
  runCli(backupScript, [], {
    ...environment, CUSTOMER_AGENT_BACKUP_ROOT: failureBackupRoot, CUSTOMER_AGENT_BACKUP_COPY_TO: '',
  }, [3]);
  const [failureBackup] = backupSets(failureBackupRoot);
  assert.ok(failureBackup);
  const failureEvidence = path.join(evidenceRoot, 'mac-isolation-failure.json');
  const failure = runRestore([failureBackup, ...isolationArgs], environment, failureEvidence, [1]);
  assert.doesNotMatch(failure.stdout, /restore drill passed/u);
  assert.match(failure.stderr, /FATAL RESTORE_LOGIN_ISOLATION_FAILED/u);
  const rawFailure = readFileSync(failureEvidence, 'utf8');
  const evidence = JSON.parse(rawFailure);
  assertCleanRestoreFailure(evidence, 'RESTORE_LOGIN_ISOLATION_FAILED');
  assert.equal(evidence.metadataAndObjectFidelity, 'PASS');
  assert.equal(evidence.sourceVerifierStatus, 'PASS');
  assert.equal(evidence.verifierDetail, null);
  assert.equal(Object.hasOwn(evidence, 'loginIsolation'), false);
  assert.equal(Object.hasOwn(evidence, 'reviewDiagnostics'), false);
  assert.equal(`${rawFailure}${failure.stderr}`.includes(loginFixturePrefix), false);
  assert.deepEqual(readdirSync(tmpdir), []);
  assert.deepEqual(await readRestoreLogins(client), failureSource);
}

async function exerciseBackupSetForMigrationCount(migrationCount, withCandidateRelease = false) {
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = realpathSync('/tmp');
  const root = mkdtempSync(path.join(os.tmpdir(), 'customer-agent-backup-integration-'));
  const stackRoot = path.join(root, 'stack');
  const objectStore = path.join(root, 'object-store');
  const backupRoot = path.join(root, 'backups');
  const copyRoot = path.join(root, 'same-host-copy');
  const evidenceRoot = path.join(root, 'evidence');
  const tamperRoot = path.join(root, 'tampered');
  mkdirSync(stackRoot);
  mkdirSync(objectStore);
  mkdirSync(backupRoot);
  mkdirSync(copyRoot);
  mkdirSync(evidenceRoot);
  mkdirSync(tamperRoot);
  writeFileSync(path.join(evidenceRoot, 'production-identity.json'), `${JSON.stringify({
    dataClassification: 'synthetic-test',
    productionRootVersion: productionApplicationVersion,
    productionDesktopVersion,
    desktopVersionDrift: true,
    productionApplicationGitSha: productionApplicationSha,
  }, null, 2)}\n`, { mode: 0o600 });
  const harness = new Pg15Harness();
  const socket = harness.socket;
  let admin;
  let databaseClient;
  try {
    harness.start();
    admin = await harness.connect({
      host: harness.socket,
      port: harness.port,
      user: harness.owner,
      database: 'postgres',
    });
    await admin.query(`CREATE DATABASE ${databaseName}`);
    databaseClient = await harness.connect({
      host: harness.socket,
      port: harness.port,
      user: harness.owner,
      database: databaseName,
    });
    const fixture = await seedSyntheticDatabase(databaseClient, migrationCount);
    const verifyMacLoginIsolation = process.platform === 'darwin' && migrationCount === generatedMigrationCatalogue.migrations.length;
    if (verifyMacLoginIsolation) await seedRestoreLogins(databaseClient);
    await databaseClient.query(`GRANT CONNECT ON DATABASE ${databaseName} TO app_owner_read`);
    const sourceVerification = await verifyReadinessSuccessor(databaseClient, {
      ...generatedMigrationCatalogue,
      migrations: generatedMigrationCatalogue.migrations.slice(0, migrationCount),
    });
    assert.equal(sourceVerification.status, 'PASS');
    const objectDirectory = path.join(objectStore, 'objects');
    const receiptDirectory = path.join(objectStore, 'batches');
    mkdirSync(objectDirectory);
    mkdirSync(receiptDirectory);
    writeFileSync(path.join(objectDirectory, fixture.objectId), fixture.objectBytes, { mode: 0o600 });
    writeFileSync(path.join(objectDirectory, fixture.extraObjectId), fixture.extraBytes, { mode: 0o600 });
    const receipt = {
      importBatchId: fixture.batchId,
      objectId: fixture.objectId,
      sourceType: 'excel',
      sha256: fixture.objectSha,
      sizeBytes: fixture.objectBytes.length,
      sourceBindingHash: fixture.sourceBindingHash,
      sourceBindings: [{ domain: 'product', source_version_id: 'srcv_backup_pg15' }],
    };
    writeFileSync(
      path.join(receiptDirectory, `${fixture.batchId}.json`),
      `${JSON.stringify(receipt)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(path.join(stackRoot, 'profile.json'), `${JSON.stringify({
      version: 1,
      stackRoot,
      databaseName,
      pgPort: harness.port,
      pgSocketDirectory: socket,
      objectStoreDirectory: objectStore,
    }, null, 2)}\n`, { mode: 0o600 });

    const ledger = await databaseClient.query(`
      SELECT count(*)::int AS count, max(migration_id) AS last
      FROM customer_agent_meta.schema_migrations
    `);
    const baseEnvironment = {
      ...process.env,
      FEISHU_ALERT_WEBHOOK: '',
      CUSTOMER_AGENT_MONITOR_ENV: path.join(root, 'no-monitor-env'),
      PGPASSWORD: credentialMarker,
      CUSTOMER_AGENT_STACK_ROOT: stackRoot,
      CUSTOMER_AGENT_BACKUP_ROOT: backupRoot,
      CUSTOMER_AGENT_BACKUP_KEEP: '1',
      CUSTOMER_AGENT_BACKUP_USER: harness.owner,
      CUSTOMER_AGENT_PG15_BIN: pg15Bin(),
      CUSTOMER_AGENT_BACKUP_DIAGNOSTICS: '1',
      CUSTOMER_AGENT_BACKUP_GIT_SHA: productionApplicationSha,
      CUSTOMER_AGENT_BACKUP_PRODUCT_VERSION: productionApplicationVersion,
    };

    if (migrationCount === 75) await verifyBuildIdentityInBackup(root, baseEnvironment);

    const first = runCli(backupScript, [], baseEnvironment, [3]);
    assert.match(first.stdout, /retention skipped because no verified copy exists/u);
    const firstSets = backupSets(backupRoot);
    assert.equal(firstSets.length, 1);
    const firstId = path.basename(firstSets[0]);

    const second = runCli(backupScript, [], baseEnvironment, [3]);
    const afterSecond = backupSets(backupRoot);
    assert.equal(afterSecond.length, 2);
    assert.equal(afterSecond.some((entry) => path.basename(entry) === firstId), true);
    assert.equal(second.stdout.includes(credentialMarker), false);

    const copyEnvironment = {
      ...baseEnvironment,
      CUSTOMER_AGENT_BACKUP_COPY_TO: copyRoot,
      CUSTOMER_AGENT_BACKUP_COPY_SCOPE: 'same-host',
    };
    runCli(backupScript, [], copyEnvironment, [3]);
    const currentSets = backupSets(backupRoot);
    assert.equal(currentSets.length, 1);
    let current = currentSets[0];
    let currentId = path.basename(current);
    assert.notEqual(currentId, firstId);
    let copySets = backupSets(copyRoot);
    assert.deepEqual(copySets.map((entry) => path.basename(entry)), [currentId]);
    if (migrationCount === generatedMigrationCatalogue.migrations.length) {
      const earlyLocal = path.join(root, 'early-mismatch-local');
      const earlyCopy = path.join(root, 'early-mismatch-copy');
      const earlyLocalSet = stageBackupSet(current, earlyLocal);
      const earlyCopySet = stageBackupSet(copySets[0], earlyCopy);
      const earlyLocalBefore = backupSetDigests(current);
      const earlyCopyBefore = backupSetDigests(copySets[0]);
      const injection = createEarlyCopyMutation(root, earlyCopy);
      const earlyMismatch = runCli(backupScript, [], {
        ...copyEnvironment,
        CUSTOMER_AGENT_BACKUP_ROOT: earlyLocal,
        CUSTOMER_AGENT_BACKUP_COPY_TO: earlyCopy,
        NODE_OPTIONS: `--import=${injection.preload}`,
      }, [1]);
      assert.match(earlyMismatch.stderr, /BACKUP_COPY_MISMATCH/);
      assert.equal(readFileSync(injection.marker, 'utf8'), 'mutated');
      assert.deepEqual(backupSets(earlyLocal).map((entry) => path.basename(entry)), [currentId]);
      assert.deepEqual(backupSets(earlyCopy).map((entry) => path.basename(entry)), [currentId]);
      assert.deepEqual(backupSetDigests(earlyLocalSet), earlyLocalBefore);
      assert.deepEqual(backupSetDigests(earlyCopySet), earlyCopyBefore);
      assert.equal(readdirSync(path.join(earlyLocal, 'backup-sets')).some((name) => name.endsWith('.partial')), false);
      assert.equal(readdirSync(path.join(earlyCopy, 'backup-sets')).some((name) => name.endsWith('.partial')), false);
      const mismatchLocal = path.join(root, 'mismatch-local');
      const mismatchCopy = path.join(root, 'mismatch-copy');
      const mismatchLocalSet = stageBackupSet(current, mismatchLocal);
      const mismatchCopySet = stageBackupSet(copySets[0], mismatchCopy);
      const oldLocal = backupSetDigests(current);
      const oldCopy = backupSetDigests(copySets[0]);
      const mismatch = runCli(backupScript, [], {
        ...copyEnvironment,
        CUSTOMER_AGENT_BACKUP_ROOT: mismatchLocal,
        CUSTOMER_AGENT_BACKUP_COPY_TO: mismatchCopy,
        CUSTOMER_AGENT_PG15_BIN: createCopyMutationTools(root, mismatchCopy),
      }, [1]);
      assert.match(mismatch.stderr, /BACKUP_COPY_MISMATCH/);
      const localAfterMismatch = backupSets(mismatchLocal);
      const copyAfterMismatch = backupSets(mismatchCopy);
      assert.equal(localAfterMismatch.length, 2);
      assert.equal(copyAfterMismatch.length, 2);
      assert.deepEqual(backupSetDigests(mismatchLocalSet), oldLocal);
      assert.deepEqual(backupSetDigests(mismatchCopySet), oldCopy);
      const changedLocal = localAfterMismatch.find((entry) => path.basename(entry) !== currentId);
      assert.ok(changedLocal);
      const changedCopy = copyAfterMismatch.find((entry) => path.basename(entry) === path.basename(changedLocal));
      assert.ok(changedCopy);
      const validLocal = await verifyBackupSet(changedLocal, { pgBin: pg15Bin() });
      const validCopy = await verifyBackupSet(changedCopy, { pgBin: pg15Bin() });
      assert.notEqual(validLocal.manifestSha256, validCopy.manifestSha256);
      const previousId = currentId;
      const localBefore = backupSetDigests(current);
      const copyBefore = backupSetDigests(copySets[0]);
      const preserved = runCli(backupScript, ['--preserve-existing'], copyEnvironment, [3]);
      assert.match(preserved.stdout, /retention preserved existing backup sets/u);
      const localAfter = backupSets(backupRoot);
      const copiesAfter = backupSets(copyRoot);
      assert.equal(localAfter.length, 2);
      assert.equal(copiesAfter.length, 2);
      assert.deepEqual(backupSetDigests(path.join(backupRoot, 'backup-sets', previousId)), localBefore);
      assert.deepEqual(backupSetDigests(path.join(copyRoot, 'backup-sets', previousId)), copyBefore);
      current = localAfter.find((entry) => path.basename(entry) !== previousId);
      assert.ok(current);
      currentId = path.basename(current);
      const newCopy = copiesAfter.find((entry) => path.basename(entry) === currentId);
      assert.ok(newCopy);
      const localVerified = await verifyBackupSet(current, { pgBin: pg15Bin() });
      const copyVerified = await verifyBackupSet(newCopy, { pgBin: pg15Bin() });
      assert.equal(localVerified.manifestSha256, copyVerified.manifestSha256);
      copySets = [newCopy];
    }
    let candidateRelease;
    let candidateSha;
    if (withCandidateRelease) {
      const candidateStaging = path.join(root, 'candidate-staging');
      mkdirSync(path.join(candidateStaging, 'apps/desktop'), { recursive: true });
      mkdirSync(path.join(candidateStaging, 'packages/database'), { recursive: true });
      cpSync(path.join(repositoryRoot, 'packages/database/dist'),
        path.join(candidateStaging, 'packages/database/dist'), { recursive: true });
      cpSync(path.join(repositoryRoot, 'packages/database/src'),
        path.join(candidateStaging, 'packages/database/src'), { recursive: true });
      cpSync(path.join(repositoryRoot, 'packages/database/migrations'),
        path.join(candidateStaging, 'packages/database/migrations'), { recursive: true });
      for (const file of ['package.json', 'tsconfig.json', 'tsconfig.build.json']) {
        cpSync(path.join(repositoryRoot, 'packages/database', file),
          path.join(candidateStaging, 'packages/database', file));
      }
      writeFileSync(
        path.join(candidateStaging, '.gitignore'),
        '/node_modules\n/packages/database/node_modules\n/packages/database/dist/\n',
      );
      symlinkSync(path.join(repositoryRoot, 'node_modules'), path.join(candidateStaging, 'node_modules'), 'dir');
      symlinkSync(path.join(repositoryRoot, 'packages/database/node_modules'),
        path.join(candidateStaging, 'packages/database/node_modules'), 'dir');
      writeFileSync(path.join(candidateStaging, 'VERSION'), `${readFileSync(path.join(repositoryRoot, 'VERSION'), 'utf8').trim()}\n`);
      writeFileSync(path.join(candidateStaging, 'apps/desktop/package.json'), JSON.stringify({
        version: readFileSync(path.join(repositoryRoot, 'VERSION'), 'utf8').trim(),
      }));
      const gitEnvironment = {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
      };
      execFileSync('git', ['init', '-q'], { cwd: candidateStaging, env: gitEnvironment });
      execFileSync('git', ['add', '.'], { cwd: candidateStaging, env: gitEnvironment });
      execFileSync('git', [
        '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'candidate',
      ], { cwd: candidateStaging, env: gitEnvironment });
      candidateSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: candidateStaging,
        encoding: 'utf8',
        env: gitEnvironment,
      }).trim();
      candidateRelease = path.join(root, candidateSha);
      renameSync(candidateStaging, candidateRelease);
    }

    const verified = await verifyBackupSet(current, { pgBin: pg15Bin() });
    assert.equal(verified.manifest.databaseName, databaseName);
    assert.equal(verified.manifest.database.migrations.length, ledger.rows[0].count);
    assert.equal(verified.manifest.database.migrations.at(-1).migrationId, ledger.rows[0].last);
    assert.equal(verified.manifest.application.gitSha, productionApplicationSha);
    assert.equal(verified.manifest.application.productVersion, productionApplicationVersion);
    assert.equal(verified.manifest.application.productVersionSource, 'environment');
    assert.equal(
      verified.manifest.tooling.sha256,
      sha256(readFileSync(path.join(testDirectory, 'backup-set.mjs'))),
    );
    assert.notEqual(verified.manifest.tooling.sha256, productionApplicationSha);
    assert.equal(verified.manifest.replication.mode, 'same-host-copy');
    assert.equal(verified.manifest.replication.durability, 'not-assessed');
    assert.match(verified.manifest.database.aclFingerprint, /^[0-9a-f]{64}$/u);
    assert.equal(
      verified.manifest.database.roles.some((role) => role.name === 'backup_acl_reader' && role.login),
      true,
    );
    assert.equal(verified.manifest.objects.files.length, 2);
    assert.deepEqual(verified.manifest.objects.receipts.map((item) => item.importBatchId), [fixture.batchId]);
    assert.deepEqual(verified.manifest.objects.unreferencedObjectIds, [fixture.extraObjectId]);
    const rolesSql = readFileSync(path.join(current, ROLES_FILE), 'utf8');
    assert.match(rolesSql, /backup_acl_reader/u);
    assert.equal(rolesSql.includes(credentialMarker), false);
    assert.doesNotMatch(rolesSql, /\bPASSWORD\b/iu);

    const missingObjectId = `${databaseName}-20260101T000010Z-001`;
    const missingObject = cloneSet(current, tamperRoot, missingObjectId);
    rmSync(path.join(missingObject, OBJECTS_ARCHIVE_FILE));
    runRestore([missingObject], baseEnvironment, path.join(evidenceRoot, 'missing-object.json'), [1]);

    const corruptDumpId = `${databaseName}-20260101T000011Z-001`;
    const corruptDump = cloneSet(current, tamperRoot, corruptDumpId);
    writeFileSync(path.join(corruptDump, DATABASE_DUMP_FILE), 'not a PostgreSQL custom dump');
    runRestore([corruptDump], baseEnvironment, path.join(evidenceRoot, 'corrupt-dump.json'), [1]);

    const missingPhysicalObjectId = `${databaseName}-20260101T000012Z-001`;
    const missingPhysicalObject = cloneSet(current, tamperRoot, missingPhysicalObjectId);
    const objectStoreFromArchive = path.join(root, 'mutated-object-store');
    await extractObjectArchive(
      path.join(missingPhysicalObject, OBJECTS_ARCHIVE_FILE),
      objectStoreFromArchive,
      verified.manifest.objects,
    );
    rmSync(path.join(objectStoreFromArchive, 'objects', fixture.objectId));
    rmSync(path.join(objectStoreFromArchive, 'batches', `${fixture.batchId}.json`));
    writeTar(objectStoreFromArchive, path.join(missingPhysicalObject, OBJECTS_ARCHIVE_FILE));
    rewriteManifest(missingPhysicalObject, (manifest) => {
      manifest.objects.files = manifest.objects.files.filter((file) => file.objectId !== fixture.objectId);
      manifest.objects.receipts = manifest.objects.receipts
        .filter((receipt) => receipt.importBatchId !== fixture.batchId);
      manifest.database.objects = manifest.database.objects
        .filter((object) => object.objectId !== fixture.objectId);
      manifest.database.importBatches = manifest.database.importBatches
        .filter((batch) => batch.importBatchId !== fixture.batchId);
      manifest.artifacts.objectsArchive = artifactSummary(missingPhysicalObject, OBJECTS_ARCHIVE_FILE);
    });
    const failureEvidence = path.join(evidenceRoot, 'missing-physical-object.json');
    const missingObjectTmpdir = mkdtempSync(path.join(os.tmpdir(), 'ca-'));
    try {
      runRestore([missingPhysicalObject], {
        ...baseEnvironment,
        TMPDIR: missingObjectTmpdir,
        CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW: '0',
      }, failureEvidence, [1]);
      assert.deepEqual(readdirSync(missingObjectTmpdir), []);
    } finally {
      if (readdirSync(missingObjectTmpdir).length === 0) rmdirSync(missingObjectTmpdir);
    }
    assertCleanRestoreFailure(JSON.parse(readFileSync(failureEvidence, 'utf8')), 'RESTORE_OBJECT_METADATA_MISMATCH');

    const validEvidence = path.join(evidenceRoot, 'valid.json');
    const restoreResult = runRestore([
      copySets[0],
      ...(candidateRelease ? ['--candidate-release', candidateRelease] : []),
    ], {
      ...copyEnvironment,
      ...(keepDiagnosticClusters ? { CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW: '1' } : {}),
    }, validEvidence, [0, 1]);
    const evidence = JSON.parse(readFileSync(validEvidence, 'utf8'));
    assert.ok(verified.manifest.database.importBatches.some((batch) => batch.importBatchId === 'legacy-batch'));
    const expectedVerifierMode = migrationCount === generatedMigrationCatalogue.migrations.length ? 'complete' : `readiness-prefix:${migrationCount}`;
    if (restoreResult.status === 1) {
      assert.equal(evidence.status, 'FAIL');
      assert.notEqual(evidence.errorCode, 'RESTORE_FAILED', restoreResult.stderr);
      assert.equal(evidence.metadataAndObjectFidelity, 'PASS', JSON.stringify(evidence));
      assert.equal(evidence.errorCode, 'MIGRATION_VERIFY_FAILED');
      assert.equal(evidence.verifierMode, expectedVerifierMode);
      assert.equal(evidence.backupSnapshotAt, verified.manifest.snapshotAt);
      assert.equal(typeof evidence.rpoSeconds, 'number');
      assert.equal(evidence.applicationGitSha, productionApplicationSha);
      assert.equal(evidence.productVersion, productionApplicationVersion);
      assert.equal(evidence.aclFingerprint, verified.manifest.database.aclFingerprint);
      assert.equal(evidence.toolingSha256, verified.manifest.tooling.sha256);
      assert.equal(evidence.scratchCleaned, !keepDiagnosticClusters);
      if (keepDiagnosticClusters) {
        assert.equal(evidence.reviewDiagnostics.port > 0, true);
      }
      throw new Error(
        'BLOCKED: faithful full pg_restore passed owner/data/object fidelity, '
        + `but the ${migrationCount}-migration verifier rejected pg_dump normalization`,
      );
    }
    assert.match(restoreResult.stdout, /restore drill passed/u);
    assert.equal(evidence.status, 'PASS');
    assert.equal(evidence.backupId, currentId);
    assert.equal(evidence.verifierStatus, 'PASS');
    assert.equal(evidence.verifierMode, candidateRelease ? 'candidate-complete' : expectedVerifierMode);
    assert.equal(evidence.sourceVerifierMode, expectedVerifierMode);
    assert.equal(evidence.metadataAndObjectFidelity, 'PASS');
    assert.equal(evidence.applicationGitSha, productionApplicationSha);
    assert.equal(evidence.productVersion, productionApplicationVersion);
    assert.equal(evidence.aclFingerprint, verified.manifest.database.aclFingerprint);
    assert.equal(evidence.toolingSha256, verified.manifest.tooling.sha256);
    assert.equal(evidence.objectCount, 1);
    assert.equal(evidence.receiptCount, 1);
    assert.equal(evidence.unreferencedObjectCount, 1);
    assert.equal(evidence.scratchCleaned, !keepDiagnosticClusters);
    if (candidateRelease) {
      assert.equal(evidence.restoredMigrationCount, migrationCount);
      assert.equal(evidence.migrationCount, generatedMigrationCatalogue.migrations.length);
      assert.deepEqual(
        evidence.appliedMigrationIds,
        generatedMigrationCatalogue.migrations.slice(migrationCount).map((migration) => migration.id),
      );
      assert.equal(evidence.candidateVersion, readFileSync(path.join(repositoryRoot, 'VERSION'), 'utf8').trim());
      assert.equal(evidence.candidateGitSha, candidateSha);
    }
    assert.equal(typeof evidence.rpoSeconds, 'number');
    assert.equal(typeof evidence.rtoMs, 'number');
    if (migrationCount === generatedMigrationCatalogue.migrations.length) {
      const bin = path.join(root, 'lost-stop-ack');
      writePgProxies(bin, { failStop: true });
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'ca-'));
      const failed = path.join(evidenceRoot, 'stop-unconfirmed.json');
      runRestore([copySets[0]], {
        ...baseEnvironment, TMPDIR: tmp, CUSTOMER_AGENT_PG15_BIN: bin,
        CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW: '0',
      }, failed, [1]);
      const report = JSON.parse(readFileSync(failed, 'utf8'));
      assert.equal(report.status, 'FAIL');
      assert.equal(report.errorCode, 'RESTORE_SCRATCH_CLEANUP_FAILED');
      assert.equal(report.scratchCleaned, false);
      const retained = readdirSync(tmp);
      assert.equal(retained.length, 1);
      const files = readdirSync(path.join(tmp, retained[0], 'pgdata'));
      assert.ok(files.includes('PG_VERSION') && !files.includes('postmaster.pid'));
      rmSync(tmp, { recursive: true });
    }
    if (verifyMacLoginIsolation) {
      // mkdtemp appends six ASCII characters to simulate the 48-byte macOS TMPDIR.
      const macTmpdir = mkdtempSync('/tmp/customer-agent-mac-test-'.padEnd(42, '-'));
      try {
        await exerciseMacLoginIsolation(harness, databaseClient, copySets[0], baseEnvironment, evidenceRoot, macTmpdir);
      } finally {
        rmdirSync(macTmpdir);
      }
    }
  } finally {
    await databaseClient?.end().catch(() => undefined);
    await admin?.end().catch(() => undefined);
    if (!keepDiagnosticClusters) {
      harness.stop();
    } else {
      writeFileSync(path.join(evidenceRoot, 'source-diagnostics.json'), `${JSON.stringify({
        clusterRoot: harness.root,
        dataDirectory: harness.data,
        socketDirectory: harness.socket,
        port: harness.port,
        owner: harness.owner,
        databaseName,
      }, null, 2)}\n`, { mode: 0o600 });
    }
    const evidenceOutput = process.env.CUSTOMER_AGENT_BACKUP_TEST_EVIDENCE_DIR;
    if (evidenceOutput && readdirSync(evidenceRoot).length > 0) {
      const outputRoot = path.resolve(evidenceOutput);
      mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
      const outputRun = mkdtempSync(path.join(outputRoot, 'run-'));
      for (const name of readdirSync(evidenceRoot)) {
        cpSync(path.join(evidenceRoot, name), path.join(outputRun, name));
      }
      process.stdout.write(`SYNTHETIC_EVIDENCE_DIR=${outputRun}\n`);
    }
    if (!keepDiagnosticClusters) {
      rmSync(root, { recursive: true, force: true });
    }
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }
}

test('backup exclusion releases after success, failure, and a killed owner', {
  skip: !enabled,
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'customer-agent-backup-lock-'));
  const harness = new Pg15Harness();
  let child;
  let release;
  try {
    harness.start();
    const db = harness.createDatabase('backup_lock');
    const stack = { databaseName: db.name, pgPort: harness.port, pgSocketDirectory: harness.socket, pgUser: harness.owner,
      objectStoreDirectory: path.join(root, 'objects') };
    const backupRoot = path.join(root, 'backups');
    release = await acquireBackupLock(backupRoot, stack);
    await assert.rejects(acquireBackupLock(backupRoot, stack), { code: 'BACKUP_LOCKED' });
    await release();
    release = null;
    await assert.rejects(createBackupSet({ stack, backupRoot, pgBin: path.join(root, 'missing-pg-bin') }));
    assert.deepEqual(readdirSync(path.join(backupRoot, 'backup-sets')), []);
    const moduleUrl = new URL('./backup-set.mjs', import.meta.url).href;
    const code = `import {acquireBackupLock} from ${JSON.stringify(moduleUrl)};
      await acquireBackupLock(${JSON.stringify(backupRoot)},${JSON.stringify(stack)});
      process.send('locked');`;
    child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    await once(child, 'message');
    await assert.rejects(acquireBackupLock(backupRoot, stack), { code: 'BACKUP_LOCKED' });
    const ended = once(child, 'close');
    child.kill('SIGKILL');
    await ended;
    // The OS has closed the socket; PostgreSQL may still be observing that close.
    const deadline = Date.now() + 5_000;
    for (;;) {
      try { release = await acquireBackupLock(backupRoot, stack); break; }
      catch (error) {
        if (error.code !== 'BACKUP_LOCKED' || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  } finally {
    child?.kill('SIGKILL');
    if (release) await release();
    harness.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('backup keeps concurrent object and receipt publication for the next backup', {
  skip: enabled ? false : 'set CUSTOMER_AGENT_BACKUP_PG15_INTEGRATION=1',
  timeout: 60_000,
}, async () => {
  const root = mkdtempSync(path.join(realpathSync('/tmp'), 'customer-agent-backup-upload-'));
  const harness = new Pg15Harness({ socketDirectory: path.join(root, 'socket') });
  let client;
  try {
    harness.start();
    const database = harness.createDatabase(databaseName);
    client = await harness.connect(database.config);
    await applyMigrationPrefix(client, 75);

    const stackRoot = path.join(root, 'stack');
    const backupRoot = path.join(root, 'backups');
    const objectStore = path.join(root, 'object-store');
    const wrapperBin = path.join(root, 'bin');
    for (const directory of [
      stackRoot, backupRoot, wrapperBin,
      path.join(objectStore, 'objects'), path.join(objectStore, 'batches'), path.join(objectStore, 'tmp'),
    ]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    writeFileSync(path.join(stackRoot, 'profile.json'), JSON.stringify({
      version: 1,
      stackRoot,
      databaseName: database.name,
      pgPort: harness.port,
      pgSocketDirectory: harness.socket,
      objectStoreDirectory: objectStore,
    }), { mode: 0o600 });

    const objectId = `obj_${'3'.repeat(64)}`;
    const importBatchId = 'imp_backup_upload_0001';
    const objectPath = `objects/${objectId}`;
    const receiptPath = `batches/${importBatchId}.json`;
    const payload = 'synthetic upload published during tar startup\n';
    const receipt = JSON.stringify({
      importBatchId,
      objectId,
      sourceType: 'csv',
      sha256: sha256(payload),
      sizeBytes: Buffer.byteLength(payload),
      sourceBindingHash: sha256('synthetic-source-binding'),
      sourceBindings: [{ domain: 'product', source_version_id: 'srcv_backup_upload' }],
    });
    writeFileSync(path.join(wrapperBin, 'tar'), `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { renameSync, writeFileSync } = require('node:fs');
const pending = ${JSON.stringify(path.join(objectStore, 'tmp', 'upload.part'))};
writeFileSync(pending, ${JSON.stringify(payload)}, { mode: 0o600 });
renameSync(pending, ${JSON.stringify(path.join(objectStore, objectPath))});
writeFileSync(pending, ${JSON.stringify(receipt)}, { mode: 0o600 });
renameSync(pending, ${JSON.stringify(path.join(objectStore, receiptPath))});
execFileSync('tar', process.argv.slice(2), {
  stdio: 'inherit', env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH)} },
});
`, { mode: 0o755 });

    const environment = {
      ...harness.environment,
      CUSTOMER_AGENT_STACK_ROOT: stackRoot,
      CUSTOMER_AGENT_BACKUP_ROOT: backupRoot,
      CUSTOMER_AGENT_BACKUP_COPY_TO: '',
      CUSTOMER_AGENT_BACKUP_KEEP: '1',
      CUSTOMER_AGENT_BACKUP_USER: harness.owner,
      CUSTOMER_AGENT_PG15_BIN: pg15Bin(),
    };
    const cli = path.join(testDirectory, 'backup-set.mjs');
    runCli(process.execPath, [cli, 'backup'], {
      ...environment,
      PATH: [wrapperBin, environment.PATH].join(path.delimiter),
    }, [3]);
    const [first] = backupSets(backupRoot);
    const beforeUpload = await verifyBackupSet(first);
    assert.deepEqual(beforeUpload.manifest.objects.files, []);
    assert.deepEqual(beforeUpload.manifest.objects.receipts, []);
    const firstArchive = inspectObjectArchive(path.join(first, OBJECTS_ARCHIVE_FILE));
    assert.deepEqual(firstArchive.map((entry) => entry.name).sort(), ['batches', 'objects']);
    assert.equal(readFileSync(path.join(objectStore, objectPath), 'utf8'), payload);
    assert.equal(readFileSync(path.join(objectStore, receiptPath), 'utf8'), receipt);

    const orphanId = `obj_${'4'.repeat(64)}`;
    writeFileSync(path.join(objectStore, 'objects', orphanId), 'synthetic unreferenced object\n', { mode: 0o600 });
    runCli(process.execPath, [cli, 'backup'], environment, [3]);
    const sets = backupSets(backupRoot);
    assert.equal(sets.length, 2);
    const second = sets.find((directory) => directory !== first);
    const afterUpload = await verifyBackupSet(second);
    assert.deepEqual(afterUpload.manifest.objects.files.map((file) => file.path), [objectPath, `objects/${orphanId}`]);
    assert.deepEqual(afterUpload.manifest.objects.receipts.map((file) => file.receiptPath), [receiptPath]);
    assert.deepEqual(afterUpload.manifest.objects.unreferencedObjectIds, [orphanId]);
  } finally {
    try {
      await client?.end();
    } finally {
      harness.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

for (const migrationCount of [75, 76, 77, generatedMigrationCatalogue.migrations.length]) {
  test(
    `backup and restore consume a real PG15 snapshot at migration ${migrationCount} with objects, owners, roles, ACL, and verifier`,
    {
      skip: enabled ? false : 'set CUSTOMER_AGENT_BACKUP_PG15_INTEGRATION=1',
      timeout: 20 * 60_000,
    },
    async () => exerciseBackupSetForMigrationCount(migrationCount),
  );
}

test('candidate rehearsal applies forward migrations to a restored 79-prefix backup', {
  skip: enabled ? false : 'set CUSTOMER_AGENT_BACKUP_PG15_INTEGRATION=1',
  timeout: 20 * 60_000,
}, async () => exerciseBackupSetForMigrationCount(79, true));

test('deployment content admission detects source suspension and holds the publication lock', {
  skip: enabled ? false : 'set CUSTOMER_AGENT_BACKUP_PG15_INTEGRATION=1',
  timeout: 60_000,
}, async () => {
  const harness = new Pg15Harness();
  const clients = [];
  let publication;
  let admission;
  harness.start();
  try {
    const database = harness.createDatabase('deployment_content');
    const owner = await harness.connect(database.config);
    clients.push(owner);
    await applyMigrationPrefix(owner, generatedMigrationCatalogue.migrations.length);
    await seedIntakeSyntheticHost(owner);
    const before = await readRuntimeContentFingerprint(owner);
    await owner.query("SET TIME ZONE 'UTC'");
    assert.equal(await readRuntimeContentFingerprint(owner), before);
    await owner.query("SET TIME ZONE 'Asia/Shanghai'");
    await owner.query(`SELECT public.suspend_authoritative_source(
      'srcv_pub_product','SOURCE_REVOKED','EVD-DEPLOYMENT-CONTENT','synthetic_owner','owner')`);
    const after = await readRuntimeContentFingerprint(owner);
    assert.notEqual(after, before);
    await assert.rejects(lockDeploymentContent(owner, before), { code: 'RELEASE_PREFLIGHT_STALE' });
    await owner.end();
    clients.pop();

    const deployment = await harness.connect(database.config);
    clients.push(deployment);
    await lockDeploymentContent(deployment, after);
    const writer = await harness.connect(database.config);
    clients.push(writer);
    const observer = await harness.connect(database.config);
    clients.push(observer);
    const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await writer.query('BEGIN');
    publication = writer.query('SELECT backend_review.lock_content()');
    const deadline = Date.now() + 5000;
    let waiting = false;
    while (!waiting && Date.now() < deadline) {
      waiting = (await observer.query(
        'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted) AS waiting', [pid],
      )).rows[0].waiting;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(waiting, true);
    await deployment.end();
    clients.splice(clients.indexOf(deployment), 1);
    await publication;
    publication = null;
    await writer.query('ROLLBACK');

    const nextDeployment = await harness.connect(database.config);
    clients.push(nextDeployment);
    const deploymentPid = (await nextDeployment.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await writer.query('BEGIN');
    await writer.query('SELECT pg_advisory_xact_lock(724019, 1)');
    admission = lockDeploymentContent(nextDeployment, after).then(
      () => ({ ok: true }), error => ({ ok: false, code: error.code }),
    );
    const admissionDeadline = Date.now() + 5000;
    let admissionWaiting = false;
    while (!admissionWaiting && Date.now() < admissionDeadline) {
      admissionWaiting = (await observer.query(
        'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted) AS waiting', [deploymentPid],
      )).rows[0].waiting;
      if (!admissionWaiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(admissionWaiting, true);
    // The real importer must acquire its second lock while deployment waits on its first.
    await writer.query("SELECT public.assert_no_in_flight_content_import('synthetic_owner')");
    await writer.query('ROLLBACK');
    assert.deepEqual(await admission, { ok: true });
    admission = null;
  } finally {
    await Promise.allSettled(clients.map(client => client.end()));
    await publication?.catch(() => undefined);
    await admission;
    harness.stop();
  }
});
