import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (event: { sender: unknown; senderFrame?: unknown }, payload?: unknown) => Promise<unknown>>();
  const loadURL = vi.fn(async (_url: string) => undefined);
  const webContents = {
    mainFrame: {},
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => 'http://127.0.0.1:5173/?role=login'),
    loadURL,
  };
  const windowInstance = {
    loadURL,
    show: vi.fn(),
    moveTop: vi.fn(),
    focus: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    once: vi.fn(),
    destroy: vi.fn(),
    isDestroyed: vi.fn(() => false),
    webContents,
    on: vi.fn(),
  };
  const getFocusedWindow = vi.fn((): unknown => null);
  const getAllWindows = vi.fn((): unknown[] => [windowInstance]);
  const BrowserWindow = Object.assign(vi.fn(function MockBrowserWindow() {
    return windowInstance;
  }), { getAllWindows, getFocusedWindow });
  return {
    handlers,
    loadURL,
    webContents,
    windowInstance,
    getAllWindows,
    getFocusedWindow,
    BrowserWindow,
    ipcMain: {
      removeHandler: vi.fn((channel: string) => { handlers.delete(channel); }),
      handle: vi.fn((channel: string, fn: (event: { sender: unknown; senderFrame?: unknown }, payload?: unknown) => Promise<unknown>) => {
        handlers.set(channel, fn);
      }),
    },
    session: {
      fromPartition: vi.fn(() => ({
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        webRequest: { onBeforeRequest: vi.fn() },
      })),
    },
    shell: { openExternal: vi.fn(async () => undefined) },
  };
});

vi.mock('electron', () => ({
  BrowserWindow: mocks.BrowserWindow,
  ipcMain: mocks.ipcMain,
  screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  session: mocks.session,
  shell: mocks.shell,
}));

vi.mock('../../src/main/overlay-renderer-loader', () => ({ loadRenderer: vi.fn() }));

import {
  allowedLoginUrl, createLoginWindow, followAllowedLoginRedirects, isChooserUrl,
  LOGIN_IDENTITY_TIMEOUT_MS,
} from '../../src/main/product-login-window';

const source = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/main/product-login-window.ts'),
  'utf8',
);

beforeEach(() => {
  mocks.handlers.clear();
  mocks.loadURL.mockClear();
  mocks.BrowserWindow.mockClear();
  mocks.windowInstance.destroy.mockClear();
  mocks.windowInstance.show.mockClear();
  mocks.windowInstance.moveTop.mockClear();
  mocks.windowInstance.focus.mockClear();
  mocks.windowInstance.setAlwaysOnTop.mockClear();
  mocks.windowInstance.once.mockReset();
  mocks.windowInstance.isDestroyed.mockReturnValue(false);
  mocks.webContents.on.mockClear();
  mocks.webContents.focus.mockClear();
  mocks.webContents.isDestroyed.mockReturnValue(false);
  mocks.getFocusedWindow.mockReset();
  mocks.getFocusedWindow.mockReturnValue(null);
  mocks.getAllWindows.mockReturnValue([mocks.windowInstance]);
  mocks.shell.openExternal.mockClear();
});

it('allows only configured authorization and callback routes, not arbitrary loopback targets', () => {
  const check = (url: string) => allowedLoginUrl(url, 'http://127.0.0.1:4201', 'http://127.0.0.1:4200');
  expect(check('http://127.0.0.1:4201/authorize?state=s')).toBe(true);
  expect(check('http://127.0.0.1:4200/v1/auth/callback?state=s&code=c')).toBe(true);
  expect(check('https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_aaaaaaaaaaaaaaaa')).toBe(true);
  expect(allowedLoginUrl(
    'https://agent-id.jianghua.site/authorize?state=s',
    'https://agent-id.jianghua.site',
    'https://agent-auth.jianghua.site',
  )).toBe(true);
  expect(allowedLoginUrl(
    'https://agent-auth.jianghua.site/v1/auth/callback?state=s&code=c',
    'https://agent-id.jianghua.site',
    'https://agent-auth.jianghua.site',
  )).toBe(true);
  const credentialUrl = new URL('http://127.0.0.1:4201/authorize');
  credentialUrl.username = 'synthetic'; credentialUrl.password = 'invalid';
  expect(check(credentialUrl.href)).toBe(false);
  for (const url of ['https://example.com', 'http://127.0.0.1:9999/authorize', 'http://127.0.0.1:4200/v1/auth/me', 'file:///tmp/token', 'https://accounts.feishu.cn/open-apis/authen/v1/index']) expect(check(url)).toBe(false);
});

