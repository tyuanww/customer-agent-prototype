import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createSeatPasswordFile, isValidNewSeatPassword, SeatPasswordWriteUncertain,
} from '../../apps/api/src/content-intake/seat-password-file.ts';
import {
  isSeatBindingId, loadPasswordAccounts, passwordMatches, reloadPasswordAccounts, seatBindingIdFor,
  type PasswordAccount, type PasswordBindingAllowed,
} from './identity-admission.ts';
import { SYNTHETIC_IDENTITIES } from './profile.ts';

// Two 256-character secrets may each need six bytes per character when JSON-escaped.
const MAX_BODY_BYTES = 4_096;
const MAX_TRACKED_FAILURES = 4_096;
const MAX_CONCURRENT_CHANGES = 8;
const CODE_TTL_MS = 120_000;
const FAIL_LIMIT = 5;
const LOCK_MS = 300_000;

type PasswordCode = Readonly<{
  username: string;
  bindingId: string;
  revision: string;
  expiresAt: number;
}>;
class BindingDenied extends Error {}
class BindingUnavailable extends Error {}

function isSeededBindingId(bindingId: string): boolean {
  return SYNTHETIC_IDENTITIES.some(identity => identity.bindingId === bindingId);
}

export function requirePilotAccounts(file: string): string[] {
  const accounts = reloadPasswordAccounts(file, true);
  const ids = accounts && [...accounts.values()].map(row => row.bindingId).filter(id => !isSeededBindingId(id));
  if (!ids?.length) throw new Error('Check pilot password accounts: require a private 0600 file with a non-fixture account');
  return ids;
}

function credentialRevision(account: PasswordAccount): string {
  return createHash('sha256').update(account.salt).update(account.hash).digest('hex');
}

export function sendIdentityResponse(response: ServerResponse, status: number, body: object | null): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(body === null ? undefined : JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES) { request.destroy(); resolve(null); return; }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', () => resolve(null));
  });
}

