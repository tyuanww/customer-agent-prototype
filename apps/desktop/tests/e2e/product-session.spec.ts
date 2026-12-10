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

function listenProductWire(options: { pausePassword?: boolean; holdExchange?: boolean } = {}) {
  const token = 's'.repeat(43);
  const state = { authorized: false, revoked: false, passwordReceived: false, loginRequests: 0, callbacks: 0, pendingExchanges: 0 };
  let releasePassword: () => void = () => undefined;
  let apiOrigin = '';
  let identityOrigin = '';
  const handler: RequestListener = (req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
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
      const lease = `osl_${'c'.repeat(64)}`;
      res.setHeader('etag', 'W/"13"');
      res.end(JSON.stringify({
        current_release_id: 'rel-synthetic-001', release_seq: 13, source_binding_hash: 'b'.repeat(64),
        offline_lease: { token: lease, expires_at: new Date(Date.now() + 600_000).toISOString(), release_id: 'rel-synthetic-001', source_binding_hash: 'b'.repeat(64) },
        announcement: { title: '合成公告', summary: '只读核验', created_at: '2026-09-09T00:00:00.000Z' },
      }));
    } else if (url.pathname === '/v1/announce/ack') {
      res.end(JSON.stringify({ ok: true }));
    } else if (url.pathname === '/v1/announce/snapshot') {
      res.end(JSON.stringify({
        release_id: 'rel-synthetic-001', release_seq: 13, source_binding_hash: 'b'.repeat(64),
        offline_lease: { token: `osl_${'c'.repeat(64)}`, expires_at: new Date(Date.now() + 600_000).toISOString(), release_id: 'rel-synthetic-001', source_binding_hash: 'b'.repeat(64) },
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

async function launchProduct(origins: { apiOrigin: string; identityOrigin: string }, loginFirst = false) {
  const directory = mkdtempSync(path.join(tmpdir(), 'desktop-product-e2e-'));
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      cwd: root,
      args: [`--user-data-dir=${directory}`, path.join(root, 'out/main/index.js'), '--demo-e2e',
        ...(loginFirst ? ['--demo-e2e-login-first'] : [])],
      env: { ...process.env, DEMO_E2E: '1', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: origins.apiOrigin,
        CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: origins.identityOrigin },
      timeout: 30_000,
    });
    return { app, directory };
  } catch (error) {
    if (app) await closeOwnedElectron(app);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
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

/** Native IPC/login-window test. HTTP is a synthetic wire double; PG integration belongs to D5. */
test('startup shows only the login window until native Feishu authorization succeeds', async () => {
  const wire = listenProductWire();
  const origin = await wire.listen();
  let app: ElectronApplication | undefined;
  let directory: string | undefined;
  try {
    const launched = await launchProduct(origin, true);
    app = launched.app;
    directory = launched.directory;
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
    const loginWindows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) => window.webContents.getURL().includes('/authorize')).length);
    expect(loginWindows).toBe(0);
    const sessionFile = savedSessionFile(directory);
    expect(existsSync(sessionFile)).toBe(true);
    expect(await query.evaluate(() => window.customerAgent!.copyText('绕过候选'))).toMatchObject({ ok: false });
    await query.evaluate(() => window.customerAgent!.product!.logout());
    await expect(query.getByRole('button', { name: '登录' })).toBeVisible();
    expect(wire.state.revoked).toBe(true); expect(existsSync(sessionFile)).toBe(false);
  } finally {
    if (app) await closeOwnedElectron(app);
    await wire.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

test('startup keeps a rejected account in the chooser and opens the software after valid credentials', async () => {
  const wire = listenProductWire();
  const origin = await wire.listen();
  let app: ElectronApplication | undefined;
  let directory: string | undefined;
  try {
    const launched = await launchProduct(origin, true);
    app = launched.app;
    directory = launched.directory;
    const login = await startupChooser(app);
    expect(wire.state.loginRequests).toBe(0);
    if (process.platform === 'win32') {
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(false);
    }
    const resizeLogin = async (width: number, height: number) => {
      await launched.app.evaluate(({ BrowserWindow }, size) => {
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
  } finally {
    if (app) await closeOwnedElectron(app);
    await wire.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

test('retries startup login after the renderer exits and signs in through the replacement window', async () => {
  const wire = listenProductWire();
  const origin = await wire.listen();
  let app: ElectronApplication | undefined;
  let directory: string | undefined;
  try {
    ({ app, directory } = await launchProduct(origin, true));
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
  } finally {
    if (app) await closeOwnedElectron(app);
    await wire.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

test('cancelling account verification prevents a late identity callback', async () => {
  const wire = listenProductWire({ pausePassword: true });
  const origin = await wire.listen();
  let app: ElectronApplication | undefined;
  let directory: string | undefined;
  try {
    const launched = await launchProduct(origin);
    app = launched.app;
    directory = launched.directory;
    const query = await openQuery(app);
    await query.getByRole('button', { name: '登录' }).click();
    await expect.poll(() => app!.windows().some((window) => window.url().includes('role=login'))).toBe(true);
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
  } finally {
    if (app) await closeOwnedElectron(app);
    await wire.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

for (const holdExchange of [false, true]) {
  test(`cancelling ${holdExchange ? 'pending Feishu authorization' : 'the startup chooser'} exits without opening the software`, async () => {
    const wire = listenProductWire({ holdExchange });
    const origin = await wire.listen();
    let app: ElectronApplication | undefined;
    let directory: string | undefined;
    try {
      ({ app, directory } = await launchProduct(origin, true));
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
      app = undefined;
      await expect.poll(() => child.exitCode).toBe(0);
      expect(wire.state.callbacks).toBe(holdExchange ? 1 : 0);
      expect(readdirSync(directory).filter(file => /^product-session\./.test(file))).toHaveLength(0);
    } finally {
      if (app) await closeOwnedElectron(app);
      await wire.close();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });
}
