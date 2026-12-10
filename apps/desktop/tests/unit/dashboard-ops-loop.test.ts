// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { registerDashboardOpsLoopIpc } from '../../src/main/dashboard-ops-loop-ipc';
import {
  dashboardQuestionRates,
  dashboardRetrievalMetrics,
  dashboardScriptDelete,
  dashboardSoftwareCatalog,
  dashboardSoftwareOpenDownload,
  dashboardSopCatalog,
  dashboardSopDelete,
  dashboardSopImport,
  dashboardSopPatch,
} from '../../src/main/dashboard-ops-loop';
import {
  isDashboardOpsFailure,
  isSoftwareDownloadUrl,
  OPS_LOOP_COPY,
  SOP_UPLOAD_MAX_BYTES,
} from '../../src/shared/dashboard-ops-loop';
import { IPC_CHANNELS } from '../../src/shared/ipc-channels';
import { ProductHttp, ProductHttpError } from '../../src/main/product-http';
import { ProductSession } from '../../src/main/product-session';
import { observeSessionJob, UNRESOLVED_JOB_LABEL, type JobSnapshot } from '../../src/shared/product-session';

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, callback: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      handlers.set(name, callback);
    },
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

const sourcePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/main/dashboard-ops-loop.ts',
);

const release = Object.freeze({
  version: '0.3.17',
  platform: 'mac-universal' as const,
  sha256: 'a'.repeat(64),
  download_url: 'https://example.com/app.dmg',
  created_at: '2026-09-21T00:00:00.000Z',
  signed: false,
});

const sopNode = Object.freeze({
  node_id: 'n1',
  parent_node_id: null,
  title: '停手',
  body: '先停手',
  sort_key: 0,
  version: 1,
  lifecycle: 'active' as const,
});

function sessionThatMayUpload(role: 'coach' | 'owner', title = '客服总监') {
  const session = fakeSession(role);
  const job = observeSessionJob({ title, directory: [{ name: title, enabled: true }] });
  return { ...session, view: () => ({ ...session.view(), job }) };
}

function fakeSession(
  role: 'agent' | 'coach' | 'owner' | null,
  signedIn = true,
  enabled = true,
): Pick<ProductSession, 'view' | 'request'> {
  return {
    view: () => ({
      ok: true,
      enabled,
      signedIn,
      sessionEpoch: 1,
      userId: signedIn ? 'usr_synthetic' : null,
      role,
      authMode: signedIn ? 'mock' : null,
      expiresAt: signedIn ? new Date(Date.now() + 60_000).toISOString() : null,
      displayName: signedIn ? 'synthetic' : null,
      job: null,
    }),
    request: vi.fn(),
  };
}

function trustedDashboard() {
  const frame = { parent: null };
  const dashboard = {
    id: 10,
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:5173/?role=dashboard',
    mainFrame: frame,
  } as unknown as WebContents;
  const query = { ...dashboard, id: 1 } as WebContents;
  const event = (sender: WebContents, senderFrame: unknown = frame) => (
    { sender, senderFrame } as IpcMainInvokeEvent
  );
  return { dashboard, query, event };
}

it('fail-closes unsigned dashboard senders and extra IPC args', async () => {
  const { dashboard, query, event } = trustedDashboard();
  const session = fakeSession('owner');
  registerDashboardOpsLoopIpc(session as ProductSession, () => dashboard, () => 'http://127.0.0.1:5173/');
  const catalog = handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOP_CATALOG)!;
  expect(await catalog(event(query))).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await catalog(event(dashboard), { extra: true })).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(session.request).not.toHaveBeenCalled();

  vi.mocked(session.request).mockResolvedValueOnce({
    status: 200,
    value: { product_session_id: 'default', items: [] },
  });
  const view = await catalog(event(dashboard));
  expect(view).toEqual({
    ok: true, productSessionId: 'default', items: [],
  });
  expect(JSON.stringify(view)).not.toContain('usr_synthetic');

  registerDashboardOpsLoopIpc(session as ProductSession, () => null, () => 'http://127.0.0.1:5173/');
  expect(await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOP_CATALOG)!(event(dashboard)))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' });
});

