import { BrowserWindow, ipcMain, screen, session, shell, type Event, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { productOrigin, ProductHttpError } from './product-http';
import { desktopFetch } from './desktop-fetch.ts';
import { applySessionSecurity } from './window-security.ts';
import { IPC_CHANNELS } from '../shared/ipc-channels';
import type { LoginWindow } from './product-session';
import type { AccountLoginResult, FirstPasswordRecovery, InitialPasswordChangeResult, LoginWindowCommandResult } from '../shared/login-window';

const FEISHU_AUTHORIZE_HOST = 'accounts.feishu.cn';
const LOGIN_BROWSER_LAUNCH_TIMEOUT_MS = 15_000;
/** Password POST and callback GET go through the named tunnel on product-remote. */
export const LOGIN_IDENTITY_TIMEOUT_MS = 15_000;

export type LoginWindowHost = {
  beforeShow?(previous: BrowserWindow | null): void;
  loginMode?: 'account' | undefined;
  openExternal(url: string): Promise<void>;
  fetch: typeof fetch;
};

async function waitForBrowserLaunch(
  openExternal: LoginWindowHost['openExternal'],
  target: string,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = new AbortController();
  const stopped = AbortSignal.any([signal, deadline.signal]);
  const waiting = new Promise<false>(resolve => {
    stopped.addEventListener('abort', () => resolve(false), { once: true });
  });
  const timeout = setTimeout(() => deadline.abort(), LOGIN_BROWSER_LAUNCH_TIMEOUT_MS);
  try {
    // The OS launcher can complete late. Only the result of this wait can hand off the login.
    return await Promise.race([openExternal(target).then(() => true), waiting]);
  } finally {
    clearTimeout(timeout);
    deadline.abort();
  }
}

export function allowedLoginUrl(value: string, provider: string, api: string): boolean {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash
      && ((url.origin === provider && url.pathname === '/authorize')
        || (url.origin === api && url.pathname === '/v1/auth/callback')
        || isFeishuAuthorize(url));
  } catch { return false; }
}

export function isFeishuAuthorize(url: URL): boolean {
  return url.protocol === 'https:' && url.hostname === FEISHU_AUTHORIZE_HOST
    && url.pathname === '/open-apis/authen/v1/authorize';
}

