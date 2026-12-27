import { createServer, type RequestListener } from 'node:http';
import { randomInt } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BaseWindow, MessageBoxOptions } from 'electron';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { closeOwnedElectron } from '../support/owned-electron';

const root = fileURLToPath(new URL('../..', import.meta.url));

function savedSessionFile(directory: string): string {
  const files = readdirSync(directory).filter(file => /^product-session\.[a-f0-9]{16}\.enc$/u.test(file));
  expect(files).toHaveLength(1);
  return path.join(directory, files[0]);
}

interface WireOptions { pausePassword?: boolean; holdExchange?: boolean }

function listenProductWire(options: WireOptions) {
  const token = 's'.repeat(43);
  const offlineLease = () => ({ token: `osl_${'c'.repeat(64)}`, expires_at: new Date(Date.now() + 600_000).toISOString(), release_id: 'rel-synthetic-001', source_binding_hash: 'b'.repeat(64) });
  const state = { authorized: false, revoked: false, passwordReceived: false, loginRequests: 0, callbacks: 0, pendingExchanges: 0,
    legacyRequests: [] as string[] };
  let releasePassword: () => void = () => undefined;
  let apiOrigin = '';
  let identityOrigin = '';
  const handler: RequestListener = (req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    if (/^\/v1\/(announce|search|events|inaccuracy-reports)(\/|$)/u.test(url.pathname)) state.legacyRequests.push(url.pathname);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/auth/login-requests') {
      state.loginRequests += 1;
      res.statusCode = 201; res.end(JSON.stringify({ login_id: `login_${'l'.repeat(43)}`, authorize_url: `${identityOrigin}/authorize?state=s`, expires_at: new Date(Date.now() + 300_000).toISOString() }));
    } else if (url.pathname === '/authorize') {
      res.writeHead(302, { location: `${apiOrigin}/v1/auth/callback?state=s&code=c` }); res.end();
    } else if (url.pathname === '/password') {
      let body = ''; req.on('data', (chunk) => { body += String(chunk); }); req.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(body);
          const username = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'username') : undefined;
          const password = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'password') : undefined;
          if (username === 'synthetic_agent' && password === 'synthetic-password') {
            state.passwordReceived = true;
            if (options.pausePassword) releasePassword = () => { res.end(JSON.stringify({ code: 'synthetic_agent' })); };
            else res.end(JSON.stringify({ code: 'synthetic_agent' }));
            return;
          }
        } catch { /* invalid JSON is an invalid credential */ }
        res.statusCode = 401; res.end(JSON.stringify({ error: 'invalid_credentials' }));
      });
    } else if (url.pathname === '/v1/auth/callback') {
      state.callbacks += 1;
      state.authorized = true; res.setHeader('content-type', 'text/html'); res.end('<p>合成登录完成</p>');
    } else if (url.pathname.endsWith('/exchange')) {
      const ready = state.authorized && !options.holdExchange;
      if (!ready) state.pendingExchanges += 1;
      res.statusCode = ready ? 200 : 202;
      res.end(JSON.stringify(ready ? { access_token: token, token_type: 'Bearer', expires_at: new Date(Date.now() + 899_000).toISOString() } : { status: 'pending', retry_after_seconds: 2 }));
    } else if (url.pathname === '/v1/auth/me') {
      res.statusCode = req.headers.authorization === `Bearer ${token}` && !state.revoked ? 200 : 401;
      res.end(JSON.stringify({ user_id: 'usr_synthetic_agent', role: 'agent', auth_mode: 'mock' }));
    } else if (url.pathname === '/v1/auth/logout') { state.revoked = true; res.statusCode = 204; res.end(); }
    else if (url.pathname === '/v1/announce/current') {
      res.setHeader('etag', 'W/"13"');
      res.end(JSON.stringify({
        current_release_id: 'rel-synthetic-001', release_seq: 13, source_binding_hash: 'b'.repeat(64),
        offline_lease: offlineLease(),
        announcement: { title: '合成公告', summary: '只读核验', created_at: '2026-09-09T00:00:00.000Z' },
      }));
    } else if (url.pathname === '/v1/announce/ack') {
      res.end(JSON.stringify({ ok: true }));
    } else if (url.pathname === '/v1/announce/snapshot') {
      res.end(JSON.stringify({
        release_id: 'rel-synthetic-001', release_seq: 13, source_binding_hash: 'b'.repeat(64),
        offline_lease: offlineLease(),
        items: [], next_cursor: null,
      }));
    } else { res.statusCode = 404; res.end('{}'); }
  };
  const server = createServer(handler);
  const identity = createServer(handler);
  const listen = (target: typeof server, port: number) => new Promise<string>((resolve, reject) => {
    target.once('error', reject);
    target.listen(port, '127.0.0.1', () => {
      target.removeListener('error', reject);
      resolve(`http://127.0.0.1:${port}`);
    });
  });
  const close = (target: typeof server) => {
    target.closeAllConnections();
    return new Promise<void>((resolve) => { target.close(() => resolve()); });
  };
  return {
    token,
    state,
    releasePassword: () => releasePassword(),
    listen: async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const port = randomInt(49152, 65535);
        try {
          apiOrigin = await listen(server, port);
          identityOrigin = await listen(identity, port + 1);
          return { apiOrigin, identityOrigin };
        } catch (error: unknown) {
          if (server.listening) await close(server);
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE') throw error;
        }
      }
      throw new Error('Unable to bind adjacent synthetic identity and API ports');
    },
    close: async () => { await Promise.all([close(server), close(identity)]); },
  };
}