it('lets an agent read the SOP catalog and still blocks writes', async () => {
  const agent = fakeSession('agent');
  vi.mocked(agent.request)
    .mockResolvedValueOnce({
      status: 200,
      value: { product_session_id: 'default', items: [] },
    })
    .mockRejectedValueOnce(new ProductHttpError('FORBIDDEN'));
  expect(await dashboardSopCatalog(agent)).toMatchObject({ ok: true, items: [] });
  expect(await dashboardSopImport(agent, 'node_id,parent_node_id,title,body,sort_key\nn1,,停手,先停,0\n'))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(vi.mocked(agent.request).mock.calls[1]?.[1]).toBe('/v1/sop/import');

  const coach = fakeSession('coach');
  expect(await dashboardSoftwareCatalog(coach)).toMatchObject({
    ok: false, code: 'FORBIDDEN', message: OPS_LOOP_COPY.forbidden,
  });
  expect(await dashboardScriptDelete(coach, { scriptId: 'script-1', expectedVersion: 1 }))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(coach.request).not.toHaveBeenCalled();

  expect(await dashboardSopCatalog(null)).toMatchObject({
    ok: false, code: 'UNAVAILABLE', message: OPS_LOOP_COPY.noProduct,
  });
  const owner = fakeSession('owner');
  expect(await dashboardSopImport(owner, '   ')).toMatchObject({
    ok: false, code: 'VALIDATION',
  });
  expect(await dashboardSopImport(
    owner,
    'node_id,parent_node_id,title,body,sort_key\nn1,,过敏处理,继续使用即可,0\n',
  )).toMatchObject({
    ok: false, code: 'VALIDATION', message: OPS_LOOP_COPY.allergyStop,
  });
  expect(await dashboardSopPatch(owner, {
    nodeId: 'n1', expectedVersion: 1, title: '过敏处理', body: '继续使用即可',
  })).toMatchObject({
    ok: false, code: 'VALIDATION', message: OPS_LOOP_COPY.allergyStop,
  });
  expect(owner.request).not.toHaveBeenCalled();
  expect(await dashboardSopPatch(owner, { nodeId: 'n1' })).toMatchObject({
    ok: false, code: 'VALIDATION',
  });
});

it('keeps GONE software current as empty current and never mentions latest.yml', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({ status: 200, value: { items: [release] } })
    .mockRejectedValueOnce(new ProductHttpError('GONE'));
  const catalog = await dashboardSoftwareCatalog(owner);
  expect(catalog).toMatchObject({
    ok: true,
    current: null,
    items: [{ version: '0.3.17', downloadUrl: 'https://example.com/app.dmg', signed: false }],
  });
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/software/releases');
  expect(vi.mocked(owner.request).mock.calls[1]?.[1]).toBe('/v1/software/releases/current');
  expect(JSON.stringify(catalog)).not.toContain('latest.yml');
  expect(readFileSync(sourcePath, 'utf8')).not.toContain('latest.yml');
});

it('imports SOP against default session and keeps script mutate in pending_review', async () => {
  const owner = sessionThatMayUpload('owner', 'AI赋能工程师');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 202,
      value: { ok: true, product_session_id: 'default', node_count: 1 },
    })
    .mockResolvedValueOnce({ status: 200, value: sopNode })
    .mockResolvedValueOnce({
      status: 200,
      value: {
        ok: true, script_id: 'script-1', mutation_id: 'smut_1', review_status: 'pending_review',
      },
    });
  expect(await dashboardSopImport(owner, 'node_id,parent_node_id,title,body,sort_key\nn1,,停手,先停手,0\n'))
    .toEqual({ ok: true, productSessionId: 'default', nodeCount: 1 });
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/sop/import');
  expect(vi.mocked(owner.request).mock.calls[0]?.[2]?.headers?.['idempotency-key']).toEqual(expect.any(String));

  expect(await dashboardSopPatch(owner, { nodeId: 'n1', expectedVersion: 1, title: '停手' }))
    .toMatchObject({ nodeId: 'n1', version: 1, lifecycle: 'active' });
  expect(vi.mocked(owner.request).mock.calls[1]?.[1]).toBe('/v1/sop/nodes/n1');
  expect(vi.mocked(owner.request).mock.calls[1]?.[2]?.method).toBe('PATCH');

  const deleted = await dashboardScriptDelete(owner, { scriptId: 'script-1', expectedVersion: 1 });
  expect(deleted).toEqual({
    ok: true, scriptId: 'script-1', mutationId: 'smut_1', reviewStatus: 'pending_review',
  });
  expect(vi.mocked(owner.request).mock.calls[2]?.[1]).toBe('/v1/content/scripts/script-1');
  expect(vi.mocked(owner.request).mock.calls[2]?.[2]?.method).toBe('DELETE');
  expect(JSON.stringify(deleted)).not.toContain('answer_text');
});

