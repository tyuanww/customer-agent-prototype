import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Owns the shared password account file and the credential rules used on every login.
 *
 * A half-written file would make `reloadPasswordAccounts` return null and turn every seat's next
 * login into a 503. The write therefore lands as a complete file by rename. A sibling lock directory
 * serializes the read-modify-write across API processes, which is necessary because two writers can
 * otherwise both read the same snapshot and the later rename erases the earlier account.
 */
const USERNAME = /^[A-Za-z0-9_-]{1,64}$/;
const SEAT_BINDING_PREFIX = 'synthetic_seat_';
const RESET_RECEIPT = /^[0-9a-f]{64}$/;
const PASSWORD_HASH = /^[0-9a-f]{128}$/;
// Old readers reject this hash, while old writers round-trip it as an ordinary string.
const INITIAL_HASH_PREFIX = 'initial-v1:';
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const OWNER_MARKER = /^owner-([1-9][0-9]*)-[0-9a-f]{32}$/;

export type SeatPasswordFile = Readonly<{
  statuses: (usernames: readonly string[]) => Promise<ReadonlyMap<string, SeatCredentialStatus>>;
  hasResetReceipt: (username: string, receipt: string) => Promise<boolean>;
  /** Replaces the password and its reset receipt together in the account file. */
  upsert: (username: string, bindingId: string, password: string, options?: Readonly<{
    resetReceipt?: string | undefined;
    requireInitialChangeIfMissing?: true;
  }>) => Promise<void>;
  remove: (username: string) => Promise<boolean>;
}>;

type ChangePassword = Readonly<{
  username: string;
  currentPassword: string;
  newPassword: string;
  authorizeReplace: (replace: () => Promise<void>) => Promise<void>;
}> & (Readonly<{ kind: 'signed-in'; receipt: string }> | Readonly<{ kind: 'initial' }>);

type ChangePasswordResult = 'changed' | 'invalid-current' | 'invalid-new' | 'unavailable' | 'superseded' | 'already-written';
export type SelfServicePasswordFile = Pick<SeatPasswordFile, 'hasResetReceipt'> & {
  canChange: (username: string) => Promise<boolean>;
  change: (input: ChangePassword) => Promise<ChangePasswordResult>;
};

export type SeatCredentialStatus = 'configured' | 'not-configured' | 'unavailable';
export type PasswordAccount = Readonly<{
  username: string; bindingId: string; salt: string; hash: string; initialPasswordRequired?: true;
}>;
type PasswordAccountRow = Readonly<Record<string, unknown> & {
  username: string; bindingId: string; salt: string; hash: string;
}>;
type IndexedAccount = Readonly<{ account: PasswordAccount; row: PasswordAccountRow }>;
type LockOwner = Readonly<{ marker: string; pid: number }>;

export class SeatPasswordWriteUncertain extends Error {
  constructor(cause: unknown) { super('password account file replaced before write completion failed', { cause }); }
}

function isPasswordAccountRow(entry: unknown): entry is PasswordAccountRow {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && 'username' in entry && typeof entry.username === 'string'
    && 'bindingId' in entry && typeof entry.bindingId === 'string'
    && 'salt' in entry && typeof entry.salt === 'string'
    && 'hash' in entry && typeof entry.hash === 'string';
}

/** Returns the verifier and activation state without exposing any file-only fields. */
export function parsePasswordAccount(entry: unknown): PasswordAccount | null {
  if (!isPasswordAccountRow(entry)) return null;
  const { username, bindingId, salt, hash: storedHash, initialPasswordRequired: legacyMarker } = entry;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(bindingId)
    || (!USERNAME.test(username) && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username))
    || !/^[0-9a-f]{32}$/.test(salt)) return null;

  const tagged = storedHash.startsWith(INITIAL_HASH_PREFIX);
  if (legacyMarker !== undefined && (legacyMarker !== true || tagged)) return null;
  const initialPasswordRequired = tagged || legacyMarker === true;
  if (initialPasswordRequired && bindingId !== seatBindingIdFor(username)) return null;
  const hash = tagged ? storedHash.slice(INITIAL_HASH_PREFIX.length) : storedHash;
  if (!PASSWORD_HASH.test(hash)) return null;
  return initialPasswordRequired
    ? { username, bindingId, salt, hash, initialPasswordRequired: true }
    : { username, bindingId, salt, hash };
}

/** The binding id derived by backend_identity.create_seat. */
export function seatBindingIdFor(username: string): string | null {
  return USERNAME.test(username) ? SEAT_BINDING_PREFIX + username : null;
}

