/**
 * Start the local formal-dev API and content worker if they are not already up.
 * Reads ~/.customer-agent-formal/api.env. Does not print secrets, open a tunnel,
 * or flip runtime_activated.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isServicePort, loopbackService } from '../packages/unified-contracts/src/runtime-ports.ts';
import { portInUse, processCommandLine } from './synthetic-stack/process.ts';
import { parseEnvFile } from './synthetic-stack/profile.ts';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const formalRoot = path.join(homedir(), '.customer-agent-formal');
const envFile = path.join(formalRoot, 'api.env');
const logDirectory = path.join(formalRoot, 'logs');

function loadEnv() {
  const env = Object.fromEntries(parseEnvFile(readFileSync(envFile, 'utf8'), 'api.env'));
  env.CUSTOMER_AGENT_API_PORT ??= '43110';
  const port = Number(env.CUSTOMER_AGENT_API_PORT);
  if (!isServicePort(port) || String(port) !== env.CUSTOMER_AGENT_API_PORT) {
    throw new Error('api.env: invalid or reserved CUSTOMER_AGENT_API_PORT');
  }
  if (env.SYNTHETIC_IDENTITY_PROVIDER_ORIGIN !== undefined && !loopbackService(env.SYNTHETIC_IDENTITY_PROVIDER_ORIGIN)) {
    throw new Error('api.env: invalid or reserved SYNTHETIC_IDENTITY_PROVIDER_ORIGIN');
  }
  env.PATH = process.env.PATH ?? '';
  env.CONTENT_INTENT_TAXONOMY_VERSION = env.CONTENT_INTENT_TAXONOMY_VERSION ?? 'itax_synthetic_stack_v1';
  env.CONTENT_INTENT_ID = env.CONTENT_INTENT_ID ?? 'intent_synthetic_stack_shipping';
  const owner = (env.FEISHU_BINDINGS ?? '').split(',').map((part) => part.split(':')).find((pair) => pair[1] === 'owner');
  const subject = owner?.[0];
  if (subject) {
    env.CONTENT_REVIEW_LEAD_SUBJECT = subject;
    if (env.CONTENT_REVIEW_MANAGER_SUBJECT === subject) delete env.CONTENT_REVIEW_MANAGER_SUBJECT;
  }
  env.CONTENT_REVIEW_EVIDENCE_ID = env.CONTENT_REVIEW_EVIDENCE_ID ?? 'EVD-FORMAL-REVIEW-001';
  delete env.CUSTOMER_AGENT_REVIEW_LOGIN_PORT;
  return env;
}

const api = 'apps/api/dist/main.js';
const worker = 'apps/api/dist/content-worker-main.js';

function ownsProcess(pid, script) {
  const command = processCommandLine(pid);
  const packageRoot = path.join(repositoryRoot, 'apps/api');
  const entry = path.relative(packageRoot, path.join(repositoryRoot, script));
  const cwd = command === `${process.execPath} ${script}` ? repositoryRoot
    : command === `node ${entry}` || command === `${process.execPath} ${entry}` ? packageRoot : undefined;
  if (!cwd) return false;
  try {
    const files = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd,txt', '-Fn'], { encoding: 'utf8' }).split('\n');
    return files.includes('n' + cwd) && files.includes('n' + process.execPath);
  } catch {
    return false;
  }
}

function requireApiListener(port) {
  const args = ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'];
  const lines = execFileSync('lsof', args, { encoding: 'utf8' }).split('\n').filter(line => /^[pn]/u.test(line));
  if (lines.length !== 2 || !/^p\d+$/u.test(lines[0]) || lines[1] !== `n127.0.0.1:${port}`
    || !ownsProcess(Number(lines[0].slice(1)), api)) {
    throw new Error('Cannot verify formal-dev API listener');
  }
}

function formalWorkerPid() {
  let lines;
  try {
    lines = execFileSync('pgrep', ['-f', path.basename(worker)], { encoding: 'utf8' });
  } catch (error) {
    if (error.status === 1) return null;
    throw error;
  }
  const matches = lines.trim().split('\n').map(Number).filter(pid => ownsProcess(pid, worker));
  if (!matches.length) return null;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  return matches.find(pid => ownsProcess(pid, worker)) ?? null;
}

function spawnDetached(script, logName) {
  mkdirSync(logDirectory, { recursive: true });
  const log = openSync(path.join(logDirectory, logName), 'a');
  const child = spawn(process.execPath, [script], {
    cwd: repositoryRoot,
    env,
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return child.pid;
}

const env = loadEnv();
const apiPort = Number(env.CUSTOMER_AGENT_API_PORT);
if (await portInUse(apiPort)) {
  requireApiListener(apiPort);
  console.log(`api already listening on ${String(apiPort)}`);
} else {
  const pid = spawnDetached(api, 'api.log');
  console.log(`api started pid ${String(pid)}`);
}

const workerPid = formalWorkerPid();
if (workerPid !== null) {
  console.log(`worker already running pid ${String(workerPid)}`);
} else {
  const pid = spawnDetached(worker, 'worker.log');
  console.log(`worker started pid ${String(pid)}`);
}
