import path from 'node:path';
import { createContentObjectStore } from './content-object-store.js';
import { createContentWorker } from './content-worker.js';
import { openWorkerProbe } from './content-worker-readiness.js';
import { parseApiPrivateBootstrapConfig, parseApiRuntimeConfig } from './runtime-config.js';

const POLL_MS = 1_000;

function reviewCommitment(environment: NodeJS.ProcessEnv) {
  const leadSubject = environment.CONTENT_REVIEW_LEAD_SUBJECT;
  const managerSubject = environment.CONTENT_REVIEW_MANAGER_SUBJECT;
  const evidenceId = environment.CONTENT_REVIEW_EVIDENCE_ID;
  if (!leadSubject || !evidenceId) return undefined;
  return {
    leadSubject,
    ...(managerSubject && managerSubject !== leadSubject ? { managerSubject } : {}),
    evidenceId,
  };
}

async function run(): Promise<void> {
  const environment = process.env;
  parseApiRuntimeConfig(environment);
  const bootstrap = parseApiPrivateBootstrapConfig(environment);
  if (!bootstrap.objectStoreDir || !bootstrap.contentWorker) {
    throw new Error('Content worker bootstrap is incomplete');
  }
  const commitment = reviewCommitment(environment);
  let local;
  if (process.argv[2] === '--stack-probe') {
    const root = environment.CUSTOMER_AGENT_STACK_ROOT;
    const target = process.argv[3];
    if (process.platform !== 'darwin' || !root || !path.isAbsolute(root) || !target || !/^[a-f0-9]{64}$/u.test(target)) {
      throw new Error('Invalid local worker target');
    }
    local = { directory: path.join(root, 'pids'), target };
  }
  const worker = createContentWorker(
    bootstrap.contentWorker.database,
    createContentObjectStore(bootstrap.objectStoreDir),
    {
      ...(local && { stackTarget: local.target }),
      intentTaxonomyVersion: environment.CONTENT_INTENT_TAXONOMY_VERSION ?? 'itax_synthetic_t3_v1',
      intentId: environment.CONTENT_INTENT_ID ?? 'intent_synthetic_t3_shipping',
      ...(commitment === undefined ? {} : { reviewCommitment: commitment }),
    },
  );
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let probe;
  let unavailable = false;
  try {
    if (local) probe = await openWorkerProbe(local.directory, local.target, worker.checkAccess);
    while (!stopping) {
      try {
        const result = await worker.runOnce();
        unavailable = false;
        if (result !== 'idle') continue;
      } catch {
        if (!unavailable && !stopping) console.error('[worker] Database poll unavailable');
        unavailable = true;
      }
      if (!stopping) await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
    }
  } finally {
    probe?.close();
    await worker.close();
  }
}

void run().catch(() => {
  console.error('[worker] Could not start or shut down the content worker');
  process.exitCode = 1;
});