/** One allowlisted hop only. Used by DEMO_E2E instead of unrestricted redirect:follow. */
export function followAllowedLoginRedirects(
  providerOrigin: string,
  apiOrigin: string,
  transport: typeof fetch = desktopFetch,
): (url: string) => Promise<void> {
  const provider = productOrigin(providerOrigin);
  const api = productOrigin(apiOrigin);
  return async (url: string) => {
    if (!allowedLoginUrl(url, provider, api)) throw new Error('unavailable');
    const first = await transport(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    const location = first.headers.get('location');
    await first.body?.cancel().catch(() => undefined);
    if (first.status < 300 || first.status >= 400 || !location) throw new Error('unavailable');
    let next: string;
    try { next = new URL(location, url).href; } catch { throw new Error('unavailable'); }
    if (!allowedLoginUrl(next, provider, api)) throw new Error('unavailable');
    const second = await transport(next, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (!second.ok) throw new Error('unavailable');
  };
}

export function createLoginWindow(
  providerOrigin: string,
  apiOrigin: string,
  devServerUrl?: () => string | undefined,
  host: Partial<LoginWindowHost> = {},
): LoginWindow & { focus(): void } {
  const provider = productOrigin(providerOrigin); const api = productOrigin(apiOrigin);
  const { loginMode } = host;
  const openExternal = host.openExternal ?? ((url: string) => shell.openExternal(url));
  const transport = host.fetch ?? desktopFetch;
  // Keep a password-free recovery hint through chooser closure and login expiry.
  // It belongs to this Main process and the authenticated login name.
  let recovery: { username: string; outcome: 'pending' | FirstPasswordRecovery } | null = null;
  let activeWindow: BrowserWindow | null = null;
  return {
    focus() {
      const window = activeWindow;
      if (!window || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      if (window.isVisible()) focusLoginWindow(window);
    },
    open(operation, authorize) {
      const signal = operation.signal;
      if (signal.aborted) return Promise.reject(new ProductHttpError('CANCELLED'));
      ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CHOOSE_FEISHU);
      ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_SUBMIT_ACCOUNT);
      ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD);
      ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CANCEL);
      return new Promise<(() => void) | void>((resolve, reject) => {
        // Isolated cookies/storage. Renderer HTML must not emit `crossorigin`
        // (see stripCrossOriginAttributes) or this partition cannot load file:// modules.
        const isolated = session.fromPartition(`synthetic-login-${randomUUID()}`);
        applySessionSecurity(isolated);
        isolated.webRequest.onBeforeRequest((details, callback) => {
          try { callback({ cancel: !isChooserUrl(details.url, devServerUrl?.()) }); }
          catch { callback({ cancel: true }); }
        });
        const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
        const width = Math.min(1050, area.width);
        const height = Math.min(650, area.height);
        const window = new BrowserWindow({
          x: area.x + Math.floor((area.width - width) / 2),
          y: area.y + Math.floor((area.height - height) / 2),
          width, height, minWidth: Math.min(480, width), minHeight: Math.min(340, height),
          title: '登录', show: false, acceptFirstMouse: true, backgroundColor: '#fffdfd',
          webPreferences: {
            session: isolated, contextIsolation: true, sandbox: true, nodeIntegration: false,
            preload: join(__dirname, '../preload/login.cjs'),
          },
        });
        if (process.platform === 'win32') window.setMenuBarVisibility(false);
        window.on('page-title-updated', event => event.preventDefault());
        activeWindow = window;
        let closed = false;
        let handedOff = false;
        let initialUsername: string | null = null;
        let accountPending = false;
        const isActive = () => !closed && !signal.aborted && !window.isDestroyed();
        const isLoginSender = (event: IpcMainInvokeEvent) => isActive()
          && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
        const finish = (error?: ProductHttpError, markAuthenticated?: () => void) => {
          if (closed) return; closed = true; initialUsername = null; signal.removeEventListener('abort', cancel);
          if (activeWindow === window) activeWindow = null;
          ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CHOOSE_FEISHU);
          ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_SUBMIT_ACCOUNT);
          ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD);
          ipcMain.removeHandler(IPC_CHANNELS.LOGIN_WINDOW_CANCEL);
          if (!window.isDestroyed()) window.destroy();
          if (error && !signal.aborted) operation.abort(error);
          if (handedOff) return;
          handedOff = true;
          if (error) reject(error); else resolve(markAuthenticated);
        };
        const handoff = () => {
          if (handedOff) return;
          handedOff = true;
          resolve();
        };
        const cancel = () => finish(new ProductHttpError('CANCELLED'));
        signal.addEventListener('abort', cancel, { once: true });
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const guardNavigation = (e: Event, target: string) => {
          if (!isChooserUrl(target, devServerUrl?.())) { e.preventDefault(); finish(new ProductHttpError('FORBIDDEN')); }
        };
        window.webContents.on('will-navigate', guardNavigation);
        window.webContents.on('will-redirect', guardNavigation);
        window.webContents.on('render-process-gone', (_event, details) => {
          if (!isActive()) return;
          console.warn('[desktop] login renderer exited', details.reason);
          finish(new ProductHttpError('UNAVAILABLE'));
        });
        window.on('closed', cancel);
        const freshAuthorization = async () => {
          const target = await authorize();
          return allowedLoginUrl(target, provider, api) ? target : null;
        };
        ipcMain.handle(IPC_CHANNELS.LOGIN_WINDOW_CHOOSE_FEISHU, async (event) => {
          if (!isLoginSender(event) || handedOff) return { ok: false, code: 'CANCELLED' } satisfies LoginWindowCommandResult;
          if (loginMode === 'account' || accountPending) return { ok: false, code: 'UNAVAILABLE' } satisfies LoginWindowCommandResult;
          initialUsername = null;
          accountPending = true;
          try {
            const target = await freshAuthorization().catch(() => null);
            if (!isActive()) return { ok: false, code: 'CANCELLED' } satisfies LoginWindowCommandResult;
            if (!target) return { ok: false, code: 'FAILED' } satisfies LoginWindowCommandResult;
            const launched = await waitForBrowserLaunch(openExternal, target, signal);
            if (!isActive()) return { ok: false, code: 'CANCELLED' } satisfies LoginWindowCommandResult;
            if (!launched) return { ok: false, code: 'UNAVAILABLE' } satisfies LoginWindowCommandResult;
            window.setAlwaysOnTop(false);
            handoff();
            return { ok: true } satisfies LoginWindowCommandResult;
          } catch {
            return { ok: false, code: isActive() ? 'UNAVAILABLE' : 'CANCELLED' } satisfies LoginWindowCommandResult;
          } finally {
            accountPending = false;
          }
        });
        const finishAccountLogin = async (code: string, username: string): Promise<LoginWindowCommandResult> => {
          const previous = recovery?.username === username ? recovery : null;
          const failedCallback = (): LoginWindowCommandResult => {
            if (!previous) finish(new ProductHttpError('UNAVAILABLE'));
            return { ok: false, code: 'UNAVAILABLE' };
          };
          try {
            const target = await freshAuthorization();
            if (!isActive()) return { ok: false, code: 'CANCELLED' };
            const callback = target && callbackUrl(target, api, code);
            if (!callback || !allowedLoginUrl(callback, provider, api)) return failedCallback();
            const response = await transport(callback, {
              method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(LOGIN_IDENTITY_TIMEOUT_MS)]),
            });
            if (!isActive()) return { ok: false, code: 'CANCELLED' };
            if (!response.ok) return failedCallback();
            finish(undefined, () => {
              if (recovery === previous) recovery = null;
            });
            return { ok: true };
          } catch {
            return isActive() ? failedCallback() : { ok: false, code: 'CANCELLED' };
          }
        };
        ipcMain.handle(IPC_CHANNELS.LOGIN_WINDOW_SUBMIT_ACCOUNT, async (event, payload: unknown): Promise<AccountLoginResult> => {
          if (!isLoginSender(event) || handedOff) return { ok: false, code: 'CANCELLED' };
          if (accountPending) return { ok: false, code: 'UNAVAILABLE' };
          initialUsername = null;
          const credentials = readCredentials(payload);
          if (!credentials) return { ok: false, code: 'INVALID' };
          if (recovery?.outcome === 'pending' && recovery.username === credentials.username) {
            return { ok: false, code: 'UNAVAILABLE' };
          }
          accountPending = true;
          try {
            const verification = await verifySyntheticPassword(provider, credentials.username, credentials.password, transport, signal);
            if (!isActive()) return { ok: false, code: 'CANCELLED' };
            switch (verification.kind) {
              case 'invalid': return { ok: false, code: 'INVALID' };
              case 'unavailable': return { ok: false, code: 'UNAVAILABLE' };
              case 'change-required':
                initialUsername = credentials.username;
                return { ok: false, code: 'CHANGE_REQUIRED' };
              case 'code': return await finishAccountLogin(verification.code, credentials.username);
            }
          } finally {
            accountPending = false;
          }
        });
        ipcMain.handle(IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD,
          async (event, payload: unknown): Promise<InitialPasswordChangeResult> => {
            if (!isLoginSender(event) || handedOff) return { ok: false, code: 'CANCELLED' };
            const username = initialUsername;
            if (username === null || accountPending) return { ok: false, code: 'INVALID' };
            const passwords = readInitialPasswords(payload);
            if (!passwords) return { ok: false, code: 'INVALID_NEW' };
            if (recovery?.outcome === 'pending') return { ok: false, code: 'NOT_WRITTEN' };
            accountPending = true;
            const attempt: NonNullable<typeof recovery> = { username, outcome: 'pending' };
            recovery = attempt;
            try {
              const changed = await changeInitialPassword(provider, username, passwords, transport);
              if (changed.ok) attempt.outcome = 'confirmed';
              else if (changed.code === 'CHANGE_UNCERTAIN') attempt.outcome = 'unknown';
              else if (recovery === attempt) recovery = null;
              if (!isActive()) return { ok: false, code: 'CANCELLED' };
              if (!changed.ok) {
                if (changed.code === 'CHANGE_UNCERTAIN' || changed.code === 'INVALID') initialUsername = null;
                return changed;
              }
              initialUsername = null;
              const verification = await verifySyntheticPassword(provider, username, passwords.newPassword, transport, signal);
              if (!isActive()) return { ok: false, code: 'CANCELLED' };
              if (verification.kind !== 'code') return { ok: false, code: 'CHANGED_SIGN_IN_AGAIN' };
              const login = await finishAccountLogin(verification.code, username);
              return login.ok || login.code === 'CANCELLED' ? login : { ok: false, code: 'CHANGED_SIGN_IN_AGAIN' };
            } finally {
              accountPending = false;
            }
          });
        ipcMain.handle(IPC_CHANNELS.LOGIN_WINDOW_CANCEL, async (event) => {
          if (!isLoginSender(event)) return;
          cancel();
        });
        const passwordChange = recovery && (recovery.outcome === 'confirmed' ? 'confirmed' : 'unknown');
        void loadChooser(window, passwordChange, loginMode, devServerUrl?.()).then(() => {
          if (!closed && !window.isDestroyed()) presentLoginWindow(window, host.beforeShow);
        }).catch(() => finish(new ProductHttpError('UNAVAILABLE')));
      });
    },
  };
}

