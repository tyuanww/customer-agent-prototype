// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { ProductSession } from '../../src/main/product-session';
import { ProductHttpError, SEAT_SELF_PASSWORD_OPERATION_HEADER } from '../../src/main/product-http';
import { registerSeatSelfPasswordIpc } from '../../src/main/seat-self-password-ipc';

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, callback: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>) => handlers.set(name, callback),
    removeHandler: (name: string) => handlers.delete(name),
  },
}));

it('accepts only the Dashboard main frame and reads the original operation after an uncertain write', async () => {
  const frame = { parent: null };
  const dashboard = { id: 1, mainFrame: frame, isDestroyed: () => false, getURL: () => 'http://127.0.0.1:5173/?role=dashboard' } as unknown as WebContents;
  const event = { sender: dashboard, senderFrame: frame } as IpcMainInvokeEvent;
  const child = { ...event, senderFrame: { parent: frame } } as unknown as IpcMainInvokeEvent;
  const request = vi.fn<ProductSession['request']>()
    .mockResolvedValueOnce({ value: { available: true }, status: 200 })
    .mockRejectedValueOnce(new ProductHttpError('VALIDATION', 'SEAT_SELF_CURRENT_PASSWORD_INVALID', { status: 400, routeMissing: false }))
    .mockRejectedValueOnce(new ProductHttpError('UNAVAILABLE'))
    .mockResolvedValueOnce({ value: { status: 'unknown' }, status: 200 })
    .mockResolvedValueOnce({ value: { status: 'confirmed' }, status: 200 })
    .mockResolvedValueOnce({ value: { available: true }, status: 200 });
  let epoch = 3;
  const session = { view: () => ({ signedIn: true, sessionEpoch: epoch }), request } as unknown as ProductSession;
  const dispose = registerSeatSelfPasswordIpc(session, () => dashboard, () => 'http://127.0.0.1:5173/');
  const invoke = handlers.get('dashboard:seat-self-password')!;
  const change = { action: 'change', currentPassword: 'synthetic-current', newPassword: 'synthetic-new' };
  try {
    await expect(invoke(child, change)).resolves.toEqual({ phase: 'unavailable' });
    await expect(invoke(event, { ...change, username: 'other' })).resolves.toEqual({ phase: 'unavailable' });
    await expect(invoke(event, { action: 'recover', operationId: 'other' })).resolves.toEqual({ phase: 'unavailable' });
    expect(request).not.toHaveBeenCalled();
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'ready' });
    await expect(invoke(event, change)).resolves.toEqual({ phase: 'failed', message: '当前密码不正确。' });
    await expect(invoke(event, change)).resolves.toEqual({ phase: 'unknown' });
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'unknown' });
    await expect(invoke(event, change)).resolves.toEqual({ phase: 'unknown' });
    expect(request).toHaveBeenCalledTimes(3);

    const headers = request.mock.calls[2]?.[2]?.headers;
    expect(headers?.[SEAT_SELF_PASSWORD_OPERATION_HEADER]).toMatch(/^[0-9a-f-]{36}$/);
    expect(request.mock.calls[2]?.[2]?.timeoutMs).toBeGreaterThan(10_000);
    expect(request.mock.calls[2]?.[2]?.body).toEqual({
      currentPassword: change.currentPassword, newPassword: change.newPassword,
    });
    await expect(invoke(event, { action: 'recover' })).resolves.toEqual({ phase: 'unknown' });
    await expect(invoke(event, { action: 'recover' })).resolves.toEqual({ phase: 'changed' });
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'changed' });
    expect(request.mock.calls.slice(3)).toEqual([
      [epoch, '/v1/intake/seat-self/password/receipt', { method: 'GET', headers, maxResponseBytes: 1_024 }],
      [epoch, '/v1/intake/seat-self/password/receipt', { method: 'GET', headers, maxResponseBytes: 1_024 }],
    ]);
    epoch++;
    await expect(invoke(event, change)).resolves.toEqual({ phase: 'unavailable' });
    await expect(invoke(event, { action: 'recover' })).resolves.toEqual({ phase: 'unavailable' });
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'ready' });
  } finally { dispose(); }
});


it.each(['success', 'transport-failure'] as const)('projects the active write when an earlier capability probe finishes with %s', async completion => {
  const frame = { parent: null };
  const dashboard = { id: 1, mainFrame: frame, isDestroyed: () => false, getURL: () => 'http://127.0.0.1:5173/?role=dashboard' } as unknown as WebContents;
  const event = { sender: dashboard, senderFrame: frame } as IpcMainInvokeEvent;
  type TransportResult = Awaited<ReturnType<ProductSession['request']>>;
  let finishProbe!: (result: TransportResult) => void;
  let failProbe!: (error: Error) => void;
  const probe = new Promise<TransportResult>((resolve, reject) => { finishProbe = resolve; failProbe = reject; });
  let finishWrite!: (result: TransportResult) => void;
  const write = new Promise<TransportResult>(resolve => { finishWrite = resolve; });
  const request = vi.fn<ProductSession['request']>()
    .mockResolvedValueOnce({ value: { available: true }, status: 200 })
    .mockReturnValueOnce(probe)
    .mockReturnValueOnce(write)
    .mockResolvedValueOnce({ value: { available: false }, status: 200 });
  let epoch = 3;
  const session = { view: () => ({ signedIn: true, sessionEpoch: epoch }), request } as unknown as ProductSession;
  const dispose = registerSeatSelfPasswordIpc(session, () => dashboard, () => 'http://127.0.0.1:5173/');
  const invoke = handlers.get('dashboard:seat-self-password')!;
  try {
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'ready' });
    const lateStatus = invoke(event, { action: 'status' });
    const submit = invoke(event, { action: 'change', currentPassword: 'synthetic-current', newPassword: 'synthetic-new' });
    if (completion === 'success') finishProbe({ value: { available: true }, status: 200 });
    else failProbe(new ProductHttpError('UNAVAILABLE'));
    await expect(lateStatus).resolves.toEqual({ phase: 'busy' });
    const reopened = invoke(event, { action: 'recover' });
    finishWrite({ value: { status: 'changed' }, status: 200 });
    await expect(submit).resolves.toEqual({ phase: 'changed' });
    await expect(reopened).resolves.toEqual({ phase: 'changed' });
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'changed' });
    expect(request).toHaveBeenCalledTimes(3);
    epoch++;
    await expect(invoke(event, { action: 'status' })).resolves.toEqual({ phase: 'ineligible' });
  } finally { dispose(); }
});