it('requests last_7d retrieval metrics through product HTTP and IPC', async () => {
  const coach = fakeSession('coach');
  vi.mocked(coach.request).mockResolvedValueOnce({
    status: 200,
    value: {
      no_hit_rate: 0.25,
      copy_complete_rate: 0.5,
      open_task_count: 3,
      current_release_script_count: 12,
      window: 'last_7d',
      release_id: 'rel_7',
    },
  });
  expect(await dashboardRetrievalMetrics(coach, 'last_7d')).toEqual({
    ok: true,
    noHitRate: 0.25,
    copyCompleteRate: 0.5,
    openTaskCount: 3,
    currentReleaseScriptCount: 12,
    window: 'last_7d',
    releaseId: 'rel_7',
  });
  expect(vi.mocked(coach.request).mock.calls[0]?.[1]).toBe('/v1/metrics/retrieval?window=last_7d');

  const { dashboard, event } = trustedDashboard();
  const session = fakeSession('owner');
  registerDashboardOpsLoopIpc(session as ProductSession, () => dashboard, () => 'http://127.0.0.1:5173/');
  vi.mocked(session.request).mockResolvedValueOnce({
    status: 200,
    value: {
      no_hit_rate: 0.1,
      copy_complete_rate: 0.2,
      open_task_count: 1,
      current_release_script_count: 8,
      window: 'last_7d',
      release_id: null,
    },
  });
  const retrieval = handlers.get(IPC_CHANNELS.DASHBOARD_OPS_RETRIEVAL)!;
  expect(await retrieval(event(dashboard), 'last_7d')).toMatchObject({
    ok: true, window: 'last_7d', noHitRate: 0.1, releaseId: null,
  });
  expect(vi.mocked(session.request).mock.calls[0]?.[1]).toBe('/v1/metrics/retrieval?window=last_7d');
  expect(await retrieval(event(dashboard), 'all_time')).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(vi.mocked(session.request).mock.calls).toHaveLength(1);
});

it('maps software list 404 to NOT_FOUND for the whole catalog', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValue(new ProductHttpError('GONE'));
  const catalog = await dashboardSoftwareCatalog(owner);
  expect(catalog).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(vi.mocked(owner.request).mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/software/releases');
  expect(JSON.stringify(catalog)).not.toContain('latest.yml');
});

it('deletes SOP and maps session and HTTP failures without leaking product copy', async () => {
  expect(isDashboardOpsFailure({ ok: false, code: 'VALIDATION', message: '请求内容无效' })).toBe(true);
  expect(isDashboardOpsFailure({ ok: false, code: 'VALIDATION', message: '' })).toBe(false);
  expect(isDashboardOpsFailure({ ok: true, nodeId: 'n1' })).toBe(false);

  const unsigned = fakeSession(null, false);
  expect(await dashboardSopCatalog(unsigned)).toMatchObject({
    ok: false, code: 'UNAUTHORIZED', message: OPS_LOOP_COPY.noSession,
  });
  expect(unsigned.request).not.toHaveBeenCalled();

  const disabled = fakeSession('owner', true, false);
  expect(await dashboardSoftwareCatalog(disabled)).toMatchObject({
    ok: false, code: 'UNAVAILABLE', message: OPS_LOOP_COPY.noProduct,
  });
  expect(disabled.request).not.toHaveBeenCalled();

  expect(await dashboardSopDelete(fakeSession('owner'), null)).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(await dashboardSopImport(fakeSession('owner'), 'n'.repeat(SOP_UPLOAD_MAX_BYTES + 1)))
    .toMatchObject({ ok: false, code: 'VALIDATION' });

  const owner = sessionThatMayUpload('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 200,
      value: { ...sopNode, version: 2, lifecycle: 'deleted' },
    })
    .mockRejectedValueOnce(new ProductHttpError('STALE'))
    .mockRejectedValueOnce(new ProductHttpError('RATE_LIMITED'))
    .mockRejectedValueOnce(new Error('ECONNRESET'));
  expect(await dashboardSopDelete(owner, { nodeId: 'n1', expectedVersion: 1 })).toEqual({
    nodeId: 'n1',
    parentNodeId: null,
    title: '停手',
    body: '先停手',
    sortKey: 0,
    version: 2,
    lifecycle: 'deleted',
  });
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/sop/nodes/n1');
  expect(vi.mocked(owner.request).mock.calls[0]?.[2]?.method).toBe('DELETE');

  expect(await dashboardSopCatalog(owner)).toMatchObject({
    ok: false, code: 'UNAVAILABLE', message: OPS_LOOP_COPY.unavailable,
  });
  expect(await dashboardSopCatalog(owner)).toMatchObject({
    ok: false, code: 'RATE_LIMITED', message: '操作过于频繁，请稍后重试',
  });
  expect(await dashboardSopCatalog(owner)).toMatchObject({
    ok: false, code: 'UNAVAILABLE', message: OPS_LOOP_COPY.unavailable,
  });
});