it('allows packaged renderer html and hashed assets, not parent-relative files', () => {
  expect(isChooserUrl('file:///Users/app/out/renderer/index.html')).toBe(true);
  expect(isChooserUrl('file:///Users/app/out/renderer/assets/index-Bvsq1Vx8.js')).toBe(true);
  expect(isChooserUrl('file:///Users/app/out/renderer/assets/LoginApp-BzcsWSWI.js')).toBe(true);
  expect(isChooserUrl('file:///Users/app/out/renderer/assets/fox-head-DuCgrBSA.png')).toBe(true);
  expect(isChooserUrl('file:///Users/app/out/renderer/assets/js/index-Bvsq1Vx8.js')).toBe(true);
  expect(isChooserUrl('file:///tmp/app.asar/out/renderer/index.html')).toBe(true);
  expect(isChooserUrl('file:///tmp/app.asar/out/renderer/assets/index.js')).toBe(true);
  expect(isChooserUrl('file:///tmp/app.asar/renderer/index.html')).toBe(true);
  expect(isChooserUrl('file:///tmp/app.asar/renderer/assets/js/index.js')).toBe(true);
  expect(isChooserUrl('file:///Users/app/out/renderer/assets/%2e%2e%2fsecret.js')).toBe(false);
  expect(isChooserUrl('file:///tmp/token')).toBe(false);
  expect(isChooserUrl('file:///Users/app/out/main/index.js')).toBe(false);
  expect(isChooserUrl('http://127.0.0.1:5173/index.html')).toBe(false);
  expect(isChooserUrl('http://127.0.0.1:5173/index.html', 'http://127.0.0.1:5173')).toBe(true);
});

it('does not keep an in-window identity-provider navigation phase', () => {
  expect(source).not.toContain('isFeishuPage');
  expect(source).not.toContain("phase = 'provider'");
  expect(source).not.toContain('allowedProviderNavigation');
});

