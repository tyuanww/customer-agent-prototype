/**
 * Product-owned password identity (scheme C). Loopback sockets only.
 *
 * Admission is by Host header, not by source address: a same-machine cloudflared
 * ingress connects from 127.0.0.1, so an address check would let a public Host
 * through. Accounts come from STACK_ROOT/password-accounts.json; there is no
 * generated fallback password, and a missing file fails the process.
 *
 * POST /password {username, password} -> {code} (one-time, 2 min) or 409 change required
 * POST /password/first-change {username, currentPassword, newPassword} -> 204
 * POST /exchange {code}               -> {provider:'synthetic', binding_id}
 * GET  /health
 */
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STACK_ROOT } from './profile.ts';
import { isAdmittedHost, type PasswordBindingAllowed } from './identity-admission.ts';
import { passwordBindingAllowedFromStack } from './seat-binding-lookup.ts';
import { createPasswordIdentityRoutes, sendIdentityResponse } from './password-identity-routes.ts';

const ACCOUNTS_FILE = path.join(STACK_ROOT, 'password-accounts.json');

export function createPasswordIdentityServer(
  { port, accountsFile = ACCOUNTS_FILE, bindingAllowed, seatBindingEnabled }: Readonly<{
    port: number;
    accountsFile?: string;
    bindingAllowed?: PasswordBindingAllowed;
    seatBindingEnabled?: PasswordBindingAllowed;
  }>,
) {
  const passwordRoutes = createPasswordIdentityRoutes({
    accountsFile, bindingAllowed: bindingAllowed ?? seatBindingEnabled, mode: 'product-password',
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${String(port)}`);
    // Host decides. The source address is kept only as a secondary signal: behind the
    // tunnel it is always 127.0.0.1 and therefore proves nothing on its own.
    const remote = request.socket.remoteAddress;
    const fromLoopbackAddress = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!fromLoopbackAddress || !isAdmittedHost(request.headers.host)) {
      sendIdentityResponse(response, 403, { error: 'loopback_only' }); return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      sendIdentityResponse(response, 200, { ok: true, kind: 'password' }); return;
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
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    console.error('[password-identity] FAILED: a loopback port 1024..65535 is required');
    process.exitCode = 1;
  } else {
    void createPasswordIdentityServer({ port, bindingAllowed: passwordBindingAllowedFromStack }).listen().then(() => {
      console.info(`[password-identity] listening at http://127.0.0.1:${String(port)}`);
    });
  }
}
