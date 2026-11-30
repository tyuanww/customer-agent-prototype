import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  readVerifiedFaqAiUpgrade, verifyContractSetDirectory, verifyIngestedContractSet, verifyIngestedFaqAiContractSet,
} from '../../../scripts/customer-agent-contract-set.mjs';

const temporaryRoots = [];
const createTemporaryRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'faq-ai-contract-test-'));
  temporaryRoots.push(root);
  return root;
};
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

test('the frozen source supplies an independent, non-activated ordered upgrade', () => {
  const lock = verifyIngestedFaqAiContractSet();
  const { manifest } = verifyContractSetDirectory(lock.path);
  expect(lock).toMatchObject({ status: 'VERIFIED', profile: 'faqAi', runtime_activated: false,
    generateMigrations: false, generateContracts: false });
  expect(verifyIngestedContractSet().contract_set_id).not.toBe(lock.contract_set_id);
  expect(manifest.database).toMatchObject({ mode: 'ordered-upgrade', atomic: true,
    install_order: ['storage.delta.sql', 'publication.install.sql'] });
  expect(readVerifiedFaqAiUpgrade()).toEqual([
    readFileSync(join(lock.path, 'storage.delta.sql'), 'utf8'),
    readFileSync(join(lock.path, 'publication.install.sql'), 'utf8'),
  ]);
});

test('each frozen artifact is checked and a self-consistent rewrite cannot change the approval', () => {
  const { path: source } = verifyIngestedFaqAiContractSet();
  const destination = join(createTemporaryRoot(), 'snapshot');
  cpSync(source, destination, { recursive: true });
  const { manifest } = verifyContractSetDirectory(destination);
  for (const member of Object.keys(manifest.members)) {
    const location = join(destination, member);
    const original = readFileSync(location);
    const altered = Buffer.from(original);
    altered[0] ^= 1;
    chmodSync(location, 0o600);
    writeFileSync(location, altered);
    expect(() => verifyContractSetDirectory(destination)).toThrow(`${member} SHA-256 mismatch`);
    writeFileSync(location, original);
  }

  const changed = Buffer.from(readFileSync(join(destination, 'storage.delta.sql')));
  changed[0] ^= 1;
  const manifestFile = join(destination, 'contract-set.json');
  chmodSync(manifestFile, 0o600);
  writeFileSync(join(destination, 'storage.delta.sql'), changed);
  manifest.members['storage.delta.sql'].sha256 = createHash('sha256').update(changed).digest('hex');
  writeFileSync(manifestFile, JSON.stringify(manifest));
  expect(() => verifyContractSetDirectory(destination)).toThrow('approved export SHA-256');
});

test('the immutable snapshot and its lock are not sufficient without the approved predecessor', () => {
  const projectRoot = createTemporaryRoot();
  const upstream = join(projectRoot, 'contracts/upstream/customer-agent');
  const { path: source, lock_path: lockPath } = verifyIngestedFaqAiContractSet();
  mkdirSync(upstream, { recursive: true });
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'customer-agent-demo' }));
  cpSync(source, join(upstream, basename(source)), { recursive: true });
  cpSync(lockPath, join(upstream, basename(lockPath)));
  expect(() => verifyIngestedFaqAiContractSet({ projectRoot })).toThrow('Unknown FAQ AI negotiated predecessor');
});
