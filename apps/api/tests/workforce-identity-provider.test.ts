import { describe, expect, it, vi } from 'vitest';
import { FEISHU_AUTHORIZE_URL } from '../src/feishu-identity-provider.js';
import { createWorkforceIdentityProvider } from '../src/workforce-identity-provider.js';

describe('workforce identity provider', () => {
  it('uses Feishu for authorize_url and the password server for one-time codes', async () => {
    const local = 'http://127.0.0.1:43101';
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ provider: 'synthetic', binding_id: 'synthetic_agent' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchImpl);
    const provider = createWorkforceIdentityProvider(
      {
        clientId: 'cli_aaaaaaaaaaaaaaaa',
        clientSecret: 'test-feishu-secret-material-0001',
        redirectUri: 'https://oauth.test.invalid/v1/auth/callback',
      },
      local,
      'http://127.0.0.1:43100/v1/auth/callback',
    );
    try {
      const authorize = new URL(provider.authorizeUrl('state-1'));
      expect(`${authorize.origin}${authorize.pathname}`).toBe(FEISHU_AUTHORIZE_URL);
      expect(await provider.exchange('one-time-code')).toBe('synthetic_agent');
      await expect(provider.exchange('another-code')).rejects.toMatchObject({ reason: 'DEPENDENCY_UNAVAILABLE' });
      const exchange = `${local}/exchange`;
      expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([exchange, exchange]);
    } finally {
      provider.close();
      vi.unstubAllGlobals();
    }
  });
});
