// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { ProductSession } from '../../src/main/product-session';
import { registerDashboardContentIpc } from '../../src/main/dashboard-content-ipc';
import { dashboardControlPlaneForSession } from '../../src/main/dashboard-control-plane';
import { ProductHttpError } from '../../src/main/product-http';
import { registerSeatAccountIpc } from '../../src/main/seat-account-ipc';

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  app: undefined,
  ipcMain: {
    handle: (name: string, callback: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      handlers.set(name, callback);
    },
  },
}));

function dashboardWindow() {
  const frame = { parent: null };
  const dashboard = {
    id: 10,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:5173/?role=dashboard',
    send: vi.fn(),
  } as unknown as WebContents;
  const query = { ...dashboard, id: 1 } as WebContents;
  const event = (sender: WebContents, senderFrame: unknown = frame) => ({ sender, senderFrame }) as IpcMainInvokeEvent;
  return { dashboard, query, event };
}

function session() {
  return {
    view: () => ({
      ok: true,
      enabled: true,
      signedIn: true,
      sessionEpoch: 4,
      userId: 'user-owner',
      role: 'owner',
      authMode: 'mock',
      expiresAt: '2099-01-01T00:00:00.000Z',
      displayName: 'Synthetic',
      job: null,
    }),
    request: vi.fn(async () => ({
      status: 200,
      value: {
        state: 'open',
        accessRevision: 9,
        expiresAt: '2099-01-01T00:00:00.000Z',
        grants: 'open',
        accounts: 'open',
        denyReason: null,
      },
    })),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as ProductSession;
}

it('rejects untrusted senders, child frames, and operation ids before touching state', async () => {
  const { dashboard, query, event } = dashboardWindow();
  registerDashboardContentIpc(session(), () => dashboard, () => 'http://127.0.0.1:5173/');
  const command = handlers.get('dashboard:operation-command')!;
  expect(await command(event(query), { action: 'recover', domain: 'release' }))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await command(event(dashboard, { parent: {} }), { action: 'recover', domain: 'release' }))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await command(event(dashboard), {
    action: 'recover',
    domain: 'release',
    operationId: 'forged',
  })).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(await command(event(dashboard), { action: 'submit', domain: 'release' }))
    .toMatchObject({ ok: false, code: 'VALIDATION' });
});

it('projects durable status and accepts only domain-level cancel or recovery intent', async () => {
  const { dashboard, event } = dashboardWindow();
  const product = session();
  registerDashboardContentIpc(product, () => dashboard, () => 'http://127.0.0.1:5173/');
  const plane = dashboardControlPlaneForSession(product, null);
  plane.registerRecovery('release', async () => ({ kind: 'unknown' }));
  await plane.submit({
    domain: 'release',
    command: 'publish',
    capability: 'release:publish',
    intent: { title: 'synthetic' },
    execute: async () => ({ kind: 'unknown' }),
  });
  const current = handlers.get('dashboard:operation-current')!;
  const command = handlers.get('dashboard:operation-command')!;
  const projected = await current(event(dashboard)) as {
    ok: boolean;
    views: Array<Record<string, unknown>>;
  };
  expect(projected).toMatchObject({
    ok: true,
    views: [{ domain: 'release', state: 'unknown', canRecover: true }],
  });
  expect(JSON.stringify(projected)).not.toContain('user-owner');
  expect(JSON.stringify(projected)).not.toContain('sessionEpoch');
  expect(await command(event(dashboard), { action: 'recover', domain: 'release' }))
    .toMatchObject({ ok: true, views: [{ domain: 'release', state: 'unknown' }] });
});

