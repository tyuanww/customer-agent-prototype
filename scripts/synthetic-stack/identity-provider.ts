/**
 * Loopback synthetic browser fixture and password identity. The fixed browser
 * subjects are only used by /authorize and the synthetic seed tooling. Password
 * login and seat activation are handled by the shared password routes.
 */
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isServicePort } from '../../packages/unified-contracts/src/runtime-ports.ts';
import { STACK_ROOT } from './profile.ts';
import { passwordBindingAllowedFromStack } from './seat-binding-lookup.ts';
import { isAdmittedHost, type PasswordBindingAllowed } from './identity-admission.ts';
import { createPasswordIdentityRoutes, sendIdentityResponse } from './password-identity-routes.ts';

export type { PasswordBindingAllowed };

const ACCOUNTS_FILE = path.join(STACK_ROOT, 'password-accounts.json');
const DEFAULT_BINDING = 'synthetic_agent';

export function createIdentityProvider(
  { port, accountsFile = ACCOUNTS_FILE, bindingAllowed, seatBindingEnabled }: Readonly<{
    port: number;
    accountsFile?: string;
    bindingAllowed?: PasswordBindingAllowed;
    seatBindingEnabled?: PasswordBindingAllowed;
  }>,
) {
  if (!isServicePort(port)) throw new Error('Invalid identity port');
  const passwordRoutes = createPasswordIdentityRoutes({
    accountsFile, bindingAllowed: bindingAllowed ?? seatBindingEnabled, mode: 'synthetic-fixture',
  });
  const server = createServer((request, response) => {
    // NOTE: `url` is built from a fixed loopback base, so `url.hostname` is always
    // '127.0.0.1' and can never reject anything. Admission must read the Host header.
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${String(port)}`);
    if (!isAdmittedHost(request.headers.host)) { sendIdentityResponse(response, 403, { error: 'loopback_only' }); return; }

    if (request.method === 'GET' && url.pathname === '/authorize') {
      const state = url.searchParams.get('state');
      const redirect = url.searchParams.get('redirect_uri');
      if (!state || !redirect) { sendIdentityResponse(response, 400, { error: 'invalid_request' }); return; }
      let target: URL;
      try { target = new URL(redirect); } catch { sendIdentityResponse(response, 400, { error: 'invalid_redirect' }); return; }
      if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1'
        || !isServicePort(Number(target.port)) || target.pathname !== '/v1/auth/callback') {
        sendIdentityResponse(response, 400, { error: 'invalid_redirect' }); return;
      }
      // The synthetic provider always grants the default subject; a test that
      // wants another seeded subject posts its binding id to /exchange directly.
      target.searchParams.set('state', state);
      target.searchParams.set('code', DEFAULT_BINDING);
      response.writeHead(302, { location: target.href, 'cache-control': 'no-store' });
      response.end();
      return;
    }

    if (passwordRoutes(request, response, url)) return;

    if (request.method === 'GET' && url.pathname === '/health') {
      sendIdentityResponse(response, 200, { status: 'ok', provider: 'synthetic' });
      return;
    }

    sendIdentityResponse(response, 404, { error: 'not_found' });
  });

  return Object.freeze({
    listen: () => new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${String(port)}`));
    }),
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  });
}

/** Entry point when spawned as a child process by the stack. */
export async function runIdentityProvider(port: number): Promise<void> {
  const provider = createIdentityProvider({ port, bindingAllowed: passwordBindingAllowedFromStack });
  const origin = await provider.listen();
  console.info(`[identity] listening at ${origin} provider=synthetic`);
  const stop = () => { void provider.close().then(() => { process.exitCode = 0; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// Spawned directly by stack.ts as `identity-provider.ts <port>`.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.argv[2]);
  if (!isServicePort(port)) {
    console.error('[identity] FAILED: invalid or reserved identity port');
    process.exitCode = 1;
  } else {
    void runIdentityProvider(port);
  }
}