describe('createLoginWindow', () => {
  const authorize = 'http://127.0.0.1:4201/authorize?state=s';
  const event = { sender: mocks.webContents, senderFrame: mocks.webContents.mainFrame };

  function openWindow(host?: Parameters<typeof createLoginWindow>[3], authorizeLogin = async () => authorize) {
    const login = createLoginWindow(
      'http://127.0.0.1:4201',
      'http://127.0.0.1:4200',
      () => 'http://127.0.0.1:5173',
      host,
    );
    const operation = new AbortController();
    const opened = login.open(operation, authorizeLogin);
    return {
      operation,
      opened,
      choose: () => mocks.handlers.get('login-window:choose-feishu')!(event),
      submit: (payload: unknown) => mocks.handlers.get('login-window:submit-account')!(event, payload),
      changeInitial: (payload: unknown, sender = event) => mocks.handlers.get('login-window:change-initial-password')!(sender, payload),
      cancel: () => mocks.handlers.get('login-window:cancel')!(event),
    };
  }

  it.each([
    'https://example.com/authorize',
    'http://127.0.0.1:4200/v1/auth/me',
  ])('refuses to open an unapproved authorization URL: %s', async (url) => {
    const openExternal = vi.fn(async () => undefined);
    const authorizeLogin = vi.fn(async () => url);
    const { choose, opened, cancel } = openWindow({ openExternal }, authorizeLogin);
    const closed = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(authorizeLogin).not.toHaveBeenCalled();
    expect(await choose()).toEqual({ ok: false, code: 'FAILED' });
    expect(openExternal).not.toHaveBeenCalled();
    await cancel();
    await closed;
  });

  it('refuses Feishu before authorization in an account-only window', async () => {
    const authorizeLogin = vi.fn(async () => authorize);
    const { choose, opened, cancel } = openWindow({ loginMode: 'account' }, authorizeLogin);
    const closed = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await choose()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(authorizeLogin).not.toHaveBeenCalled();
    expect(mocks.shell.openExternal).not.toHaveBeenCalled();
    expect(mocks.loadURL.mock.calls[0]?.[0]).toContain('loginMode=account');
    await cancel();
    await closed;
  });

  it('opens Feishu in the system browser and never loads the provider in the chooser window', async () => {
    const openExternal = vi.fn(async () => undefined);
    const { opened, choose } = openWindow({ openExternal });
    expect(await choose()).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith(authorize);
    expect(mocks.windowInstance.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
    expect(JSON.stringify(mocks.loadURL.mock.calls)).not.toContain('/authorize');
    expect(JSON.stringify(mocks.loadURL.mock.calls)).not.toContain('/v1/auth/callback');
    await opened;
    expect(mocks.windowInstance.destroy).not.toHaveBeenCalled();
  });

  it('returns UNAVAILABLE when the system browser cannot open, without loading a provider URL', async () => {
    const openExternal = vi.fn(async () => { throw new Error('blocked'); });
    const { choose } = openWindow({ openExternal });
    expect(await choose()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(JSON.stringify(mocks.loadURL.mock.calls)).not.toContain('/authorize');
  });

  it('lets Feishu retry when opening the browser stalls and ignores the old launch result', async () => {
    vi.useFakeTimers();
    let finishFirst = () => {};
    let finishRetry = () => {};
    try {
      const retryUrl = authorize + '-retry';
      const openExternal = vi.fn(async () => {})
        .mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve; }))
        .mockImplementationOnce(() => new Promise<void>(resolve => { finishRetry = resolve; }));
      const authorizeLogin = vi.fn(async () => retryUrl).mockResolvedValueOnce(authorize);
      const { opened, choose, cancel } = openWindow({ openExternal }, authorizeLogin);
      const handedOff = vi.fn();
      void opened.then(handedOff);
      const firstResult = vi.fn();
      void choose().then(firstResult);
      await vi.advanceTimersByTimeAsync(0);
      expect(openExternal).toHaveBeenCalledWith(authorize);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(firstResult).toHaveBeenCalledWith({ ok: false, code: 'UNAVAILABLE' });
      expect(handedOff).not.toHaveBeenCalled();

      const retry = choose();
      await vi.advanceTimersByTimeAsync(0);
      expect(openExternal.mock.calls).toEqual([[authorize], [retryUrl]]);
      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
      expect(handedOff).not.toHaveBeenCalled();

      finishRetry();
      await expect(retry).resolves.toEqual({ ok: true });
      await opened;
      expect(handedOff).toHaveBeenCalledOnce();
      await cancel();
    } finally {
      finishFirst();
      finishRetry();
      vi.useRealTimers();
    }
  });

  it('ends the active exchange when the login renderer exits after browser handoff', async () => {
    const { operation, opened, choose } = openWindow();
    await expect(choose()).resolves.toEqual({ ok: true });
    await opened;
    const onRendererGone = mocks.webContents.on.mock.calls.find(([event]) => event === 'render-process-gone')?.[1];
    expect(onRendererGone).toBeTypeOf('function');
    onRendererGone?.({}, { reason: 'crashed' });
    expect(operation.signal.reason).toMatchObject({ code: 'UNAVAILABLE' });
    expect(mocks.windowInstance.destroy).toHaveBeenCalledOnce();
    expect(mocks.handlers.has('login-window:choose-feishu')).toBe(false);
  });

  it.each([' synthetic-password ', 'x'.repeat(256), 'old'])('passes unchanged supported and legacy passwords to the identity provider', async (password) => {
    const transport = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (String(input).endsWith('/password')) {
        expect(JSON.parse(String(init?.body))).toEqual({ username: 'synthetic_agent', password });
        return Response.json({ code: 'synthetic_agent' });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const { opened, submit } = openWindow({ fetch: transport });
    expect(await submit({ username: 'synthetic_agent', password })).toEqual({ ok: true });
    await opened;
  });

  it.each(['', 'x'.repeat(257)])('rejects an unsupported password before a network request', async password => {
    const transport = vi.fn();
    const { opened, submit, cancel } = openWindow({ fetch: transport });
    const cancelled = opened.catch(() => undefined);
    expect(await submit({ username: 'synthetic_agent', password })).toEqual({ ok: false, code: 'INVALID' });
    expect(transport).not.toHaveBeenCalled();
    await cancel();
    await cancelled;
  });

  it('submits the account form in-process and GETs the callback instead of navigating the chooser', async () => {
    const openExternal = vi.fn(async () => undefined);
    const transport = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input);
      if (init?.method === 'POST' && target.endsWith('/password')) return Response.json({ code: 'synthetic_agent' });
      if (target.includes('/v1/auth/callback')) return new Response('ok', { status: 200 });
      return new Response('missing', { status: 404 });
    }) as unknown as typeof fetch;
    const { opened, submit } = openWindow({ openExternal, fetch: transport });
    expect(await submit({ username: 'synthetic_agent', password: 'synthetic-password' })).toEqual({ ok: true });
    expect(openExternal).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: 'POST' }));
    expect(transport).toHaveBeenCalledWith(
      'http://127.0.0.1:4200/v1/auth/callback?state=s&code=synthetic_agent',
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
    expect(JSON.stringify(mocks.loadURL.mock.calls)).not.toContain('/v1/auth/callback');
    await opened;
  });

  it.each(['response', 'timeout'] as const)('ends the login attempt after a callback %s failure', async failure => {
    const transport = vi.fn(async (input: URL | RequestInfo) => {
      const target = String(input);
      if (target.endsWith('/password')) return Response.json({ code: 'synthetic_agent' });
      if (target.includes('/v1/auth/callback')) {
        if (failure === 'timeout') throw new Error('synthetic timeout');
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const { opened, submit } = openWindow({ fetch: transport });
    const rejection = expect(opened).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(await submit({ username: 'synthetic_agent', password: 'synthetic-password' })).toEqual({ ok: false, code: 'UNAVAILABLE' });
    await rejection;
    expect(mocks.windowInstance.destroy).toHaveBeenCalledOnce();
    expect(mocks.handlers.has('login-window:submit-account')).toBe(false);
  });

  it('does not send a callback when account verification completes after cancellation', async () => {
    let resolvePassword: (response: Response) => void = () => undefined;
    const password = new Promise<Response>(resolve => { resolvePassword = resolve; });
    const transport = vi.fn(async () => password) as unknown as typeof fetch;
    const { opened, submit, cancel } = openWindow({ fetch: transport });
    const rejection = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    const pending = submit({ username: 'synthetic_agent', password: 'synthetic-password' });
    await cancel();
    resolvePassword(Response.json({ code: 'synthetic_agent' }));
    expect(await pending).toEqual({ ok: false, code: 'CANCELLED' });
    expect(transport).toHaveBeenCalledTimes(1);
    await rejection;
  });

  it('aborts an in-flight callback and ignores its response after cancellation', async () => {
    let resolveCallback: (response: Response) => void = () => undefined;
    let callbackSignal: AbortSignal | null | undefined;
    const callback = new Promise<Response>(resolve => { resolveCallback = resolve; });
    const transport = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (String(input).endsWith('/password')) return Response.json({ code: 'synthetic_agent' });
      callbackSignal = init?.signal;
      return callback;
    }) as unknown as typeof fetch;
    const { opened, submit, cancel } = openWindow({ fetch: transport });
    const rejection = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    const pending = submit({ username: 'synthetic_agent', password: 'synthetic-password' });
    await vi.waitFor(() => expect(callbackSignal).toBeDefined());
    await cancel();
    resolveCallback(new Response('ok', { status: 200 }));
    expect(await pending).toEqual({ ok: false, code: 'CANCELLED' });
    expect(callbackSignal?.aborted).toBe(true);
    await rejection;
  });

  it('withholds callback until first change is confirmed and requires the login main frame', async () => {
    const calls: string[] = [];
    const temporary = ' synthetic-temporary ';
    const replacement = ' synthetic-new-pass ';
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === '/password') {
        const credentials: unknown = JSON.parse(String(init?.body));
        if (JSON.stringify(credentials) === JSON.stringify({ username: 'alice', password: temporary })) {
          return Response.json({ error: 'password_change_required' }, { status: 409 });
        }
        expect(credentials).toEqual({ username: 'alice', password: replacement });
        return Response.json({ code: 'permitted-login-code' });
      }
      if (url.pathname === '/password/first-change') {
        expect(JSON.parse(String(init?.body))).toEqual({ username: 'alice', currentPassword: temporary, newPassword: replacement });
        return new Response(null, { status: 204 });
      }
      expect(url.searchParams.get('code')).toBe('permitted-login-code');
      return new Response('ok');
    };
    const authorizeLogin = vi.fn(async () => authorize);
    const { opened, submit, changeInitial } = openWindow({ fetch: transport }, authorizeLogin);
    const change = { currentPassword: temporary, newPassword: replacement };
    expect(await changeInitial(change)).toEqual({ ok: false, code: 'INVALID' });
    expect(await submit({ username: 'alice', password: temporary })).toEqual({ ok: false, code: 'CHANGE_REQUIRED' });
    expect(await changeInitial(change, { sender: mocks.webContents, senderFrame: {} })).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await changeInitial({ ...change, username: 'bob' })).toEqual({ ok: false, code: 'INVALID_NEW' });
    expect(calls).toEqual(['/password']);
    expect(authorizeLogin).not.toHaveBeenCalled();
    expect(await changeInitial(change)).toEqual({ ok: true });
    await opened;
    expect(authorizeLogin).toHaveBeenCalledOnce();
    expect(calls).toEqual(['/password', '/password/first-change', '/password', '/v1/auth/callback']);
  });

  it.each(['response', 'timeout'] as const)('keeps confirmed first-change recovery through callback %s failure', async failure => {
    const calls: string[] = [];
    let changed = false;
    const transport: typeof fetch = async input => {
      const url = new URL(String(input));
      calls.push(url.pathname + url.search);
      if (url.pathname === '/password/first-change') {
        changed = true;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/password') return changed ? Response.json({ code: 'fresh-code' })
        : Response.json({ error: 'password_change_required' }, { status: 409 });
      if (url.searchParams.get('state') === 's') {
        if (failure === 'timeout') throw new Error('synthetic timeout');
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 200 });
    };
    const authorizeLogin = vi.fn(async () => 'http://127.0.0.1:4201/authorize?state=fresh').mockResolvedValueOnce(authorize);
    const { opened, submit, changeInitial } = openWindow({ fetch: transport }, authorizeLogin);
    const change = { currentPassword: 'temporary-password', newPassword: 'new-password' };
    await expect(submit({ username: 'alice', password: change.currentPassword })).resolves.toEqual({ ok: false, code: 'CHANGE_REQUIRED' });
    await expect(changeInitial(change)).resolves.toEqual({ ok: false, code: 'CHANGED_SIGN_IN_AGAIN' });
    expect(mocks.windowInstance.destroy).not.toHaveBeenCalled();
    await expect(submit({ username: 'alice', password: change.newPassword })).resolves.toEqual({ ok: true });
    const authenticated = await opened;
    expect(authenticated).toBeTypeOf('function');
    authenticated?.();
    expect(authorizeLogin).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([
      '/password', '/password/first-change', '/password', '/v1/auth/callback?state=s&code=fresh-code',
      '/password', '/v1/auth/callback?state=fresh&code=fresh-code',
    ]);
  });

  it('keeps the first change result after the window closes without cancelling or resending the write', async () => {
    let finishWrite!: (response: Response) => void;
    const write = new Promise<Response>(resolve => { finishWrite = resolve; });
    let writeSignal: AbortSignal | null | undefined;
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname === '/password/first-change') {
        writeSignal = init?.signal;
        return write;
      }
      return Response.json({ error: 'password_change_required' }, { status: 409 });
    });
    const login = createLoginWindow(
      'http://127.0.0.1:4201', 'http://127.0.0.1:4200', () => 'http://127.0.0.1:5173', { fetch: transport },
    );
    const operation = new AbortController();
    const opened = login.open(operation, async () => authorize);
    const closed = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    const change = { currentPassword: 'temporary-password', newPassword: 'new-password' };
    await mocks.handlers.get('login-window:submit-account')!(event, { username: 'alice', password: change.currentPassword });
    const changing = mocks.handlers.get('login-window:change-initial-password')!(event, change);
    operation.abort();
    expect(writeSignal?.aborted).toBe(false);
    await closed;
    finishWrite(new Response(null, { status: 204 }));
    await expect(changing).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(transport).toHaveBeenCalledTimes(2);

    const reopenedOperation = new AbortController();
    const reopened = login.open(reopenedOperation, async () => authorize);
    const reopenedClosed = expect(reopened).rejects.toMatchObject({ code: 'CANCELLED' });
    const target = new URL(mocks.loadURL.mock.lastCall?.[0] ?? 'http://127.0.0.1');
    expect(target.searchParams.get('passwordChange')).toBe('confirmed');
    expect(target.href).not.toContain('alice');
    expect(target.href).not.toContain(change.newPassword);
    reopenedOperation.abort();
    await reopenedClosed;
  });

  it('returns an unclear first-write outcome to ordinary login without another write', async () => {
    const calls: string[] = [];
    const transport: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === '/password') return Response.json({ error: 'password_change_required' }, { status: 409 });
      throw new Error('connection closed');
    };
    const { opened, submit, changeInitial, cancel } = openWindow({ fetch: transport });
    const cancelled = expect(opened).rejects.toMatchObject({ code: 'CANCELLED' });
    const change = { currentPassword: 'temporary-password', newPassword: 'new-password' };
    await submit({ username: 'alice', password: change.currentPassword });
    expect(await changeInitial(change)).toEqual({ ok: false, code: 'CHANGE_UNCERTAIN' });
    expect(await changeInitial(change)).toEqual({ ok: false, code: 'INVALID' });
    expect(calls).toEqual(['/password', '/password/first-change']);
    await cancel();
    await cancelled;
  });

  it('posts the account password to the HTTPS identity origin and callbacks the API origin', async () => {
    const identity = 'https://agent-id.jianghua.site';
    const api = 'https://agent-auth.jianghua.site';
    const openExternal = vi.fn(async () => undefined);
    const transport = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input);
      if (init?.method === 'POST' && target === `${identity}/password`) return Response.json({ code: 'synthetic_agent' });
      if (target.startsWith(`${api}/v1/auth/callback`)) return new Response('ok', { status: 200 });
      return new Response('missing', { status: 404 });
    });
    const login = createLoginWindow(identity, api, () => 'http://127.0.0.1:5173', {
      openExternal, fetch: transport as unknown as typeof fetch,
    });
    const opened = login.open(new AbortController(), async () => `${identity}/authorize?state=s`);
    const submit = mocks.handlers.get('login-window:submit-account')!;
    expect(await submit({ sender: mocks.webContents, senderFrame: mocks.webContents.mainFrame }, { username: 'synthetic_agent', password: 'synthetic-password' }))
      .toEqual({ ok: true });
    expect(openExternal).not.toHaveBeenCalled();
    const passwordCall = transport.mock.calls.find((call) => call[1]?.method === 'POST');
    expect(String(passwordCall?.[0])).toBe(`${identity}/password`);
    expect(passwordCall?.[1]).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(transport).toHaveBeenCalledWith(
      `${api}/v1/auth/callback?state=s&code=synthetic_agent`,
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
    expect(LOGIN_IDENTITY_TIMEOUT_MS).toBe(15_000);
    expect(JSON.stringify(mocks.loadURL.mock.calls)).not.toContain('/v1/auth/callback');
    await opened;
  });

  it('raises the login window above the floating query panel and returns focus on close', async () => {
    const previousContents = { isDestroyed: vi.fn(() => false), focus: vi.fn() };
    const previous = {
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isAlwaysOnTop: vi.fn(() => true),
      webContents: previousContents,
    };
    mocks.getFocusedWindow.mockReturnValue(previous);
    mocks.getAllWindows.mockReturnValue([previous, mocks.windowInstance]);
    const closed = new Map<string, () => void>();
    mocks.windowInstance.once.mockImplementation((event: string, handler: () => void) => {
      closed.set(event, handler);
    });
    const beforeShow = vi.fn();
    openWindow({ beforeShow });
    await vi.waitFor(() => expect(mocks.windowInstance.show).toHaveBeenCalledOnce());
    expect(beforeShow).toHaveBeenCalledWith(previous);
    expect(beforeShow).toHaveBeenCalledBefore(mocks.windowInstance.show);
    expect(mocks.BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({
      acceptFirstMouse: true, show: false, title: '登录',
    }));
    if (process.platform === 'darwin') {
      expect(mocks.windowInstance.setAlwaysOnTop).toHaveBeenCalledWith(true, 'modal-panel');
    } else {
      expect(mocks.windowInstance.setAlwaysOnTop).toHaveBeenCalledWith(true);
    }
    expect(mocks.windowInstance.moveTop).toHaveBeenCalledOnce();
    expect(mocks.windowInstance.focus).toHaveBeenCalledOnce();
    expect(mocks.webContents.focus).toHaveBeenCalledOnce();
    closed.get('closed')?.();
    expect(previous.focus).toHaveBeenCalledOnce();
    expect(previousContents.focus).toHaveBeenCalledOnce();
  });

  it('does not return focus to a hidden window when login closes', async () => {
    const previous = {
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isVisible: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), focus: vi.fn() },
    };
    mocks.getFocusedWindow.mockReturnValue(previous);
    const closed = new Map<string, () => void>();
    mocks.windowInstance.once.mockImplementation((event: string, handler: () => void) => {
      closed.set(event, handler);
    });
    openWindow();
    await vi.waitFor(() => expect(mocks.windowInstance.once).toHaveBeenCalledWith('closed', expect.any(Function)));
    closed.get('closed')?.();
    expect(previous.focus).not.toHaveBeenCalled();
  });

  it('aborts the login operation when cancelled after the browser opens', async () => {
    const openExternal = vi.fn(async () => undefined);
    const { operation, opened, choose, cancel } = openWindow({ openExternal });
    expect(await choose()).toEqual({ ok: true });
    await opened;
    expect(operation.signal.aborted).toBe(false);
    await cancel();
    expect(operation.signal.aborted).toBe(true);
  });
});

describe('followAllowedLoginRedirects', () => {
  const authorize = 'http://127.0.0.1:4201/authorize?state=s';
  const callback = 'http://127.0.0.1:4200/v1/auth/callback?state=s&code=c';

  it('follows one allowlisted redirect and refuses any other Location', async () => {
    const transport = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input);
      if (target === authorize && init?.redirect === 'manual') {
        return new Response(null, { status: 302, headers: { location: callback } });
      }
      if (target === callback) return new Response('ok', { status: 200 });
      return new Response('blocked', { status: 500 });
    }) as unknown as typeof fetch;
    await followAllowedLoginRedirects('http://127.0.0.1:4201', 'http://127.0.0.1:4200', transport)(authorize);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenNthCalledWith(1, authorize, expect.objectContaining({ redirect: 'manual' }));
    expect(transport).toHaveBeenNthCalledWith(2, callback, expect.objectContaining({ redirect: 'error' }));

    const evil = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://example.com/steal' } })) as unknown as typeof fetch;
    await expect(followAllowedLoginRedirects('http://127.0.0.1:4201', 'http://127.0.0.1:4200', evil)(authorize))
      .rejects.toThrow('unavailable');
    expect(evil).toHaveBeenCalledTimes(1);
  });
});