it('keeps the operation surface empty outside the mounted product profile', async () => {
  const { dashboard, event } = dashboardWindow();
  registerDashboardContentIpc(null, () => dashboard, () => 'http://127.0.0.1:5173/');
  expect(await handlers.get('dashboard:operation-current')!(event(dashboard)))
    .toEqual({ ok: true, view: null, views: [] });
  expect(await handlers.get('dashboard:operation-current')!(event(dashboard), true))
    .toMatchObject({ ok: false, code: 'VALIDATION', views: [] });
});
it('unblocks one account only after a matching reset receipt and preserves retry on a definite write failure', async () => {
  const { dashboard, query, event } = dashboardWindow();
  const product = session();
  const devUrl = () => 'http://127.0.0.1:5173/';
  registerDashboardContentIpc(product, () => dashboard, devUrl);
  registerSeatAccountIpc(product, () => dashboard, devUrl, () => true, () => true);
  const request = vi.mocked(product.request);
  const readAccess = request.getMockImplementation()!;
  const resetPath = '/v1/intake/seats/synthetic-seat/password';
  const receiptPath = `${resetPath}/receipt`;
  const header = 'x-seat-reset-operation';
  let resetAttempts = 0;
  let receipt: unknown = { status: 'unknown' };
  request.mockImplementation(async (epoch, path, options) => {
    if (path === receiptPath) return { status: 200, value: receipt };
    if (path !== resetPath) return readAccess(epoch, path, options);
    resetAttempts += 1;
    if (resetAttempts === 1) throw new ProductHttpError('UNAVAILABLE', 'SEAT_RESET_NOT_WRITTEN', { status: 500, routeMissing: false });
    if (resetAttempts === 2) throw new ProductHttpError('UNAVAILABLE', 'SEAT_RESET_RESULT_UNKNOWN', { status: 500, routeMissing: false });
    return { status: 200, value: { reset: { username: 'synthetic-seat' } } };
  });
  const seat = handlers.get('dashboard:seats-command')!;
  const reset = { action: 'reset', username: 'synthetic-seat', password: 'synthetic test password' };
  const recover = { action: 'recover-reset', username: 'synthetic-seat' };

  await expect(seat(event(dashboard), reset)).resolves.toMatchObject({ ok: false, message: '密码没有写入。请重试重置密码。' });
  await expect(seat(event(dashboard), reset)).resolves.toMatchObject({ ok: false, kind: 'reset-unconfirmed' });
  const writes = () => request.mock.calls.filter(([, path]) => path === resetPath);
  const reads = () => request.mock.calls.filter(([, path]) => path.endsWith('/receipt'));
  const operationId = writes()[1]?.[2]?.headers?.[header];
  expect(operationId).toMatch(/^[a-f0-9-]+$/);
  expect(writes()[0]?.[2]?.headers?.[header]).not.toBe(operationId);

  await expect(seat(event(query), recover)).resolves.toMatchObject({ ok: false });
  await expect(seat(event(dashboard), { ...recover, operationId })).resolves.toMatchObject({ ok: false });
  await expect(seat(event(dashboard), { ...recover, username: 'other-seat' })).resolves.toMatchObject({ ok: false });
  await handlers.get('dashboard:operation-command')!(event(dashboard), { action: 'recover', domain: 'accounts' });
  expect(reads()).toHaveLength(0);

  await expect(seat(event(dashboard), recover)).resolves.toMatchObject({ ok: false, kind: 'reset-unconfirmed' });
  await expect(seat(event(dashboard), reset)).resolves.toMatchObject({ ok: false });
  expect(writes()).toHaveLength(2);
  receipt = { status: 'confirmed', actor: 'untrusted extra field' };
  await expect(seat(event(dashboard), recover)).resolves.toMatchObject({ ok: false, kind: 'reset-unconfirmed' });
  receipt = { status: 'confirmed' };
  await expect(seat(event(dashboard), recover)).resolves.toEqual({ ok: true, action: 'reset', username: 'synthetic-seat' });
  expect(writes()).toHaveLength(2);
  expect(reads()).toEqual(Array.from({ length: 3 }, () => [4, receiptPath, {
    method: 'GET', headers: { [header]: operationId }, maxResponseBytes: 1_024,
  }]));
  await expect(seat(event(dashboard), reset)).resolves.toMatchObject({ ok: true, action: 'reset' });
  expect(writes()).toHaveLength(3);
});
