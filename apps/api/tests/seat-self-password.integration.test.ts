import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseContractSchema } from '@customer-agent/contracts';
import { createPasswordIdentityServer } from '../../../scripts/synthetic-stack/password-identity-server.ts';
import { createIntakeSyntheticHost } from './support/intake-synthetic-host.ts';

const PATH = '/v1/intake/seat-self/password';
const HEADER = 'x-seat-self-password-operation';
const JSON_HEADERS = { 'content-type': 'application/json' };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Missing synthetic identity port');
  return address.port;
}

describe.skipIf(process.env.CUSTOMER_AGENT_API_PG15_INTEGRATION !== '1')('seat self password over the real product session', () => {
  it('changes only the authenticated configured seat, preserves grants, and confirms only the current original receipt', async () => {
    const username = 'me';
    const otherUsername = 'other-seat';
    const temporary = ' synthetic-temporary ';
    const original = ' synthetic-original ';
    const next = ' synthetic-new-password ';
    const adminReset = 'synthetic-admin-reset';
    let bindingAllowed: (binding: string) => Promise<boolean> = async () => false;
    let grants: () => Promise<unknown> = async () => { throw new Error('Missing fixture database'); };
    let corruptSubject: (hash: string) => Promise<void> = async () => { throw new Error('Missing fixture database'); };
    let waitForReplace = false;
    let lockChecks = 0;
    let replacementWaiting: () => void = () => undefined;
    let resumeReplacement: () => void = () => undefined;
    const atReplacement = new Promise<void>(resolve => { replacementWaiting = resolve; });
    const replacementGate = new Promise<void>(resolve => { resumeReplacement = resolve; });
    const host = await createIntakeSyntheticHost({ prepareCandidate: false, profile: 'purpose-runtime',
      configureDatabase: async client => {
        bindingAllowed = async binding => {
          const result = await client.query<{ allowed: boolean }>(
            'SELECT content_intake.password_login_allowed($1) AS allowed', [binding]);
          return result.rows[0]?.allowed === true;
        };
        grants = async () => (await client.query('SELECT * FROM content_intake.grants ORDER BY grant_id')).rows;
        corruptSubject = async hash => {
          await client.query('UPDATE backend_identity.subject_bindings SET subject_hash=$1 WHERE binding_id=$2',
            [hash, `synthetic_seat_${username}`]);
        };
      },
      wrapBusinessPool: pool => ({ connect: async () => {
        const client = await pool.connect();
        return new Proxy(client, { get(target, key) {
          if (key === 'query') return async (sql: string, values?: unknown[]) => {
            if (waitForReplace && sql.startsWith('SELECT intake_runtime.lock_product_session') && ++lockChecks === 2) {
              replacementWaiting();
              await replacementGate;
            }
            return target.query(sql, values);
          };
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      } }),
    });
    let closeIdentity: (() => Promise<void>) | undefined;
    try {
      const administrator = 'roster-review-only';
      for (const login of [username, otherUsername]) {
        const created = await host.requestAs(administrator, '/v1/intake/seats', {
          method: 'POST', headers: JSON_HEADERS,
          body: JSON.stringify({ displayName: `合成坐席 ${login}`, username: login, password: temporary, post: '客服' }),
        });
        expect(created.status, await created.text()).toBe(200);
      }

      const identity = createPasswordIdentityServer({ port: await freePort(), accountsFile: host.seatPasswordAccountsFile, bindingAllowed });
      closeIdentity = () => identity.close();
      host.useSeatPasswordIdentity(await identity.listen());
      const login = (name: string, password: string) => fetch(`${host.identityOrigin}/password`, {
        method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username: name, password }),
      });
      async function session(name: string, password: string) {
        const verifier = randomBytes(32).toString('base64url');
        const start = await fetch(`${host.apiOrigin}/v1/auth/login-requests`, {
          method: 'POST', headers: JSON_HEADERS,
          body: JSON.stringify({ client_challenge: createHash('sha256').update(verifier).digest('base64url'), challenge_method: 'S256' }),
        });
        const created = parseContractSchema('LoginCreated', await start.json());
        const passwordReply = await login(name, password);
        expect(passwordReply.status).toBe(200);
        const passwordResult: unknown = await passwordReply.json();
        const code = passwordResult && typeof passwordResult === 'object' && 'code' in passwordResult ? passwordResult.code : null;
        if (typeof code !== 'string') throw new Error('Missing synthetic credential code');
        const callback = new URL('/v1/auth/callback', host.apiOrigin);
        callback.searchParams.set('state', new URL(created.authorize_url).searchParams.get('state')!);
        callback.searchParams.set('code', code);
        expect((await fetch(callback, { redirect: 'error' })).status).toBe(200);
        const exchanged = await fetch(`${host.apiOrigin}/v1/auth/login-requests/${created.login_id}/exchange`, {
          method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ client_verifier: verifier }),
        });
        const token = parseContractSchema('LoginSession', await exchanged.json()).access_token;
        return (route: string, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          headers.set('authorization', `Bearer ${token}`);
          return fetch(`${host.apiOrigin}${route}`, { ...init, headers });
        };
      }
      const firstChange = (name: string, currentPassword: string, newPassword: string) => fetch(`${host.identityOrigin}/password/first-change`, {
        method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username: name, currentPassword, newPassword }),
      });
      const beforeFirstChange = await grants();
      expect((await login('missing-fixture-seat', temporary)).status).toBe(401);
      expect((await login(username, original)).status).toBe(401);
      for (const name of [username, otherUsername]) {
        const unactivated = await login(name, temporary);
        expect(unactivated.status).toBe(409);
        expect(await unactivated.json()).toEqual({ error: 'password_change_required' });
        expect((await firstChange(name, 'synthetic-wrong-password', original)).status).toBe(401);
        const changed = await firstChange(name, temporary, original);
        expect(changed.status).toBe(204);
        expect(await changed.text()).toBe('');
        expect((await firstChange(name, original, temporary)).status).toBe(401);
        expect((await login(name, temporary)).status).toBe(401);
      }
      expect(await grants()).toEqual(beforeFirstChange);
      const asSeat = await session(username, original);
      const asOther = await session(otherUsername, original);
      const changeRequest = (id: string, body: Record<string, unknown>) => ({
        method: 'POST', headers: { ...JSON_HEADERS, [HEADER]: id }, body: JSON.stringify(body),
      });
      const id = randomUUID();
      const change = (currentPassword: string) => asSeat(PATH, changeRequest(id, { currentPassword, newPassword: next }));
      const receipt = (operation: string) => asSeat(`${PATH}/receipt`, { headers: { [HEADER]: operation } });
      const before = await grants();

      expect((await fetch(`${host.apiOrigin}${PATH}`)).status).toBe(401);
      expect(await (await asSeat(PATH)).json()).toEqual({ available: true });
      expect((await asSeat('/v1/intake/seats')).status).toBe(403);
      expect(await (await host.requestAs(administrator, PATH)).json()).toEqual({ available: false });
      expect((await host.requestAs(administrator, PATH, changeRequest(id, { currentPassword: original, newPassword: next }))).status).toBe(403);
      for (const field of ['username', 'subject', 'actor', 'binding', 'operationId', 'url']) {
        expect((await asSeat(PATH, changeRequest(id, { currentPassword: original, newPassword: next, [field]: 'other-seat' }))).status).toBe(400);
      }
      expect((await asSeat(`${PATH}?username=other-seat`, changeRequest(id, { currentPassword: original, newPassword: next }))).status).toBe(400);
      expect((await asSeat(PATH, changeRequest('invalid', { currentPassword: original, newPassword: next }))).status).toBe(400);
      const wrong = await change('wrong-synthetic-password');
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ error: { details: { reason: 'SEAT_SELF_CURRENT_PASSWORD_INVALID' } } });
      expect(await (await receipt(id)).json()).toEqual({ status: 'unknown' });
      const changed = await change(original);
      expect(changed.status, JSON.stringify(await changed.clone().json())).toBe(200);
      expect(await changed.json()).toEqual({ status: 'changed' });
      expect(await (await receipt(id)).json()).toEqual({ status: 'confirmed' });
      expect(await (await receipt(randomUUID())).json()).toEqual({ status: 'unknown' });
      expect(await (await asOther(`${PATH}/receipt`, { headers: { [HEADER]: id } })).json()).toEqual({ status: 'unknown' });
      expect((await login(username, original)).status).toBe(401);
      await session(username, next);
      expect((await login(otherUsername, original)).status).toBe(200);
      const data = readFileSync(host.seatPasswordAccountsFile, 'utf8');
      expect(data).not.toContain(original);
      expect(data).not.toContain(next);

      // This must remain the legacy admin route, even for a login named "me".
      const reset = await host.requestAs(administrator, '/v1/intake/seats/me/password', {
        method: 'POST', headers: { ...JSON_HEADERS, 'x-seat-reset-operation': id },
        body: JSON.stringify({ password: adminReset }),
      });
      expect(reset.status).toBe(200);
      expect(await reset.json()).toEqual({ reset: { username: 'me' } });
      expect(await (await receipt(id)).json()).toEqual({ status: 'unknown' });
      expect((await login(username, next)).status).toBe(401);
      expect((await login(username, adminReset)).status).toBe(200);
      expect(await grants()).toEqual(before);

      await corruptSubject('ab'.repeat(32));
      expect(await (await asSeat(PATH)).json()).toEqual({ available: false });
      expect((await change(adminReset)).status).toBe(403);
      await corruptSubject(createHash('sha256').update('synthetic_seat_me').digest('hex'));
      for (let i = 0; i < 5; i++) {
        expect((await asOther(PATH, changeRequest(randomUUID(), { currentPassword: 'wrong-password', newPassword: next }))).status).toBe(400);
      }
      expect((await asOther(PATH, changeRequest(randomUUID(), { currentPassword: original, newPassword: next }))).status).toBe(429);

      const beforeDisable = readFileSync(host.seatPasswordAccountsFile, 'utf8');
      waitForReplace = true;
      const lateChange = change(adminReset);
      await Promise.race([atReplacement, lateChange.then(response => {
        throw new Error(`Change returned ${response.status} before its credential write check`);
      })]);
      expect((await host.requestAs(administrator, '/v1/intake/seats/me', { method: 'DELETE' })).status).toBe(200);
      resumeReplacement();
      expect((await lateChange).status).toBe(403);
      expect(readFileSync(host.seatPasswordAccountsFile, 'utf8')).toBe(beforeDisable);
      expect((await change(adminReset)).status).toBe(401);
      expect((await login(username, adminReset)).status).toBe(401);
      expect((await login(otherUsername, original)).status).toBe(200);
    } finally {
      resumeReplacement();
      await closeIdentity?.();
      await host.close();
    }
  }, 120_000);
});
