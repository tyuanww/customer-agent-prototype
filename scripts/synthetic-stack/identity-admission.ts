/** Both listeners require an admitted Host even on loopback (a local proxy can forward public traffic). */
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { passwordAccountsForLogin, type PasswordAccount } from '../../apps/api/src/content-intake/seat-password-file.ts';
export { isSeatBindingId, seatBindingIdFor, type PasswordAccount } from '../../apps/api/src/content-intake/seat-password-file.ts';

/** Loopback hostnames a request may legitimately carry. */
const LOOPBACK_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ALLOWED_HOSTS_ENV = 'CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS';

/**
 * Environment for the password identity child. The parent may name one extra
 * Host, such as the public identity origin the desktop posts to. The child
 * does not inherit the parent environment, so an unset copy leaves that Host
 * rejected and the desktop shows account login as unavailable.
 */
export function identityProcessEnvironment(
  parent: NodeJS.ProcessEnv,
  stackRoot: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: parent.PATH,
    CUSTOMER_AGENT_STACK_ROOT: stackRoot,
  };
  const allowed = parent.CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS;
  if (typeof allowed === 'string' && allowed.trim().length > 0) {
    environment.CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS = allowed;
  }
  return environment;
}

export function allowedIdentityHostnames(environment: NodeJS.ProcessEnv = process.env): readonly string[] {
  const configured = (environment[ALLOWED_HOSTS_ENV] ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return Object.freeze([...LOOPBACK_HOSTNAMES, ...configured]);
}

/** Strips an optional port and lowercases, so `127.0.0.1:43101` and `[::1]:43101` both parse. */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (typeof hostHeader !== 'string') return null;
  const value = hostHeader.trim().toLowerCase();
  if (value.length === 0) return null;
  // Bracketed IPv6: [::1]:43101 -> [::1]
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    return close === -1 ? null : value.slice(0, close + 1);
  }
  const colon = value.indexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * True only when the request's Host names a permitted loopback (or explicitly added)
 * hostname. A request with no Host header is rejected: HTTP/1.1 requires one, and
 * guessing in its absence is exactly the mistake this replaces.
 */
export function isAdmittedHost(
  hostHeader: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const hostname = hostnameOf(hostHeader);
  if (hostname === null) return false;
  return allowedIdentityHostnames(environment).includes(hostname);
}

// Check the opened file, not a path that can change between stat and read.
function privateAccounts(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error('Expected a private account file');
    }
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function loadPasswordAccounts(file: string, privateFile = false): Map<string, PasswordAccount> {
  if (!existsSync(file)) throw new Error('identity accounts file is missing');
  let raw: unknown;
  try {
    raw = JSON.parse(privateFile ? privateAccounts(file) : readFileSync(file, 'utf8'));
  } catch {
    // JSON parser errors may include account fields.
    throw new Error('identity accounts file is unreadable or invalid');
  }
  const accounts = passwordAccountsForLogin(raw);
  if (!accounts.size) throw new Error('identity accounts file contains no usable account');
  return accounts;
}

export function reloadPasswordAccounts(file: string, privateFile = false): Map<string, PasswordAccount> | null {
  try { return loadPasswordAccounts(file, privateFile); }
  catch { return null; } // Never reuse a stale credential.
}

/** scrypt + constant-time compare. Never compares the submitted password as text. */
export function passwordMatches(account: PasswordAccount, password: string): boolean {
  const actual = scryptSync(password, account.salt, 64);
  const expected = Buffer.from(account.hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** False denies the binding. Rejection means the check is unavailable. */
export type PasswordBindingAllowed = (bindingId: string) => Promise<boolean>;
export type SeatBindingEnabled = PasswordBindingAllowed;

/** Builds one account row for a given password. Used by the setup command and tests. */
export function buildAccount(username: string, bindingId: string, password: string): PasswordAccount {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return Object.freeze({ username, bindingId, salt, hash });
}