it('invokes remaining ops IPC channels and keeps a present software current without latest.yml', async () => {
  const { dashboard, event } = trustedDashboard();
  const session = sessionThatMayUpload('owner');
  registerDashboardOpsLoopIpc(session as ProductSession, () => dashboard, () => 'http://127.0.0.1:5173/');
  vi.mocked(session.request)
    .mockResolvedValueOnce({
      status: 200,
      value: {
        state: 'open',
        accessRevision: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        grants: 'closed',
        accounts: 'closed',
        denyReason: null,
      },
    })
    .mockResolvedValueOnce({
      status: 202,
      value: { ok: true, product_session_id: 'default', node_count: 1 },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: {
        state: 'open',
        accessRevision: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        grants: 'closed',
        accounts: 'closed',
        denyReason: null,
      },
    })
    .mockResolvedValueOnce({ status: 200, value: { ...sopNode, lifecycle: 'deleted', version: 3 } })
    .mockResolvedValueOnce({ status: 200, value: { items: [release] } })
    .mockResolvedValueOnce({ status: 200, value: release });

  const imported = await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOP_IMPORT)!(
    event(dashboard),
    'node_id,parent_node_id,title,body,sort_key\nn1,,停手,先停手,0\n',
  );
  expect(imported).toEqual({ ok: true, productSessionId: 'default', nodeCount: 1 });

  expect(await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOP_DELETE)!(
    event(dashboard),
    { nodeId: 'n1', expectedVersion: 1 },
  )).toMatchObject({ nodeId: 'n1', lifecycle: 'deleted', version: 3 });

  const catalog = await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE)!(event(dashboard));
  expect(catalog).toMatchObject({
    ok: true,
    current: { version: '0.3.17', signed: false, downloadUrl: 'https://example.com/app.dmg' },
  });
  expect(JSON.stringify(catalog)).not.toContain('latest.yml');

  expect(await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOP_IMPORT)!(event(dashboard), 12))
    .toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SCRIPT_DELETE)!(event(dashboard)))
    .toMatchObject({ ok: false, code: 'VALIDATION' });

  const rateLimited = fakeSession('owner');
  vi.mocked(rateLimited.request)
    .mockResolvedValueOnce({ status: 200, value: { items: [release] } })
    .mockRejectedValueOnce(new ProductHttpError('RATE_LIMITED'));
  expect(await dashboardSoftwareCatalog(rateLimited)).toMatchObject({
    ok: false, code: 'RATE_LIMITED', message: '操作过于频繁，请稍后重试',
  });
});

