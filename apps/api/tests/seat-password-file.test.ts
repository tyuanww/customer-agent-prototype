import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSeatPasswordFile, seatPasswordFilePath } from '../src/content-intake/seat-password-file.js';
import { buildAccount, loadPasswordAccounts, passwordMatches, reloadPasswordAccounts } from '../../../scripts/synthetic-stack/identity-admission.js';

/**
 * Round-trip writes through the real reader in `identity-admission.ts`. Inspect the serialized
 * rows where the contract also needs to hold across reader and writer versions.
 * The file always carries one baseline account, because the reader refuses a file with no usable
 * account at all: an empty file makes the identity server refuse every login.
 */
describe('seat password file', () => {
  let root: string;
  let file: string;

  function startWriter(username: string): Readonly<{
    child: ChildProcess;
    ready: Promise<void>;
    done: Promise<void>;
  }> {
    const source = new URL('../src/content-intake/seat-password-file.ts', import.meta.url).href;
    const script = [
      `import { createSeatPasswordFile } from ${JSON.stringify(source)};`,
      "process.send?.('ready');",
      `await createSeatPasswordFile(${JSON.stringify(file)}).upsert(${JSON.stringify(username)}, ${JSON.stringify(`synthetic_seat_${username}`)}, 'correct horse battery');`,
    ].join('\n');
    const child = spawn(process.execPath, [
      '--experimental-strip-types', '--input-type=module', '-e', script,
    ], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    const ready = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('message', (message) => {
        if (message === 'ready') resolve();
        else reject(new Error(`unexpected writer message: ${String(message)}`));
      });
    });
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`writer exited with ${String(code)} / ${String(signal)}: ${stderr}`));
      });
    });
    return { child, ready, done };
  }

  function holdLock(pid: number): void {
    const lock = `${file}.lock`;
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
      token: 'test-lock-token',
      pid,
    }));
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lock, stale, stale);
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'seat-password-'));
    file = seatPasswordFilePath(root);
    writeFileSync(file, `${JSON.stringify([buildAccount('synthetic_owner', 'synthetic_owner', 'baseline pass')])}\n`, { mode: 0o600 });
  });

  it('projects only requested usernames with usable, unique, matching credential bindings', async () => {
    const store = createSeatPasswordFile(file);
    const account = (username: string, bindingId = `synthetic_seat_${username}`) => ({
      username, bindingId, salt: 'a'.repeat(32), hash: 'b'.repeat(128),
    });
    writeFileSync(file, JSON.stringify([
      account('configured'),
      account('duplicate'), account('duplicate'),
      account('wrong-binding', 'synthetic_seat_other'),
      account('aliased'), account('alias', 'synthetic_seat_aliased'),
      { ...account('malformed'), hash: 'invalid' },
      account('unrequested'),
    ]));
    expect(await store.statuses(['configured', 'missing', 'duplicate', 'wrong-binding', 'other', 'aliased', 'malformed']))
      .toEqual(new Map([
        ['configured', 'configured'],
        ['missing', 'not-configured'],
        ['duplicate', 'unavailable'],
        ['wrong-binding', 'unavailable'],
        ['other', 'unavailable'],
        ['aliased', 'unavailable'],
        ['malformed', 'unavailable'],
      ]));
    expect([...loadPasswordAccounts(file).keys()]).toEqual(['configured', 'unrequested']);
  });

  it('cannot confirm absence when the file is missing, unreadable, corrupt or has no usable account', async () => {
    const store = createSeatPasswordFile(file);
    const expected = new Map([['seat-not-yet-configured', 'unavailable']]);
    rmSync(file);
    expect(await store.statuses([...expected.keys()])).toEqual(expected);
    mkdirSync(file);
    expect(await store.statuses([...expected.keys()])).toEqual(expected);
    rmSync(file, { recursive: true });
    for (const fileContents of ['{', '[]', JSON.stringify([{ username: 'seat-not-yet-configured' }])]) {
      writeFileSync(file, fileContents);
      expect(await store.statuses([...expected.keys()])).toEqual(expected);
      expect(reloadPasswordAccounts(file)).toBeNull();
    }
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('writes an entry the identity server accepts', async () => {
    await createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery');
    const account = loadPasswordAccounts(file).get('alice');
    expect(account, 'reader must find the account').toBeDefined();
    expect(account?.bindingId).toBe('synthetic_seat_alice');
    expect(passwordMatches(account!, 'correct horse battery')).toBe(true);
    expect(passwordMatches(account!, 'wrong password')).toBe(false);
  });

  it('replaces an existing entry rather than adding a second one', async () => {
    const store = createSeatPasswordFile(file);
    await store.upsert('alice', 'synthetic_seat_alice', 'first password');
    await store.upsert('alice', 'synthetic_seat_alice', 'second password');
    const rows = JSON.parse(readFileSync(file, 'utf8')) as { username: string }[];
    expect(rows.filter((row) => row.username === 'alice')).toHaveLength(1);
    expect(passwordMatches(loadPasswordAccounts(file).get('alice')!, 'second password')).toBe(true);
  });

  it('keeps entries this writer did not create', async () => {
    await createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery');
    expect([...loadPasswordAccounts(file).keys()].sort()).toEqual(['alice', 'synthetic_owner']);
  });

  it('uses the same valid credential for login, configuration, receipts and rotation', async () => {
    const store = createSeatPasswordFile(file);
    const username = 'alice';
    const bindingId = 'synthetic_seat_alice';
    const currentPassword = 'original synthetic password';
    const newPassword = 'rotated synthetic password';
    const receipt = 'a'.repeat(64);
    const malformed = {
      username, bindingId, salt: 'invalid', hash: 'invalid', initialPasswordRequired: false, metadata: { retained: true },
    };
    await store.upsert(username, bindingId, currentPassword, { resetReceipt: receipt });
    const saved: unknown[] = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify([...saved, malformed]));

    expect(passwordMatches(loadPasswordAccounts(file).get(username)!, currentPassword)).toBe(true);
    expect(await store.statuses([username])).toEqual(new Map([[username, 'configured']]));
    expect(await store.canChange(username)).toBe(true);
    expect(await store.hasResetReceipt(username, receipt)).toBe(true);
    await expect(store.change({
      kind: 'signed-in', username, currentPassword, newPassword, receipt: 'b'.repeat(64),
      authorizeReplace: replace => replace(),
    })).resolves.toBe('changed');
    expect(passwordMatches(loadPasswordAccounts(file).get(username)!, newPassword)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toContainEqual(malformed);

    const rotated: unknown[] = JSON.parse(readFileSync(file, 'utf8'));
    const duplicate = buildAccount(username, bindingId, 'separate synthetic password');
    const ambiguous = JSON.stringify([...rotated, duplicate]);
    writeFileSync(file, ambiguous);
    expect(loadPasswordAccounts(file).has(username)).toBe(false);
    expect(await store.statuses([username])).toEqual(new Map([[username, 'unavailable']]));
    expect(await store.canChange(username)).toBe(false);
    expect(await store.hasResetReceipt(username, 'b'.repeat(64))).toBe(false);
    await expect(store.change({
      kind: 'signed-in', username, currentPassword: newPassword, newPassword: currentPassword, receipt,
      authorizeReplace: () => { throw new Error('ambiguous credential reached replacement'); },
    })).resolves.toBe('unavailable');
    await expect(store.upsert(username, bindingId, currentPassword)).rejects.toThrow(/conflicting credentials/);
    expect(readFileSync(file, 'utf8')).toBe(ambiguous);
  });

  it('stores temporary verifiers in the hash field and clears them on first change', async () => {
    const store = createSeatPasswordFile(file);
    const username = 'alice';
    const bindingId = 'synthetic_seat_alice';
    const currentPassword = 'temporary synthetic password';
    const newPassword = ' 新的口令🔑 ';
    const receipt = 'a'.repeat(64);
    const baseline: unknown[] = JSON.parse(readFileSync(file, 'utf8'));
    const compatibility = { ...buildAccount(username, bindingId, currentPassword), initialPasswordRequired: true, resetReceipt: receipt };
    writeFileSync(file, JSON.stringify([...baseline, compatibility]));
    expect(loadPasswordAccounts(file).get(username)?.initialPasswordRequired).toBe(true);
    expect(await store.statuses([username])).toEqual(new Map([[username, 'configured']]));
    expect(await store.canChange(username)).toBe(false);

    await store.upsert('bob', 'synthetic_seat_bob', 'other temporary password', { requireInitialChangeIfMissing: true });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as typeof compatibility[];
    for (const name of ['alice', 'bob']) {
      const row = stored.find(account => account.username === name);
      expect(row?.hash).toMatch(/^initial-v1:[0-9a-f]{128}$/);
      expect(row).not.toHaveProperty('initialPasswordRequired');
      expect(loadPasswordAccounts(file).get(name)?.hash).toMatch(/^[0-9a-f]{128}$/);
      expect(loadPasswordAccounts(file).get(name)?.initialPasswordRequired).toBe(true);
    }
    expect(await store.hasResetReceipt(username, receipt)).toBe(true);
    await expect(store.change({ kind: 'initial', username, currentPassword, newPassword,
      authorizeReplace: replace => replace() })).resolves.toBe('changed');
    expect(await store.canChange(username)).toBe(true);
    expect(await store.hasResetReceipt(username, receipt)).toBe(false);
    const account = loadPasswordAccounts(file).get(username)!;
    expect(account).not.toHaveProperty('initialPasswordRequired');
    expect(passwordMatches(account, newPassword)).toBe(true);
    expect(passwordMatches(account, newPassword.trim())).toBe(false);
    expect(loadPasswordAccounts(file).get('bob')?.initialPasswordRequired).toBe(true);
  });

  it('validates replacement text without changing how a legacy current password is verified', async () => {
    const store = createSeatPasswordFile(file);
    const username = 'alice';
    const currentPassword = 'legacy synthetic password \uD800';
    const baseline: unknown[] = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify([...baseline, buildAccount(username, 'synthetic_seat_alice', currentPassword)]));
    const before = readFileSync(file, 'utf8');
    const command = { kind: 'signed-in' as const, username, currentPassword, receipt: 'a'.repeat(64) };
    for (const newPassword of [
      'short', '🔑'.repeat(129), 'line\nbreak', 'line\rbreak', 'malformed password \uD800', 'legacy synthetic password \uFFFD',
    ]) {
      await expect(store.change({ ...command, newPassword,
        authorizeReplace: () => { throw new Error('invalid text reached replacement'); } })).resolves.toBe('invalid-new');
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    const newPassword = '🔑'.repeat(128);
    await expect(store.change({ ...command, newPassword,
      authorizeReplace: replace => replace() })).resolves.toBe('changed');
    expect(passwordMatches(loadPasswordAccounts(file).get(username)!, newPassword)).toBe(true);
  });

  it('retains only the current receipt through other account writes and validates the usable login row', async () => {
    const store = createSeatPasswordFile(file);
    const firstReceipt = 'a'.repeat(64);
    const secondReceipt = 'b'.repeat(64);
    await store.upsert('alice', 'synthetic_seat_alice', 'first synthetic password', { resetReceipt: firstReceipt });
    expect(await store.hasResetReceipt('alice', firstReceipt)).toBe(true);
    expect(await store.hasResetReceipt('alice', secondReceipt)).toBe(false);
    await store.upsert('bob', 'synthetic_seat_bob', 'other synthetic password');
    expect(await store.hasResetReceipt('alice', firstReceipt)).toBe(true);
    expect(await store.hasResetReceipt('bob', firstReceipt)).toBe(false);
    expect(loadPasswordAccounts(file).get('alice')).not.toHaveProperty('resetReceipt');

    await store.upsert('alice', 'synthetic_seat_alice', 'second synthetic password', { resetReceipt: secondReceipt });
    expect(await store.hasResetReceipt('alice', firstReceipt)).toBe(false);
    expect(await store.hasResetReceipt('alice', secondReceipt)).toBe(true);
    expect(passwordMatches(loadPasswordAccounts(file).get('alice')!, 'second synthetic password')).toBe(true);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>[];
    const alice = saved.find(row => row.username === 'alice')!;
    for (const invalid of [[...saved, alice], [...saved, { ...alice, username: 'alias' }], [{ ...alice, hash: 'invalid' }]]) {
      writeFileSync(file, JSON.stringify(invalid));
      expect(await store.hasResetReceipt('alice', secondReceipt)).toBe(false);
    }
    writeFileSync(file, JSON.stringify(saved));
    await store.upsert('alice', 'synthetic_seat_alice', 'legacy synthetic password');
    expect(await store.hasResetReceipt('alice', secondReceipt)).toBe(false);
    rmSync(file);
    expect(await store.hasResetReceipt('alice', secondReceipt)).toBe(false);
  });

  it.each(['initial', 'signed-in'] as const)('refuses a stale %s password change after a reset', async kind => {
    const store = createSeatPasswordFile(file);
    const currentPassword = 'original synthetic password';
    const newPassword = 'self-service synthetic password';
    const adminPassword = 'admin-reset synthetic password';
    const receipt = 'c'.repeat(64);
    const username = 'alice';
    const bindingId = 'synthetic_seat_alice';
    const enrollment = kind === 'initial' ? { requireInitialChangeIfMissing: true as const } : undefined;
    await store.upsert(username, bindingId, currentPassword, enrollment);
    const lock = `${file}.lock`;
    holdLock(process.pid);
    const intent = kind === 'initial' ? { kind } : { kind, receipt };
    const change = store.change({ ...intent, username, currentPassword, newPassword,
      authorizeReplace: () => { throw new Error('stale password proof reached replacement'); } });
    try {
      await expect.poll(() => readdirSync(root).some(entry => entry.startsWith('password-accounts.json.lock-owner-'))).toBe(true);
      const rows = [...loadPasswordAccounts(file).values()];
      const replacement = buildAccount(username, bindingId, adminPassword);
      writeFileSync(file, JSON.stringify(rows.map(row => row.username === username ? { ...row, ...replacement } : row)));
    } finally {
      rmSync(lock, { recursive: true });
    }
    await expect(change).resolves.toBe('superseded');
    expect(await store.hasResetReceipt('alice', receipt)).toBe(false);
    const saved = loadPasswordAccounts(file).get(username)!;
    expect(passwordMatches(saved, adminPassword)).toBe(true);
    expect(Boolean(saved.initialPasswordRequired)).toBe(kind === 'initial');
  });

  it('separates refused replacement from uncertain replacement and preserves only the current receipt', async () => {
    const store = createSeatPasswordFile(file);
    const currentPassword = 'original synthetic password';
    const newPassword = 'new synthetic password';
    const receipt = 'c'.repeat(64);
    const command = { kind: 'signed-in' as const, username: 'alice', currentPassword, newPassword, receipt };
    await store.upsert('alice', 'synthetic_seat_alice', currentPassword);
    await expect(store.change({ ...command, authorizeReplace: () => { throw new Error('session moved'); } }))
      .rejects.toThrow('session moved');
    expect(await store.hasResetReceipt('alice', receipt)).toBe(false);
    expect(passwordMatches(loadPasswordAccounts(file).get('alice')!, currentPassword)).toBe(true);
    await expect(store.change({ ...command, authorizeReplace: async replace => {
      await replace();
      throw new Error('transaction release failed');
    } })).rejects.toThrow('replaced before write completion failed');
    expect(await store.hasResetReceipt('alice', receipt)).toBe(true);
    expect(passwordMatches(loadPasswordAccounts(file).get('alice')!, newPassword)).toBe(true);
    expect(passwordMatches(loadPasswordAccounts(file).get('alice')!, currentPassword)).toBe(false);
    await expect(store.change({ ...command, authorizeReplace: () => { throw new Error('retry attempted a write'); } }))
      .resolves.toBe('already-written');
    await store.upsert('alice', 'synthetic_seat_alice', 'admin reset synthetic password');
    expect(await store.hasResetReceipt('alice', receipt)).toBe(false);
  });

  it('serializes contenders that discover the same dead owner', async () => {
    const lock = `${file}.lock`;
    mkdirSync(lock);
    writeFileSync(path.join(lock, `owner-2147483647-${'a'.repeat(32)}`), '');
    const names = ['first', 'second', 'third', 'fourth'];
    const writers = names.map(startWriter);
    try {
      await Promise.all(writers.map(writer => writer.done));
      expect([...loadPasswordAccounts(file).keys()].sort()).toEqual([...names, 'synthetic_owner'].sort());
    } finally {
      for (const { child } of writers) if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('refuses to rewrite a file holding a row it cannot read', async () => {
    // Dropping the row would silently delete an account somebody else created.
    const rows = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
    writeFileSync(file, `${JSON.stringify([...rows, { username: 'odd' }])}\n`, { mode: 0o600 });
    await expect(createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery'))
      .rejects.toThrow(/cannot preserve/);
  });

  it('refuses primitive rows instead of dropping them', async () => {
    const rows = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
    writeFileSync(file, `${JSON.stringify([...rows, null, 7, 'odd'])}\n`, { mode: 0o600 });
    const before = readFileSync(file, 'utf8');
    await expect(createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery'))
      .rejects.toThrow(/cannot preserve/);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('leaves a readable file behind after a refused write', async () => {
    // A truncated or half-written file makes the reader return null, which turns every seat's next
    // login into a 503, so a refusal must not touch the file at all.
    await createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery');
    const before = readFileSync(file, 'utf8');
    await expect(createSeatPasswordFile(file).upsert('bad name', 'synthetic_seat_bad_name', 'correct horse battery'))
      .rejects.toThrow(/not valid/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(reloadPasswordAccounts(file)?.size).toBe(2);
  });

  it('rejects invalid new password text before writing', async () => {
    for (const bad of ['short', 'x'.repeat(257), 'line\nbreak', 'line\rbreak', 'malformed password \uD800']) {
      await expect(createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', bad))
        .rejects.toThrow(/not valid/);
    }
    expect(reloadPasswordAccounts(file)?.size).toBe(1);
  });

  it('serializes read-modify-write across processes', async () => {
    const lock = `${file}.lock`;
    mkdirSync(lock, { mode: 0o700 });
    const first = startWriter('alice');
    await first.ready;
    const second = startWriter('bob');
    await second.ready;

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(first.child.exitCode).toBeNull();
    expect(second.child.exitCode).toBeNull();

    rmSync(lock, { recursive: true });
    await Promise.all([first.done, second.done]);
    expect([...loadPasswordAccounts(file).keys()].sort()).toEqual(['alice', 'bob', 'synthetic_owner']);
  });

  it('recovers a lock left behind by a crashed writer', async () => {
    const lock = `${file}.lock`;
    holdLock(999_999_999);

    await createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery');

    expect(loadPasswordAccounts(file).has('alice')).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('does not steal an old lock from a live writer', async () => {
    const lock = `${file}.lock`;
    holdLock(process.pid);
    const writer = startWriter('alice');
    await writer.ready;

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(writer.child.exitCode).toBeNull();

    rmSync(lock, { recursive: true });
    await writer.done;
    expect(loadPasswordAccounts(file).has('alice')).toBe(true);
  });

  it('waits without blocking unrelated work on the event loop', async () => {
    holdLock(process.pid);
    const pending = Promise.resolve().then(() => (
      createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery')
    ));
    const outcome = await Promise.race([
      new Promise<'responsive'>((resolve) => setTimeout(() => resolve('responsive'), 100)),
      pending.then(() => 'finished' as const, () => 'finished' as const),
    ]);
    expect(outcome).toBe('responsive');
    rmSync(`${file}.lock`, { recursive: true, force: true });
    await pending;
    expect(loadPasswordAccounts(file).has('alice')).toBe(true);
  });

  it('removes temporary files left by a crashed writer', async () => {
    const interrupted = `${file}.tmp-interrupted`;
    writeFileSync(interrupted, '{"partial":', { mode: 0o600 });

    await createSeatPasswordFile(file).upsert('alice', 'synthetic_seat_alice', 'correct horse battery');

    expect(existsSync(interrupted)).toBe(false);
    expect(loadPasswordAccounts(file).has('alice')).toBe(true);
  });
});
