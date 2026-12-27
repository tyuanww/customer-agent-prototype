import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from 'pg';

// The launcher reads the generation from the stack-owned instance. A reused
// pool must match it on the very connection about to claim or change a job.
export async function workerTarget(client: Client, owner?: { data: string; login: string }): Promise<string> {
  const result = await client.query<{ database: string; id: string; started: string; login: string }>(`
    SELECT datname AS database, oid::text AS id,
      extract(epoch FROM pg_postmaster_start_time())::text AS started, session_user AS login
    FROM pg_catalog.pg_database WHERE datname = current_database() AND inet_server_addr() IS NULL
      AND current_setting('transaction_read_only') = 'off'
      AND CASE WHEN $1::text IS NULL
        THEN has_function_privilege('public.claim_content_import_validation(text,integer)', 'EXECUTE')
        ELSE current_setting('data_directory') = $1 END`, [owner?.data ?? null]);
  const row = result.rows[0];
  if (!row) throw new Error('WORKER_ACCESS_UNAVAILABLE');
  return createHash('sha256').update(JSON.stringify([
    row.database, row.id, row.started, owner?.login ?? row.login, client.host, client.port,
  ])).digest('hex');
}

function probePath(directory: string, pid: number): string {
  const stat = lstatSync(directory);
  const file = path.join(directory, `worker-${pid}.sock`);
  if (!stat.isDirectory() || realpathSync.native(directory) !== directory || stat.uid !== process.getuid?.()
    || (stat.mode & 0o077) !== 0 || Buffer.byteLength(file) >= 104) {
    throw new Error('Worker requires a private local socket directory');
  }
  return file;
}

// One fixed-size reply. The launcher checks process ownership separately.
// No database address, user, credentials, task payload or command travels over this socket.
function reply(pid: number, target: string): Buffer {
  return createHash('sha256').update(JSON.stringify([pid, target])).digest();
}

export async function openWorkerProbe(directory: string, target: string, check: () => Promise<void>) {
  const file = probePath(directory, process.pid);
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    void check().then(
      () => socket.end(reply(process.pid, target)),
      () => socket.end(),
    );
  });
  server.maxConnections = 4;
  server.listen(file);
  await once(server, 'listening');
  return server;
}

/** Wait only for a newly spawned listener. A failed DB check is an immediate refusal. */
export async function verifyWorkerProbe(directory: string, pid: number, target: string, starting: boolean): Promise<void> {
  const file = probePath(directory, pid);
  const deadline = Date.now() + 10_000;
  while (starting && !lstatSync(file, { throwIfNoEntry: false }) && Date.now() < deadline) await delay(50);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isSocket() || stat.uid !== process.getuid?.()) throw new Error('Worker probe unavailable');
  const expected = reply(pid, target);
  const socket = createConnection({ path: file, signal: AbortSignal.timeout(5_000) });
  try {
    let offset = 0;
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk) || !expected.subarray(offset, offset + chunk.length).equals(chunk)) {
        throw new Error('Worker target mismatch');
      }
      offset += chunk.length;
    }
    if (offset !== expected.length) throw new Error('Worker not ready');
  } finally {
    socket.destroy();
  }
}