export function isChooserUrl(value: string, devServerUrl?: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    if (devServerUrl) {
      const dev = new URL(devServerUrl);
      return (url.protocol === 'http:' || url.protocol === 'https:')
        && url.host === dev.host && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    }
    if (url.protocol !== 'file:') return false;
    const path = decodeURIComponent(url.pathname).replace(/\\/g, '/');
    if (path.includes('/..') || path.includes('//')) return false;
    return /(?:^|\/)out\/renderer\/(?:index\.html|assets\/(?:[^/]+\/)*[^/]+)$/.test(path)
      || /(?:^|\/)[^/]+\.asar\/(?:out\/)?renderer\/(?:index\.html|assets\/(?:[^/]+\/)*[^/]+)$/.test(path);
  } catch { return false; }
}

function readCredentials(payload: unknown): { username: string; password: string } | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const username = Reflect.get(payload, 'username');
  const password = Reflect.get(payload, 'password');
  if (typeof username !== 'string' || typeof password !== 'string') return undefined;
  if (username.trim() !== username) return undefined;
  // Creation/reset accept 8..256 unchanged characters. Login also admits older short passwords.
  if (username.length < 1 || username.length > 128 || password.length < 1 || password.length > 256) return undefined;
  return { username, password };
}

function callbackUrl(authorizeUrl: string, api: string, code: string): string | undefined {
  try {
    const source = new URL(authorizeUrl);
    const state = source.searchParams.get('state') ?? source.searchParams.get('state'.toLowerCase());
    if (!state) return undefined;
    const target = new URL('/v1/auth/callback', api);
    target.searchParams.set('state', state);
    target.searchParams.set('code', code);
    return target.href;
  } catch { return undefined; }
}

