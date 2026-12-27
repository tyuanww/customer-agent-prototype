import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isServicePort } from '../../packages/unified-contracts/src/runtime-ports.ts';
import { readProfile, STACK_ROOT } from './profile.ts';
import { isAdmittedHost, type PasswordBindingAllowed } from './identity-admission.ts';
import { anyPasswordBindingAllowed, passwordBindingAllowedFromStack, passwordDatabase } from './seat-binding-lookup.ts';
import { createPasswordIdentityRoutes, requirePilotAccounts, sendIdentityResponse } from './password-identity-routes.ts';

const ACCOUNTS_FILE = path.join(STACK_ROOT, 'password-accounts.json');

export function createPasswordIdentityServer(
  { port, accountsFile = ACCOUNTS_FILE, bindingAllowed, seatBindingEnabled, registeredOnly, target }: Readonly<{
    port: number;
    registeredOnly?: boolean;
    target?: string;
    accountsFile?: string;
    bindingAllowed?: PasswordBindingAllowed;
    seatBindingEnabled?: PasswordBindingAllowed;
  }>,
) {
  if (port !== 0 && !isServicePort(port)) throw new Error('Invalid identity port');
  const hostEnvironment = registeredOnly && process.platform === 'darwin' ? {} : process.env;
  const passwordRoutes = createPasswordIdentityRoutes({
    accountsFile, bindingAllowed: bindingAllowed ?? seatBindingEnabled,
    mode: registeredOnly ? 'registered-password' : 'product-password',
  });
  let pending: Promise<boolean> | undefined;
  async function ready() {
    try { return await anyPasswordBindingAllowed(requirePilotAccounts(accountsFile), target); }
    catch { return false; }
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${String(port)}`);
    // Host decides. The source address is kept only as a secondary signal: behind the
    // tunnel it is always 127.0.0.1 and therefore proves nothing on its own.
    const remote = request.socket.remoteAddress;
    const fromLoopbackAddress = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!fromLoopbackAddress || !isAdmittedHost(request.headers.host, hostEnvironment)) {
      sendIdentityResponse(response, 403, { error: 'loopback_only' }); return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      sendIdentityResponse(response, 200, { ok: true, kind: 'password' }); return;
    }
    if (registeredOnly && target && process.platform === 'darwin' && request.method === 'GET' && request.url === '/ready') {
      pending ??= ready().finally(() => { pending = undefined; });
      void pending.then(ok => sendIdentityResponse(response, ok ? 204 : 503, null));
      return;
    }
    if (passwordRoutes(request, response, url)) return;
    sendIdentityResponse(response, 404, { error: 'not_found' });
  });
  return {
    listen: () => new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('password identity did not bind a TCP listener'));
          return;
        }
        resolve(`http://127.0.0.1:${String(address.port)}`);
      });
    }),
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve(); });
    }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // Put the policy before the port so an older runtime fails its numeric port check.
  const registeredOnly = process.argv[2] === '--registered-only';
  const target = registeredOnly ? process.argv[3] : undefined;
  const port = Number(process.argv[registeredOnly ? 4 : 2]);
  if (!isServicePort(port)) {
    console.error('[password-identity] FAILED: invalid or reserved identity port');
    process.exitCode = 1;
  } else {
    if (registeredOnly) {
      const profile = readProfile();
      if (!profile || profile.identityPort !== port || profile.environment === 'production'
        || profile.databaseName !== passwordDatabase(target)) {
        throw new Error('Password identity must match the test stack');
      }
    }
    const bindingAllowed = (id: string) => passwordBindingAllowedFromStack(id, target);
    void createPasswordIdentityServer({ port, registeredOnly, bindingAllowed, ...(target && { target }) }).listen().then(() => {
      console.info(`[password-identity] listening at http://127.0.0.1:${String(port)}`);
    });
  }
}