export function isSeatBindingId(bindingId: string): boolean {
  return bindingId.startsWith(SEAT_BINDING_PREFIX)
    && seatBindingIdFor(bindingId.slice(SEAT_BINDING_PREFIX.length)) === bindingId;
}

/** The Unicode flag treats surrogate pairs as single code points. */
export function isValidNewSeatPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 256
    && !/[\r\n\uD800-\uDFFF]/u.test(value);
}

function indexPasswordAccounts(raw: unknown) {
  if (!Array.isArray(raw)) throw new Error('password account file is not an array');
  const rows: PasswordAccountRow[] = [];
  const names = new Set<string>();
  const bindings = new Set<string>();
  const candidates = new Map<string, IndexedAccount | null>();
  const seatBindingCounts = new Map<string, number>();
  for (const entry of raw) {
    if (!isPasswordAccountRow(entry)) throw new Error('password account file has a row this writer cannot preserve');
    rows.push(entry);
    names.add(entry.username);
    bindings.add(entry.bindingId);
    // Malformed rows are preserved but only valid candidates can conflict with a credential.
    const account = parsePasswordAccount(entry);
    if (!account) continue;
    const { username, bindingId } = account;
    candidates.set(username, candidates.has(username) ? null : { account, row: entry });
    if (isSeatBindingId(bindingId)) {
      seatBindingCounts.set(bindingId, (seatBindingCounts.get(bindingId) ?? 0) + 1);
    }
  }

  const accounts = new Map<string, IndexedAccount>();
  for (const [username, candidate] of candidates) {
    if (!candidate) continue;
    const { bindingId } = candidate.account;
    const seatBindingCount = seatBindingCounts.get(bindingId);
    if (seatBindingCount === undefined || (seatBindingCount === 1 && bindingId === seatBindingIdFor(username))) {
      accounts.set(username, candidate);
    }
  }
  return {
    rows,
    accounts,
    seat(username: string, bindingId: string) {
      const candidate = accounts.get(username);
      return candidate?.account.bindingId === bindingId ? candidate : undefined;
    },
    hasRow: (username: string, bindingId: string) => names.has(username) || bindings.has(bindingId),
    hasCandidate: (username: string, bindingId: string) => candidates.has(username) || seatBindingCounts.has(bindingId),
  };
}

export function passwordAccountsForLogin(raw: unknown): Map<string, PasswordAccount> {
  const { accounts } = indexPasswordAccounts(raw);
  return new Map([...accounts].map(([username, { account }]) => [username, Object.freeze(account)]));
}

async function readAccountIndex(file: string, { allowMissing = false } = {}) {
  try {
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
    return indexPasswordAccounts(raw);
  } catch (error) {
    if (allowMissing && errorCode(error) === 'ENOENT') return indexPasswordAccounts([]);
    throw error;
  }
}

function canonicalPasswordRow(row: PasswordAccountRow): PasswordAccountRow {
  if (row.initialPasswordRequired !== true || !parsePasswordAccount(row)) return row;
  // Rewrite the pre-release marker so future writes by an older process cannot erase it.
  const { initialPasswordRequired: _legacyMarker, ...fields } = row;
  return { ...fields, hash: INITIAL_HASH_PREFIX + row.hash };
}

async function readStatuses(file: string, usernames: readonly string[]): Promise<ReadonlyMap<string, SeatCredentialStatus>> {
  try {
    const index = await readAccountIndex(file);
    if (index.accounts.size > 0) {
      return new Map(usernames.map((username) => {
        const bindingId = seatBindingIdFor(username);
        let status: SeatCredentialStatus = 'unavailable';
        if (bindingId && index.seat(username, bindingId)) status = 'configured';
        else if (bindingId && !index.hasRow(username, bindingId)) status = 'not-configured';
        return [username, status];
      }));
    }
  } catch {
    // Missing, unreadable and corrupt files cannot establish a credential's absence.
  }
  return new Map(usernames.map(username => [username, 'unavailable']));
}