/** Handles identity POST routes after the owning listener has admitted the request host. */
export function createPasswordIdentityRoutes({ accountsFile, bindingAllowed, mode }: Readonly<{
  accountsFile: string;
  bindingAllowed: PasswordBindingAllowed | undefined;
  mode: 'synthetic-fixture' | 'product-password' | 'registered-password';
}>) {
  const pilot = mode === 'registered-password';
  if (pilot) requirePilotAccounts(accountsFile);
  else loadPasswordAccounts(accountsFile);
  const file = createSeatPasswordFile(accountsFile);
  const codes = new Map<string, PasswordCode>();
  const changes = new Set<string>();
  const failures = new Map<string, { count: number; expiresAt: number }>();
  const isFixture = mode === 'synthetic-fixture';

  function hasAccountBinding({ username, bindingId }: Pick<PasswordAccount, 'username' | 'bindingId'>): boolean {
    if (isSeededBindingId(bindingId)) return !pilot && username === bindingId;
    if (isSeatBindingId(bindingId)) return bindingId === seatBindingIdFor(username);
    return !isFixture;
  }
  async function allowBinding(bindingId: string): Promise<boolean> {
    if (isSeededBindingId(bindingId)) return !pilot;
    try { return (await bindingAllowed?.(bindingId)) === true; }
    catch { throw new BindingUnavailable(); }
  }
  function credentialStillPrivate(account: PasswordAccount): boolean {
    const live = reloadPasswordAccounts(accountsFile, true)?.get(account.username);
    return live?.bindingId === account.bindingId && live.initialPasswordRequired === account.initialPasswordRequired
      && credentialRevision(live) === credentialRevision(account);
  }
  function locked(username: string): boolean {
    const row = failures.get(username);
    if (!row || row.expiresAt <= Date.now()) { failures.delete(username); return false; }
    return row.count >= FAIL_LIMIT;
  }
  function recordFailure(username: string): void {
    const now = Date.now();
    const previous = failures.get(username);
    if (previous && previous.expiresAt > now && previous.count >= FAIL_LIMIT) return;
    if (failures.size >= MAX_TRACKED_FAILURES && !previous) {
      const oldest = failures.keys().next().value;
      if (oldest !== undefined) failures.delete(oldest);
    }
    failures.set(username, { count: previous && previous.expiresAt > now ? previous.count + 1 : 1, expiresAt: now + LOCK_MS });
  }
  function issueCode(account: PasswordAccount): string {
    const now = performance.now();
    for (const [code, row] of codes) {
      if (row.expiresAt > now) break;
      codes.delete(code);
    }
    const code = randomBytes(32).toString('hex');
    codes.set(code, {
      username: account.username, bindingId: account.bindingId,
      revision: credentialRevision(account), expiresAt: now + CODE_TTL_MS,
    });
    return code;
  }

  async function login(fields: object, response: ServerResponse): Promise<void> {
    const username: unknown = Reflect.get(fields, 'username');
    const password: unknown = Reflect.get(fields, 'password');
    if (typeof username !== 'string' || typeof password !== 'string') {
      sendIdentityResponse(response, 400, { error: isFixture ? 'invalid_request' : 'invalid' }); return;
    }
    const invalid = { error: isFixture ? 'invalid_credentials' : 'invalid' };
    if (locked(username)) { sendIdentityResponse(response, 401, invalid); return; }
    const accounts = reloadPasswordAccounts(accountsFile, pilot);
    if (!accounts) { sendIdentityResponse(response, 503, { error: 'accounts_unavailable' }); return; }
    const account = accounts.get(username);
    if (!account || !hasAccountBinding(account)) { sendIdentityResponse(response, 401, invalid); return; }
    if (!passwordMatches(account, password)) {
      recordFailure(username);
      sendIdentityResponse(response, 401, invalid); return;
    }
    if (!(await allowBinding(account.bindingId))) { sendIdentityResponse(response, 401, invalid); return; }
    if (pilot && !credentialStillPrivate(account)) {
      sendIdentityResponse(response, 503, { error: 'accounts_unavailable' }); return;
    }
    failures.delete(username);
    if (account.initialPasswordRequired) {
      sendIdentityResponse(response, 409, { error: 'password_change_required' }); return;
    }
    sendIdentityResponse(response, 200, { code: issueCode(account) });
  }

  async function firstChange(fields: object, response: ServerResponse): Promise<void> {
    const username: unknown = Reflect.get(fields, 'username');
    const currentPassword: unknown = Reflect.get(fields, 'currentPassword');
    const newPassword: unknown = Reflect.get(fields, 'newPassword');
    const invalid = { error: 'invalid' };
    const invalidNew = { error: 'invalid_new_password' };
    if (Object.keys(fields).length !== 3 || typeof username !== 'string' || typeof currentPassword !== 'string'
      || currentPassword.length < 1 || currentPassword.length > 256 || typeof newPassword !== 'string') {
      sendIdentityResponse(response, 400, invalid); return;
    }
    if (!isValidNewSeatPassword(newPassword) || newPassword === currentPassword) {
      sendIdentityResponse(response, 400, invalidNew); return;
    }
    const bindingId = seatBindingIdFor(username);
    if (!bindingId || locked(username)) {
      sendIdentityResponse(response, 401, invalid); return;
    }
    if (changes.has(username) || changes.size >= MAX_CONCURRENT_CHANGES) {
      sendIdentityResponse(response, 429, { error: 'busy' }); return;
    }
    const initial = pilot ? reloadPasswordAccounts(accountsFile, true) : undefined;
    if (initial === null) {
      sendIdentityResponse(response, 503, { error: 'accounts_unavailable' }); return;
    }
    const proof = initial?.get(username);
    changes.add(username);
    try {
      const result = await file.change({ kind: 'initial', username, currentPassword, newPassword,
        authorizeReplace: async replace => {
          // The writer has the file lock and has just rechecked the credential proof.
          if (!(await allowBinding(bindingId))) throw new BindingDenied();
          if (pilot && (!proof?.initialPasswordRequired || !credentialStillPrivate(proof))) {
            throw new Error('Pilot credential changed while authorizing');
          }
          await replace();
        },
      });
      if (result === 'changed') {
        failures.delete(username);
        sendIdentityResponse(response, 204, null); return;
      }
      if (result === 'invalid-new') { sendIdentityResponse(response, 400, invalidNew); return; }
      if (result === 'invalid-current') recordFailure(username);
      sendIdentityResponse(response, 401, invalid);
    } catch (error) {
      if (error instanceof BindingDenied) sendIdentityResponse(response, 401, invalid);
      else if (error instanceof SeatPasswordWriteUncertain) sendIdentityResponse(response, 503, { error: 'result_unknown' });
      else sendIdentityResponse(response, 503, { error: 'not_written' });
    } finally {
      changes.delete(username);
    }
  }

  async function exchange(fields: object, response: ServerResponse): Promise<void> {
    const code: unknown = Reflect.get(fields, 'code');
    const invalid = { error: isFixture ? 'unknown_subject' : 'invalid' };
    if (typeof code !== 'string') { sendIdentityResponse(response, isFixture ? 401 : 400, invalid); return; }
    // The browser fixture and local seed tooling use fixed subjects. Password
    // login only issues random codes, and seat IDs never enter this branch.
    if (isFixture && isSeededBindingId(code)) {
      sendIdentityResponse(response, 200, { provider: 'synthetic', binding_id: code }); return;
    }
    const row = codes.get(code);
    codes.delete(code);
    if (!row || row.expiresAt <= performance.now() || !(await allowBinding(row.bindingId))) {
      sendIdentityResponse(response, 401, invalid); return;
    }
    // Re-read after the asynchronous binding check so a reset during that check
    // cannot carry a password proof from the old revision into a new session.
    const live = reloadPasswordAccounts(accountsFile, pilot)?.get(row.username);
    if (!live || live.bindingId !== row.bindingId || live.initialPasswordRequired
      || credentialRevision(live) !== row.revision || row.expiresAt <= performance.now()) {
      sendIdentityResponse(response, 401, invalid); return;
    }
    sendIdentityResponse(response, 200, { provider: 'synthetic', binding_id: row.bindingId });
  }

  return (request: IncomingMessage, response: ServerResponse, url: URL): boolean => {
    if (request.method !== 'POST') return false;
    const route = url.pathname;
    const handler = route === '/password' ? login
      : route === '/exchange' ? exchange
      : route === '/password/first-change' && !url.search ? firstChange : null;
    if (!handler) return false;
    void readBody(request).then(body => {
      if (body === null) { sendIdentityResponse(response, 413, { error: 'too_large' }); return; }
      let fields: unknown;
      try { fields = JSON.parse(body); } catch {
        sendIdentityResponse(response, 400, { error: isFixture && route === '/password' ? 'invalid_json' : 'invalid' }); return;
      }
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        sendIdentityResponse(response, 400, { error: isFixture && route === '/password' ? 'invalid_request' : 'invalid' }); return;
      }
      return handler(fields, response).catch(error => {
        if (!(error instanceof BindingUnavailable)) throw error;
        sendIdentityResponse(response, 503, { error: 'accounts_unavailable' });
      });
    });
    return true;
  };
}