type PasswordVerification = { kind: 'code'; code: string } | { kind: 'invalid' | 'unavailable' | 'change-required' };

type InitialPasswords = Readonly<{ currentPassword: string; newPassword: string }>;

function readInitialPasswords(payload: unknown): InitialPasswords | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 2) return null;
  const currentPassword: unknown = Reflect.get(payload, 'currentPassword');
  const newPassword: unknown = Reflect.get(payload, 'newPassword');
  if (typeof currentPassword !== 'string' || currentPassword.length < 1 || currentPassword.length > 256
    || typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256
    || currentPassword === newPassword) return null;
  return { currentPassword, newPassword };
}

function identityError(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1
    ? Reflect.get(value, 'error') : undefined;
}

async function verifySyntheticPassword(
  origin: string,
  username: string,
  password: string,
  transport: typeof fetch,
  signal: AbortSignal,
): Promise<PasswordVerification> {
  try {
    const response = await transport(new URL('/password', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(LOGIN_IDENTITY_TIMEOUT_MS)]),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (response.status === 401 || response.status === 400) return { kind: 'invalid' };
    if (response.status === 409 && identityError(await response.json()) === 'password_change_required') {
      return { kind: 'change-required' };
    }
    if (!response.ok) return { kind: 'unavailable' };
    const value: unknown = await response.json();
    const code: unknown = value && typeof value === 'object' ? Reflect.get(value, 'code') : undefined;
    return typeof code === 'string' ? { kind: 'code', code } : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

async function changeInitialPassword(
  origin: string, username: string, passwords: InitialPasswords, transport: typeof fetch,
): Promise<InitialPasswordChangeResult> {
  try {
    const response = await transport(new URL('/password/first-change', origin), {
      // Closing the chooser cannot retract an accepted write. Wait for its
      // bounded response in Main so the next chooser can report the outcome.
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(LOGIN_IDENTITY_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, ...passwords }),
    });
    if (response.status === 204) return { ok: true };
    const error = identityError(await response.json());
    if (response.status === 401 && error === 'invalid') return { ok: false, code: 'INVALID' };
    if (response.status === 400 && error === 'invalid_new_password') return { ok: false, code: 'INVALID_NEW' };
    if ((response.status === 503 && error === 'not_written') || (response.status === 429 && error === 'busy')) {
      return { ok: false, code: 'NOT_WRITTEN' };
    }
  } catch { /* Transport or decoding cannot confirm whether the write completed. */ }
  return { ok: false, code: 'CHANGE_UNCERTAIN' };
}

function presentLoginWindow(window: BrowserWindow, beforeShow: LoginWindowHost['beforeShow']): void {
  const previous = BrowserWindow.getFocusedWindow();
  if (process.platform !== 'darwin') {
    window.setAlwaysOnTop(true);
  } else if (BrowserWindow.getAllWindows().some(other => other !== window && other.isVisible() && other.isAlwaysOnTop())) {
    // A Query window is already above normal macOS windows.
    window.setAlwaysOnTop(true, 'modal-panel');
  }
  beforeShow?.(previous);
  window.show();
  focusLoginWindow(window);
  window.once('closed', () => restorePreviousFocus(previous, window));
}

function focusLoginWindow(window: BrowserWindow): void {
  window.moveTop();
  window.focus();
  if (!window.webContents.isDestroyed()) window.webContents.focus();
}

function restorePreviousFocus(previous: BrowserWindow | null, login: BrowserWindow): void {
  if (!previous || previous === login || previous.isDestroyed() || !previous.isVisible()) return;
  try {
    previous.focus();
    if (!previous.webContents.isDestroyed()) previous.webContents.focus();
  } catch {
    return;
  }
}

async function loadChooser(window: BrowserWindow, passwordChange: FirstPasswordRecovery | null,
  loginMode: LoginWindowHost['loginMode'], devServerUrl?: string) {
  const query: Record<string, string> = { role: 'login', platform: process.platform, loginMode: loginMode ?? 'both' };
  if (passwordChange) query.passwordChange = passwordChange;
  if (devServerUrl) {
    const target = new URL(devServerUrl);
    for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
    await window.loadURL(target.href);
    return;
  }
  await window.loadFile(join(__dirname, '../renderer/index.html'), { query });
}