async function writeRows(
  file: string,
  rows: readonly PasswordAccountRow[],
  onReplaced?: () => void,
  authorizeReplace = (replace: () => Promise<void>) => replace(),
): Promise<void> {
  const directory = path.dirname(file);
  const prefix = `${path.basename(file)}.tmp-`;
  for (const entry of await readdir(directory)) {
    if (entry.startsWith(prefix)) await rm(path.join(directory, entry), { force: true });
  }
  const temporary = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const descriptor = await open(temporary, 'wx', 0o600);
    try {
      await descriptor.writeFile(`${JSON.stringify(rows.map(canonicalPasswordRow), null, 2)}\n`);
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    await authorizeReplace(async () => {
      await rename(temporary, file);
      onReplaced?.();
    });
    if (process.platform !== 'win32') {
      const directoryDescriptor = await open(directory, 'r');
      try {
        await directoryDescriptor.sync();
      } finally {
        await directoryDescriptor.close();
      }
    }
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

async function readLockOwner(lock: string): Promise<LockOwner | null> {
  const entries = await readdir(lock);
  if (entries.length !== 1) return null;
  const marker = entries[0]!;
  const match = OWNER_MARKER.exec(marker);
  const pid = Number(match?.[1]);
  if (Number.isSafeInteger(pid)) return { marker, pid };
  if (marker !== 'owner.json') return null;
  // A previous version can leave this marker behind on restart.
  try {
    const owner: unknown = JSON.parse(await readFile(path.join(lock, marker), 'utf8'));
    if (!owner || typeof owner !== 'object' || !('pid' in owner) || typeof owner.pid !== 'number'
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return null;
    return { marker, pid: owner.pid };
  } catch (error) {
    if (error instanceof SyntaxError || errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function removeEmptyLock(lock: string): Promise<void> {
  try { await rmdir(lock); }
  catch (error) {
    // A successor may already have published its nonempty lock.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(String(errorCode(error)))) throw error;
  }
}

async function releaseOwnedLock(lock: string, marker: string): Promise<void> {
  try { await unlink(path.join(lock, marker)); }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  await removeEmptyLock(lock);
}

async function reapLock(lock: string): Promise<void> {
  try {
    const owner = await readLockOwner(lock);
    if (owner) {
      if (!processIsAlive(owner.pid)) await releaseOwnedLock(lock, owner.marker);
      return;
    }
    if (Date.now() - (await stat(lock)).mtimeMs <= LOCK_STALE_MS) return;
    // Old versions could crash while writing their fixed-name marker.
    const entries = await readdir(lock);
    if (entries.length === 1 && entries[0] === 'owner.json' && !await readLockOwner(lock)) {
      await releaseOwnedLock(lock, 'owner.json');
    } else {
      await removeEmptyLock(lock);
    }
  } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
}

async function withFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const marker = `owner-${process.pid}-${randomBytes(16).toString('hex')}`;
  const prepared = `${lock}-${marker}`;
  await mkdir(prepared, { mode: 0o700 });
  let acquired = false;
  try {
    await (await open(path.join(prepared, marker), 'wx', 0o600)).close();
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        // Preserve the grace period for a fresh legacy lock with no marker yet.
        const exists = await stat(lock).then(() => true, error => {
          if (errorCode(error) === 'ENOENT') return false;
          throw error;
        });
        if (exists) await reapLock(lock);
        else {
          // Publish a fully initialized directory in one operation. Reclaimers
          // unlink one generation's marker and can never remove a successor's.
          await rename(prepared, lock);
          acquired = true;
          break;
        }
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(String(errorCode(error)))) throw error;
      }
      if (Date.now() >= deadline) throw new Error('password account file lock timed out');
      await delay(LOCK_RETRY_MS);
    }
    const prefix = `${path.basename(lock)}-`;
    const directory = path.dirname(file);
    for (const entry of await readdir(directory)) {
      if (!entry.startsWith(prefix)) continue;
      const pid = Number(OWNER_MARKER.exec(entry.slice(prefix.length))?.[1]);
      if (Number.isSafeInteger(pid) && !processIsAlive(pid)) {
        await rm(path.join(directory, entry), { recursive: true, force: true });
      }
    }
    return await operation();
  } finally {
    if (acquired) await releaseOwnedLock(lock, marker);
    else await rm(prepared, { recursive: true, force: true });
  }
}

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, (error, key) => {
      if (error) reject(error);
      else resolve(key.toString('hex'));
    });
  });
}

/** The identity server resolves this exact path, so it is not configurable. */
export function seatPasswordFilePath(stackRoot: string): string {
  if (!path.isAbsolute(stackRoot)) throw new Error('stack root must be absolute');
  return path.join(stackRoot, 'password-accounts.json');
}