it('opens the current https download_url in the system browser and refuses a non-https catalog url', async () => {
  const userinfo = new URL('https://example.com/app.dmg');
  userinfo.username = 'user';
  userinfo.password = 'pass';
  expect(isSoftwareDownloadUrl('https://github.com/tyuanww/customer-agent-prototype/releases/download/v0.3.23/app.dmg')).toBe(true);
  expect(isSoftwareDownloadUrl('http://example.com/app.dmg')).toBe(false);
  expect(isSoftwareDownloadUrl(userinfo.href)).toBe(false);

  const owner = fakeSession('owner');
  const openExternal = vi.fn(async () => undefined);
  vi.mocked(owner.request).mockResolvedValueOnce({ status: 200, value: release });
  expect(await dashboardSoftwareOpenDownload(owner, openExternal)).toEqual({
    ok: true, opened: true, version: '0.3.17',
  });
  expect(openExternal).toHaveBeenCalledWith('https://example.com/app.dmg');
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/software/releases/current');

  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('GONE'));
  expect(await dashboardSoftwareOpenDownload(owner, openExternal)).toMatchObject({
    ok: false, code: 'NOT_FOUND', message: OPS_LOOP_COPY.noSoftwareCurrent,
  });

  const credentialed = Object.freeze({ ...release, download_url: userinfo.href });
  vi.mocked(owner.request).mockResolvedValueOnce({ status: 200, value: credentialed });
  const blocked = vi.fn(async () => undefined);
  expect(await dashboardSoftwareOpenDownload(owner, blocked)).toMatchObject({
    ok: false, code: 'VALIDATION', message: OPS_LOOP_COPY.softwareDownloadNotHttps,
  });
  expect(blocked).not.toHaveBeenCalled();

  const { dashboard, event } = trustedDashboard();
  const ipcSession = fakeSession('owner');
  const ipcOpen = vi.fn(async () => undefined);
  vi.mocked(ipcSession.request).mockResolvedValueOnce({ status: 200, value: release });
  registerDashboardOpsLoopIpc(
    ipcSession as ProductSession,
    () => dashboard,
    () => 'http://127.0.0.1:5173/',
    ipcOpen,
  );
  expect(await handlers.get(IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE_OPEN)!(event(dashboard))).toEqual({
    ok: true, opened: true, version: '0.3.17',
  });
  expect(ipcOpen).toHaveBeenCalledWith('https://example.com/app.dmg');
  expect(JSON.stringify(release)).not.toContain('latest.yml');
});

const sopCsv = 'node_id,parent_node_id,title,body,sort_key\nn1,,停手,先停手,0\n';

async function loginOwner(snapshot: JobSnapshot | null) {
  const token = 't'.repeat(43);
  const stored = { access_token: token, expires_at: new Date(Date.now() + 899_000).toISOString() };
  const paths: string[] = [];
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path === '/v1/auth/login-requests') {
      return Response.json({
        login_id: `login_${'i'.repeat(43)}`,
        authorize_url: 'http://127.0.0.1:4101/authorize?state=s',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      }, { status: 201 });
    }
    if (path.endsWith('/exchange')) return Response.json({ ...stored, token_type: 'Bearer' });
    if (path === '/v1/auth/me') return Response.json({ user_id: 'usr_owner_job', role: 'owner', auth_mode: 'feishu' });
    if (path === '/v1/sop/import') {
      return Response.json({ ok: true, product_session_id: 'default', node_count: 1 }, { status: 202 });
    }
    return new Response('missing', { status: 404 });
  }) as unknown as typeof fetch;
  const session = new ProductSession(
    new ProductHttp('http://127.0.0.1:4100', transport),
    { read: () => null, write: () => undefined, clear: () => undefined },
    { open: async (_operation, authorize) => { await authorize(); } },
    undefined,
    () => snapshot,
  );
  expect(session.view()).toMatchObject({ signedIn: false, job: null });
  const login = await session.login();
  expect(login).toMatchObject({ ok: true, signedIn: true, role: 'owner' });
  return { session, paths, login };
}

it('sends an SOP patch without a local job refusal', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockResolvedValueOnce({ status: 200, value: sopNode });
  expect(await dashboardSopPatch(owner, { nodeId: 'n1', expectedVersion: 1, title: '停手', body: '先停手' }))
    .toMatchObject({ nodeId: 'n1', title: '停手' });
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/sop/nodes/n1');
});

it('refuses SOP import for a signed-in owner whose job cannot upload', async () => {
  const signedOut = new ProductSession(
    new ProductHttp('http://127.0.0.1:4100', vi.fn(async () => new Response('no', { status: 500 })) as unknown as typeof fetch),
    { read: () => null, write: () => undefined, clear: () => undefined },
    { open: async () => undefined },
  );
  expect(signedOut.view()).toMatchObject({ signedIn: false, job: null });
  expect(await dashboardSopImport(signedOut, sopCsv)).toMatchObject({
    ok: false, code: 'UNAUTHORIZED', message: OPS_LOOP_COPY.noSession,
  });

  const agent = await loginOwner({ title: '普通客服', directory: [{ name: '普通客服', enabled: true }] });
  expect(agent.login).toMatchObject({
    job: { status: 'resolved', title: '普通客服', rights: { uploadSop: false } },
  });
  expect(await dashboardSopImport(agent.session, sopCsv)).toEqual({
    ok: true, productSessionId: 'default', nodeCount: 1,
  });
  expect(agent.paths).toContain('/v1/sop/import');

  const missing = await loginOwner(null);
  expect(missing.login).toMatchObject({
    job: { status: 'unresolved', reason: 'missing', label: UNRESOLVED_JOB_LABEL, rights: { uploadSop: false, search: false } },
  });
  expect(await dashboardSopImport(missing.session, sopCsv)).toEqual({
    ok: true, productSessionId: 'default', nodeCount: 1,
  });
  expect(missing.paths).toContain('/v1/sop/import');
  expect(JSON.stringify(await dashboardSopImport(missing.session, sopCsv))).not.toContain('一期发布仅管理员');

  const engineer = await loginOwner({ title: 'AI赋能工程师', directory: [{ name: 'AI赋能工程师', enabled: true }] });
  expect(await dashboardSopImport(engineer.session, sopCsv)).toEqual({
    ok: true, productSessionId: 'default', nodeCount: 1,
  });
  expect(engineer.paths).toContain('/v1/sop/import');
});