function productTest(
  title: string, options: WireOptions & { loginFirst?: boolean; intake?: 'faq-v2'; accountOnly?: boolean },
  run: (app: ElectronApplication, wire: ReturnType<typeof listenProductWire>, directory: string) => Promise<void>,
) {
  test(title, async () => {
    const wire = listenProductWire(options);
    const directory = mkdtempSync(path.join(tmpdir(), 'desktop-product-e2e-'));
    let app: ElectronApplication | undefined;
    try {
      const origins = await wire.listen();
      const env = { ...process.env };
      delete env.CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE;
      if (options.accountOnly) env.CUSTOMER_AGENT_DESKTOP_LOGIN_MODE = 'account';
      else delete env.CUSTOMER_AGENT_DESKTOP_LOGIN_MODE;
      app = await electron.launch({
        cwd: root,
        args: [`--user-data-dir=${directory}`, path.join(root, 'out/main/index.js'), '--demo-e2e',
          ...(options.loginFirst !== false ? ['--demo-e2e-login-first'] : [])],
        env: { ...env, HOME: directory, USERPROFILE: directory, DEMO_E2E: '1', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: origins.apiOrigin,
          CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: origins.identityOrigin,
          ...(options.intake ? { CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: options.intake } : {}),
          CUSTOMER_AGENT_RETRIEVAL_PREFERENCE: path.join(directory, 'preference.json') },
        timeout: 30_000,
      });
      app.once('close', () => { app = undefined; });
      await run(app, wire, directory);
    } finally {
      try {
        if (app) await closeOwnedElectron(app);
      } finally {
        await wire.close();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
}

async function openQuery(app: ElectronApplication) {
  await expect.poll(() => app.windows().some((window) => window.url().includes('role=query'))).toBe(true);
  const query = app.windows().find((window) => window.url().includes('role=query'))!;
  await expect.poll(() => app.windows().some((window) => window.url().includes('role=fox'))).toBe(true);
  const fox = app.windows().find((window) => window.url().includes('role=fox'))!;
  await fox.getByTestId('fox-button').click();
  await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
  await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
  return query;
}

async function startupChooser(app: ElectronApplication) {
  const login = await app.firstWindow();
  await expect.poll(() => login.url()).toContain('role=login');
  await expect(login.getByRole('textbox', { name: '登录名' })).toBeVisible();
  expect(app.windows()).toEqual([login]);
  return login;
}

productTest('intake Query refuses legacy search, hydrate, copy and event commands after login', { intake: 'faq-v2' }, async (app, wire, directory) => {
  const login = await startupChooser(app);
  await login.getByRole('button', { name: '飞书登录' }).click();
  const query = await openQuery(app);
  const preferenceFile = path.join(directory, 'preference.json');
  expect(await app.evaluate((_, file) => process.env.CUSTOMER_AGENT_RETRIEVAL_PREFERENCE === file, preferenceFile)).toBe(true);
  const replies = await query.evaluate(async () => {
    const api = window.customerAgent!;
    const session = await api.product!.sessionStatus();
    const mode = await api.intakeQuery!.mode();
    if (!session.ok || !session.signedIn || !mode.ok || !mode.enabled) throw new Error('Expected authenticated intake Query');
    const identity = { sessionEpoch: session.sessionEpoch, generation: 1 };
    const result = { ...identity, queryId: '00000000-0000-4000-8000-000000000001' };
    const search = api.productSearch!;
    return {
      refresh: await api.productAnnounce!.refresh(identity),
      catalog: await api.productCatalog!.list(),
      search: await search.search({ ...identity, queryText: 'ipc-probe', platform: 'all', platformSource: 'manual',
        productContextType: null, productContextRef: null, productUnscoped: true, parentQueryId: null }),
      cancel: await search.cancelSearch(identity),
      copy: await search.copyAdopt({ ...result, rank: 1, scriptId: 'probe', scriptVersion: 1,
        contentHash: 'a'.repeat(64), placeholderValues: {} }),
      report: await search.reportInaccuracy!({ ...result, scriptId: 'probe' }),
      escalate: await api.productHelp!.escalate({ ...result, action: 'open_feishu' }),
      terminal: await api.productHelp!.recordTerminal({ ...result, outcome: 'dismissed' }),
      preference: await search.setRetrievalPreference!({ smartEnabled: false }),
    };
  });
  expect(wire.state.legacyRequests).toEqual([]);
  const { preference, ...commands } = replies;
  for (const [name, result] of Object.entries(commands)) expect(result, name).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(preference).toEqual({ smartEnabled: true });
  expect(existsSync(preferenceFile)).toBe(false);
});

/** Native IPC/login-window test. HTTP is a synthetic wire double; PG integration belongs to D5. */
productTest('startup shows only the login window until native Feishu authorization succeeds', {}, async (app, wire, directory) => {
  const login = await startupChooser(app);
  expect(wire.state.loginRequests).toBe(0);
  if (process.platform === 'darwin') {
    expect(await app.evaluate(({ BrowserWindow, Menu }) => {
      const [window] = BrowserWindow.getAllWindows();
      const menu = Menu.getApplicationMenu()?.items.map(item => item.role ?? item.label);
      return { title: window.getTitle(), pinned: window.isAlwaysOnTop(), menu };
    })).toEqual({
      title: '登录', pinned: false,
      menu: ['客服话术浮窗', 'filemenu', 'editmenu', 'windowmenu'],
    });
  }
  await login.getByRole('button', { name: '飞书登录' }).click();
  const query = await openQuery(app);
  expect(wire.state.loginRequests).toBe(1);
  await expect(query.getByRole('button', { name: /· 退出$/ })).toBeVisible();
  await expect(query.getByTestId('announce-banner')).toHaveCount(0);
  const view = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
  expect(JSON.stringify(view)).not.toContain(wire.token);
  expect(await query.evaluate(async sessionEpoch => {
    const api = window.customerAgent!;
    return {
      mode: await api.intakeQuery!.mode(),
      catalog: (await api.productCatalog!.list()).ok,
      cancel: await api.productSearch!.cancelSearch({ sessionEpoch, generation: 100 }),
    };
  }, view.sessionEpoch)).toMatchObject({
    mode: { ok: true, enabled: false }, catalog: true, cancel: { ok: true, cancelled: true },
  });
  const loginWindows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) => window.webContents.getURL().includes('/authorize')).length);
  expect(loginWindows).toBe(0);
  const sessionFile = savedSessionFile(directory);
  expect(existsSync(sessionFile)).toBe(true);
  expect(await query.evaluate(() => window.customerAgent!.copyText('绕过候选'))).toMatchObject({ ok: false });
  await query.evaluate(() => window.customerAgent!.product!.logout());
  await expect(query.getByRole('button', { name: '登录' })).toBeVisible();
  expect(wire.state.revoked).toBe(true); expect(existsSync(sessionFile)).toBe(false);
});

productTest('account-only startup blocks browser IPC and keeps password login', { accountOnly: true }, async (app, wire) => {
  const login = await startupChooser(app);
  await expect(login.getByRole('heading')).toHaveText('使用账号登录');
  await expect(login.getByText(/飞书/)).toHaveCount(0);
  expect(await login.evaluate(() => window.loginWindow!.chooseFeishu())).toEqual({ ok: false, code: 'UNAVAILABLE' });
  expect(wire.state.loginRequests).toBe(0);
  await login.getByLabel('登录名').fill('synthetic_agent');
  await login.locator('input[name="password"]').fill('synthetic-password');
  await login.getByRole('button', { name: '登录', exact: true }).click();
  await expect((await openQuery(app)).getByRole('button', { name: /· 退出$/ })).toBeVisible();
  expect(wire.state.loginRequests).toBe(1);
});

productTest('startup keeps a rejected account in the chooser and opens the software after valid credentials', {}, async (app, wire, directory) => {
  const login = await startupChooser(app);
  expect(wire.state.loginRequests).toBe(0);
  if (process.platform === 'win32') {
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(false);
  }
  const resizeLogin = async (width: number, height: number) => {
    await app.evaluate(({ BrowserWindow }, size) => {
      const [window] = BrowserWindow.getAllWindows();
      window.setContentSize(size.width, size.height);
    }, { width, height });
    await expect.poll(() => login.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
  };
  const loginView = login.getByRole('main');
  const help = login.getByText('没有账号或忘记密码，请联系管理员。');
  await resizeLogin(520, 360);
  const accountButton = login.getByRole('button', { name: '登录', exact: true });
  const feishuButton = login.getByRole('button', { name: '飞书登录', exact: true });
  const initialButtons = [await accountButton.boundingBox(), await feishuButton.boundingBox()];
  await login.getByRole('textbox', { name: '登录名' }).fill('synthetic_agent');
  await login.locator('input[name="password"]').fill('synthetic-rejected');
  await accountButton.click();
  await expect(login.getByRole('alert')).toContainText('账号或密码不正确');
  expect(wire.state.loginRequests).toBe(0);
  await expect(login.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expect(feishuButton).toBeInViewport({ ratio: 1 });
  await expect(help).toBeInViewport({ ratio: 1 });
  expect(await loginView.evaluate(view => view.scrollHeight - view.clientHeight)).toBe(0);
  expect([await accountButton.boundingBox(), await feishuButton.boundingBox()]).toEqual(initialButtons);
  expect(app.windows()).toEqual([login]);
  await resizeLogin(960, 560);
  await expect(help).toBeInViewport({ ratio: 1 });
  expect(await loginView.evaluate(view => view.scrollHeight - view.clientHeight)).toBe(0);
  await login.locator('input[name="password"]').fill('synthetic-password');
  await accountButton.click();
  const query = await openQuery(app);
  expect(wire.state.loginRequests).toBe(1);
  await expect(query.getByRole('button', { name: /· 退出$/ })).toBeVisible();
  const view = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
  expect(JSON.stringify(view)).not.toContain(wire.token);
  expect(existsSync(savedSessionFile(directory))).toBe(true);
  await query.evaluate(() => window.customerAgent!.product!.logout());
  await expect(query.getByRole('button', { name: '登录' })).toBeVisible();
});

productTest('retries startup login after the renderer exits and signs in through the replacement window', {}, async (app, wire) => {
  const damaged = await startupChooser(app);
  const notice = await app.evaluate(({ BrowserWindow, dialog }) => new Promise((resolve, reject) => {
    const [window] = BrowserWindow.getAllWindows();
    const original = dialog.showMessageBox;
    const deadline = setTimeout(() => {
      dialog.showMessageBox = original;
      reject(new Error('Startup login did not offer a retry after its renderer exited'));
    }, 8_000);
    dialog.showMessageBox = async (windowOrOptions: BaseWindow | MessageBoxOptions, options?: MessageBoxOptions) => {
      clearTimeout(deadline);
      dialog.showMessageBox = original;
      const notice = options ?? windowOrOptions;
      if ('message' in notice) resolve({ message: notice.message, buttons: notice.buttons });
      else reject(new Error('Startup login retry dialog did not provide options'));
      return { response: 0, checkboxChecked: false };
    };
    window.webContents.forcefullyCrashRenderer();
  }));
  expect(notice).toEqual({ message: '暂时无法完成登录', buttons: ['重试', '退出'] });
  await expect.poll(() => damaged.isClosed()).toBe(true);
  const login = await startupChooser(app);
  expect(wire.state.loginRequests).toBe(0);
  await login.getByRole('textbox', { name: '登录名' }).fill('synthetic_agent');
  await login.locator('input[name="password"]').fill('synthetic-password');
  await login.getByRole('button', { name: '登录', exact: true }).click();
  const query = await openQuery(app);
  await expect(query.getByRole('button', { name: /· 退出$/ })).toBeVisible();
  expect(wire.state.loginRequests).toBe(1);
});

productTest('cancelling account verification prevents a late identity callback', { pausePassword: true, loginFirst: false }, async (app, wire) => {
  const query = await openQuery(app);
  await query.getByRole('button', { name: '登录' }).click();
  await expect.poll(() => app.windows().some((window) => window.url().includes('role=login'))).toBe(true);
  const login = app.windows().find((window) => window.url().includes('role=login'))!;
  await login.getByRole('textbox', { name: '登录名' }).fill('synthetic_agent');
  await login.locator('input[name="password"]').fill('synthetic-password');
  await login.getByRole('button', { name: '登录', exact: true }).click();
  await expect.poll(() => wire.state.passwordReceived).toBe(true);
  await login.getByRole('button', { name: '取消' }).click();
  await expect(query.getByRole('button', { name: '登录' })).toBeVisible();
  wire.releasePassword();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(wire.state.callbacks).toBe(0);
  expect(wire.state.authorized).toBe(false);
});

for (const holdExchange of [false, true]) {
  productTest(`cancelling ${holdExchange ? 'pending Feishu authorization' : 'the startup chooser'} exits without opening the software`, { holdExchange }, async (app, wire, directory) => {
    const login = await startupChooser(app);
    if (holdExchange) {
      await login.getByRole('button', { name: '飞书登录' }).click();
      await expect.poll(() => wire.state.pendingExchanges).toBeGreaterThan(0);
      expect(app.windows()).toEqual([login]);
    }
    const closed = app.waitForEvent('close', { timeout: 8_000 });
    const child = app.process();
    // Keyup can lose its target when Escape destroys the chooser on keydown.
    const [closing] = await Promise.allSettled([closed, login.keyboard.press('Escape')]);
    if (closing.status === 'rejected') throw closing.reason;
    await expect.poll(() => child.exitCode).toBe(0);
    expect(wire.state.callbacks).toBe(holdExchange ? 1 : 0);
    expect(readdirSync(directory).filter(file => /^product-session\./.test(file))).toHaveLength(0);
  });
}