export function createSeatPasswordFile(file: string): SeatPasswordFile & SelfServicePasswordFile {
  return Object.freeze({
    statuses: (usernames) => readStatuses(file, usernames),
    async canChange(username) {
      const bindingId = seatBindingIdFor(username);
      if (!bindingId) return false;
      try {
        const seat = (await readAccountIndex(file)).seat(username, bindingId);
        return seat !== undefined && !seat.account.initialPasswordRequired;
      } catch {
        // Unreadable storage cannot establish an active credential.
        return false;
      }
    },
    async hasResetReceipt(username, receipt) {
      const bindingId = seatBindingIdFor(username);
      if (!bindingId || receipt.length !== 64 || !RESET_RECEIPT.test(receipt)) return false;
      try {
        return (await readAccountIndex(file)).seat(username, bindingId)?.row.resetReceipt === receipt;
      } catch {
        // A missing, unreadable or corrupt snapshot gives no proof of which password was written.
        return false;
      }
    },
    async upsert(username, bindingId, password, options) {
      const { resetReceipt, requireInitialChangeIfMissing } = options ?? {};
      const expectedBindingId = seatBindingIdFor(username);
      if (!expectedBindingId) throw new Error('seat username is not valid');
      if (bindingId !== expectedBindingId) throw new Error('seat binding is not valid');
      if (!isValidNewSeatPassword(password)) throw new Error('seat password is not valid');
      if (resetReceipt !== undefined && (resetReceipt.length !== 64 || !RESET_RECEIPT.test(resetReceipt))) {
        throw new Error('seat reset receipt is not valid');
      }
      const salt = randomBytes(SALT_BYTES).toString('hex');
      const hash = await hashPassword(password, salt);
      let replaced = false;
      try {
        await withFileLock(file, async () => {
          const index = await readAccountIndex(file, { allowMissing: true });
          const current = index.seat(username, bindingId);
          if (!current && index.hasCandidate(username, bindingId)) {
            throw new Error('seat password entry has conflicting credentials');
          }
          const initialPasswordRequired = current?.account.initialPasswordRequired || (!current && requireInitialChangeIfMissing);
          const rows = index.rows.filter(row => row !== current?.row);
          rows.push({ username, bindingId, salt, hash: initialPasswordRequired ? INITIAL_HASH_PREFIX + hash : hash, resetReceipt });
          rows.sort((left, right) => left.username.localeCompare(right.username));
          await writeRows(file, rows, () => { replaced = true; });
        });
      } catch (error) {
        if (replaced) throw new SeatPasswordWriteUncertain(error);
        throw error;
      }
    },
    async change(input) {
      const { username, currentPassword, newPassword, authorizeReplace } = input;
      const receipt = input.kind === 'signed-in' ? input.receipt : undefined;
      const bindingId = seatBindingIdFor(username);
      if (!bindingId || (receipt !== undefined && (receipt.length !== 64 || !RESET_RECEIPT.test(receipt)))) {
        return 'unavailable';
      }
      if (!isValidNewSeatPassword(newPassword) || Buffer.from(currentPassword).equals(Buffer.from(newPassword))) {
        return 'invalid-new';
      }
      const credential = (await readAccountIndex(file)).seat(username, bindingId);
      if (!credential || Boolean(credential.account.initialPasswordRequired) !== (input.kind === 'initial')) {
        return 'unavailable';
      }
      if (receipt !== undefined && credential.row.resetReceipt === receipt) return 'already-written';
      const current = credential.account;
      const candidate = await hashPassword(currentPassword, current.salt);
      if (!timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(current.hash, 'hex'))) return 'invalid-current';
      const salt = randomBytes(SALT_BYTES).toString('hex');
      const hash = await hashPassword(newPassword, salt);
      let replaced = false;
      try {
        return await withFileLock(file, async () => {
          const index = await readAccountIndex(file);
          const live = index.seat(username, bindingId);
          // Scrypt runs outside the lock. A concurrent reset or change invalidates the
          // password proof, even when it happens to write the same plaintext.
          if (!live || live.account.hash !== current.hash || live.account.salt !== current.salt
            || live.account.initialPasswordRequired !== current.initialPasswordRequired) return 'superseded';
          // A successful initial change clears the compatibility marker as well as the tagged hash.
          const { initialPasswordRequired: _legacyMarker, ...fields } = live.row;
          const replacement = { ...fields, salt, hash, resetReceipt: receipt };
          const next = index.rows.map(row => row === live.row ? replacement : row);
          await writeRows(file, next, () => { replaced = true; }, authorizeReplace);
          return 'changed';
        });
      } catch (error) {
        if (replaced) throw new SeatPasswordWriteUncertain(error);
        throw error;
      }
    },
    async remove(username) {
      return withFileLock(file, async () => {
        const { rows } = await readAccountIndex(file, { allowMissing: true });
        const kept = rows.filter((row) => row.username !== username);
        if (kept.length === rows.length) return false;
        await writeRows(file, kept);
        return true;
      });
    },
  });
}