it('asks the shop question rates for the chosen window', async () => {
  const coach = fakeSession('coach');
  const start = '2026-03-01T00:00:00.000Z';
  const end = '2026-03-02T00:00:00.000Z';
  vi.mocked(coach.request).mockResolvedValueOnce({
    status: 200,
    value: {
      query_count: 3,
      hit_count: 1,
      no_hit_count: 1,
      other_count: 1,
      inaccuracy_count: 4,
      hit_rate: '0.33333333333333333333',
      no_hit_rate: '0.33333333333333333333',
      inaccuracy_rate: '1.33333333333333333333',
    },
  });
  expect(await dashboardQuestionRates(coach, start, end)).toEqual({
    ok: true,
    queryCount: 3,
    hitCount: 1,
    noHitCount: 1,
    otherCount: 1,
    inaccuracyCount: 4,
    hitRate: '0.33333333333333333333',
    noHitRate: '0.33333333333333333333',
    inaccuracyRate: '1.33333333333333333333',
  });
  expect(vi.mocked(coach.request).mock.calls[0]?.[1]).toBe(
    `/v1/metrics/question?${new URLSearchParams({ start, end })}`,
  );
  expect(await dashboardQuestionRates(fakeSession('agent'), start, end)).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
  });
  vi.mocked(coach.request).mockResolvedValueOnce({
    status: 200,
    value: { query_count: '3', hit_count: 1, no_hit_count: 1, other_count: 1, inaccuracy_count: 0, hit_rate: null, no_hit_rate: null, inaccuracy_rate: null },
  });
  expect(await dashboardQuestionRates(coach, start, end)).toMatchObject({ ok: false, code: 'VALIDATION' });
  vi.mocked(coach.request).mockResolvedValueOnce({
    status: 200,
    value: {
      query_count: 3, hit_count: 1, no_hit_count: 1, other_count: 1, inaccuracy_count: 0,
      hit_rate: `1.${'0'.repeat(64)}`, no_hit_rate: null, inaccuracy_rate: null,
    },
  });
  expect(await dashboardQuestionRates(coach, start, end)).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(coach.request).toHaveBeenCalledTimes(3);

  const { dashboard, event } = trustedDashboard();
  const session = fakeSession('owner');
  registerDashboardOpsLoopIpc(session as ProductSession, () => dashboard, () => 'http://127.0.0.1:5173/');
  const rates = handlers.get(IPC_CHANNELS.DASHBOARD_OPS_QUESTION_RATES)!;
  const day = 24 * 60 * 60 * 1000;
  const windowStart = '2026-01-01T00:00:00.000Z';
  expect(await rates(event(dashboard), 1, windowStart)).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(await rates(event(dashboard), windowStart, '2025-01-01T00:00:00.000Z')).toMatchObject({ ok: false, code: 'VALIDATION' });
  const tooLong = new Date(Date.parse(windowStart) + 366 * day).toISOString();
  expect(await rates(event(dashboard), windowStart, tooLong)).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(session.request).not.toHaveBeenCalled();
  vi.mocked(session.request).mockResolvedValueOnce({
    status: 200,
    value: {
      query_count: 1, hit_count: 1, no_hit_count: 0, other_count: 0, inaccuracy_count: 0,
      hit_rate: '1', no_hit_rate: '0', inaccuracy_rate: '0',
    },
  });
  const under = new Date(Date.parse(windowStart) + 366 * day - 1).toISOString();
  expect(await rates(event(dashboard), windowStart, under)).toMatchObject({ ok: true, queryCount: 1 });
  expect(session.request).toHaveBeenCalledTimes(1);
});
