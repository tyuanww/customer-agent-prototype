// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { deflateRawSync } from 'node:zlib';
import { registerDashboardContentIpc } from '../../src/main/dashboard-content-ipc';
import {
  dashboardContentCancelInFlight,
  dashboardContentImport,
  dashboardContentPublish,
  dashboardContentSession,
} from '../../src/main/dashboard-content';
import { CONTENT_IMPORT_FAILURE_COPY, CONTENT_PUBLISH_COPY } from '../../src/shared/dashboard-content';
import { observeSessionJob, PERMISSION_DENIAL_MESSAGE, UNRESOLVED_JOB_LABEL, type SessionJobView } from '../../src/shared/product-session';
import { IPC_CHANNELS } from '../../src/shared/ipc-channels';
import { ProductHttpError } from '../../src/main/product-http';
import type { ProductSession } from '../../src/main/product-session';

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, callback: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      handlers.set(name, callback);
    },
  },
}));

const csv = 'scene,script,domain\n洁面用量确认,先确认产品版本,product\n';
const aftersaleCsv = 'scene,script,domain\n过敏安抚,先停用并观察,aftersale\n';
const productBinding = { domain: 'product' as const, source_version_id: 'srcv_product_v1' };

const titled = (title: string, allowed = false) => observeSessionJob({
  title,
  directory: [{ name: title, enabled: true }],
  ...(allowed ? { actions: { query: true, import: true, publish: true, rollback: true } } : {}),
});
const directorJob = titled('客服总监', true);
const agentJob = titled('普通客服');

function fakeSession(
  role: 'agent' | 'coach' | 'owner' | null,
  signedIn = true,
  job: SessionJobView | null = !signedIn || role === null || role === 'coach' ? null : role === 'agent' ? agentJob : directorJob,
): Pick<ProductSession, 'view' | 'request'> {
  return {
    view: () => ({
      ok: true,
      enabled: true,
      signedIn,
      sessionEpoch: 1,
      userId: signedIn ? 'usr_synthetic' : null,
      role,
      authMode: signedIn ? 'mock' : null,
      expiresAt: signedIn ? new Date(Date.now() + 60_000).toISOString() : null,
      displayName: signedIn ? 'synthetic' : null,
      job: signedIn ? job : null,
    }),
    request: vi.fn(),
  };
}

function publishPayload(csvText = csv, bindings: typeof productBinding[] = []) {
  return {
    sourceName: 'draft.csv',
    csvText,
    rows: csvText.includes('aftersale')
      ? [{ scene: '过敏安抚', script: '先停用并观察', domain: 'aftersale' as const }]
      : [{ scene: '洁面用量确认', script: '先确认产品版本', domain: 'product' as const }],
    title: '工作台草稿',
    summary: null,
    sourceBindings: bindings,
  };
}

it('projects session without credentials and fail-closes unsigned dashboard senders', async () => {
  const frame = { parent: null };
  const dashboard = {
    id: 10,
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:5173/?role=dashboard',
    mainFrame: frame,
  } as unknown as WebContents;
  const query = { ...dashboard, id: 1 } as WebContents;
  const session = fakeSession('owner');
  registerDashboardContentIpc(session as ProductSession, () => dashboard, () => 'http://127.0.0.1:5173/');
  const event = (sender: WebContents, senderFrame: unknown = frame) => ({ sender, senderFrame }) as IpcMainInvokeEvent;
  const status = handlers.get(IPC_CHANNELS.DASHBOARD_CONTENT_SESSION)!;
  expect(await status(event(query))).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await status(event(dashboard), { extra: true })).toMatchObject({ ok: false, code: 'VALIDATION' });
  const view = await status(event(dashboard));
  expect(view).toEqual({ ok: true, enabled: true, signedIn: true, sessionEpoch: 1, role: 'owner', displayName: 'synthetic', job: directorJob });
  expect(JSON.stringify(view)).not.toContain('usr_synthetic');
  expect(JSON.stringify(view)).not.toContain('access_token');
});

it('blocks agent publish and coach aftersale before any product HTTP', async () => {
  const agent = fakeSession('agent');
  const coach = fakeSession('coach');
  expect(await dashboardContentPublish(agent, publishPayload())).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
    message: PERMISSION_DENIAL_MESSAGE,
  });
  expect(agent.request).not.toHaveBeenCalled();
  expect(await dashboardContentPublish(coach, publishPayload(aftersaleCsv))).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
    message: UNRESOLVED_JOB_LABEL,
  });
  expect(coach.request).not.toHaveBeenCalled();
  expect(await dashboardContentPublish(null, publishPayload())).toMatchObject({
    ok: false,
    code: 'UNAVAILABLE',
    message: CONTENT_PUBLISH_COPY.noProduct,
  });
});

it('does not call a missing in-flight import a login expiry', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('GONE', 'NOT_FOUND'));
  expect(await dashboardContentCancelInFlight(owner)).toMatchObject({
    ok: false,
    code: 'GONE',
    message: CONTENT_IMPORT_FAILURE_COPY.NO_IN_FLIGHT,
  });
});

it('sweeps in-flight imports through the pinned sentinel id and reports the cancel once the API accepts it', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockResolvedValueOnce({
    status: 200,
    value: { ok: true, import_batch_id: 'imp_actor_in_flight_01', status: 'failed' },
  });
  expect(await dashboardContentCancelInFlight(owner)).toEqual({ ok: true });
  expect(vi.mocked(owner.request)).toHaveBeenCalledTimes(1);
  const call = vi.mocked(owner.request).mock.calls[0];
  expect(call?.[0]).toBe(1);
  expect(call?.[1]).toBe('/v1/content/import/imp_actor_in_flight_01/cancel');
  expect(call?.[2]?.body).toEqual({ reason: 'in-flight-self' });
  expect(typeof call?.[2]?.headers?.['idempotency-key']).toBe('string');
});

it('fail-closes the cancel sweep without a product session instead of reporting a cancel', async () => {
  expect(await dashboardContentCancelInFlight(null)).toMatchObject({
    ok: false,
    code: 'UNAVAILABLE',
    message: CONTENT_PUBLISH_COPY.noProduct,
  });
  const unsigned = fakeSession('owner', false);
  expect(await dashboardContentCancelInFlight(unsigned)).toMatchObject({
    ok: false,
    code: 'UNAUTHORIZED',
    message: CONTENT_PUBLISH_COPY.noSession,
  });
  expect(unsigned.request).not.toHaveBeenCalled();
});

it('refuses a content import when the signed-in job cannot publish', async () => {
  const owner = fakeSession('owner', true, agentJob);
  expect(await dashboardContentImport(owner, {
    sourceName: 'draft.csv',
    csvText: csv,
    sourceBindings: [productBinding],
  })).toMatchObject({ ok: false, code: 'FORBIDDEN', message: PERMISSION_DENIAL_MESSAGE });
  expect(owner.request).not.toHaveBeenCalled();
});

// The plan gives a closed facts window its own sentence. A caller that reports the generic
// denial instead would tell the operator to ask for access when waiting would have worked.
const STALE_SENTENCE = '资料资格过期了，请稍后重试。';

it('shows the stale sentence when the server refuses a publish for a closed facts window', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('FORBIDDEN', STALE_SENTENCE));
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN', message: STALE_SENTENCE });
  // It must not collapse into the other two refusals that share the same code.
  expect(result).not.toMatchObject({ message: PERMISSION_DENIAL_MESSAGE });
  expect(result).not.toMatchObject({ message: '当前身份不能执行此操作' });
});

it('shows the stale sentence when the server refuses an import for a closed facts window', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('FORBIDDEN', STALE_SENTENCE));
  const result = await dashboardContentImport(owner, {
    sourceName: 'draft.csv',
    csvText: csv,
    sourceBindings: [productBinding],
  });
  expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN', message: STALE_SENTENCE });
  expect(result).not.toMatchObject({ message: PERMISSION_DENIAL_MESSAGE });
});

it('does not invent source bindings and never returns a fake success', async () => {
  const owner = fakeSession('owner');
  expect(dashboardContentSession(null)).toEqual({
    ok: true, enabled: false, signedIn: false, role: null, displayName: null, job: null,
  });
  expect(await dashboardContentImport(owner, {
    sourceName: 'draft.csv',
    csvText: csv,
    sourceBindings: [],
  })).toMatchObject({
    ok: false,
    code: 'VALIDATION',
    message: CONTENT_PUBLISH_COPY.missingBindings,
  });
  expect(owner.request).not.toHaveBeenCalled();
  expect(await dashboardContentPublish(owner, publishPayload(csv, []))).toMatchObject({
    ok: false,
    code: 'VALIDATION',
    message: CONTENT_PUBLISH_COPY.missingBindings,
  });
  expect(owner.request).not.toHaveBeenCalled();
});

it('imports and publishes with the product token when the role gate and bindings pass', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 202,
      value: { import_batch_id: 'imp_owner_1', status: 'validating', source_binding_hash: 'a'.repeat(64) },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { import_batch_id: 'imp_owner_1', status: 'staged' },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { release_id: 'rel_1', release_seq: 2, announcement_id: 'ann_1', source_binding_hash: 'a'.repeat(64) },
    });
  const published = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(published).toEqual({
    ok: true, releaseId: 'rel_1', releaseSeq: 2, publisherDisplayName: 'synthetic',
    summary: '产品已更新 · 活动沿用 · 售前沿用 · 售后沿用',
  });
  expect(owner.request).toHaveBeenCalledTimes(3);
  expect(vi.mocked(owner.request).mock.calls[0]?.[1]).toBe('/v1/content/import');
  expect(vi.mocked(owner.request).mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 30_000 });
  expect(vi.mocked(owner.request).mock.calls[0]?.[2]?.form).toBeInstanceOf(FormData);
  expect(vi.mocked(owner.request).mock.calls[1]?.[1]).toBe('/v1/content/import/imp_owner_1');
  expect(vi.mocked(owner.request).mock.calls[2]?.[1]).toBe('/v1/content/publish');
  expect(vi.mocked(owner.request).mock.calls[2]?.[2]?.body).toMatchObject({
    import_batch_id: 'imp_owner_1',
    title: '工作台草稿',
    summary: '产品已更新 · 活动沿用 · 售前沿用 · 售后沿用',
  });
  expect(JSON.stringify(published)).not.toContain('Bearer');
});

it('still returns the release when post-publish hydrate refresh throws', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 202,
      value: { import_batch_id: 'imp_owner_2', status: 'validating', source_binding_hash: 'a'.repeat(64) },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { import_batch_id: 'imp_owner_2', status: 'staged' },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { release_id: 'rel_2', release_seq: 3, announcement_id: 'ann_2', source_binding_hash: 'a'.repeat(64) },
    });
  const afterPublish = vi.fn(async () => {
    throw new Error('announce down');
  });
  const published = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]), afterPublish);
  expect(published).toEqual({
    ok: true, releaseId: 'rel_2', releaseSeq: 3, publisherDisplayName: 'synthetic',
    summary: '产品已更新 · 活动沿用 · 售前沿用 · 售后沿用',
  });
  expect(afterPublish).toHaveBeenCalledWith(1);
});

it('emits one durable release invalidation and replays the original Dashboard receipt', async () => {
  const frame = { parent: null };
  const dashboard = {
    id: 10,
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:5173/?role=dashboard',
    mainFrame: frame,
    send: vi.fn(),
  } as unknown as WebContents;
  const owner = fakeSession('owner');
  const access = {
    status: 200,
    value: {
      state: 'open',
      accessRevision: 12,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      grants: 'closed',
      accounts: 'closed',
      denyReason: null,
    },
  };
  vi.mocked(owner.request)
    .mockResolvedValueOnce(access)
    .mockResolvedValueOnce({
      status: 202,
      value: { import_batch_id: 'imp_owner_replay', status: 'validating', source_binding_hash: 'a'.repeat(64) },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { import_batch_id: 'imp_owner_replay', status: 'staged' },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { release_id: 'rel_owner_replay', release_seq: 4, announcement_id: 'ann_owner_replay' },
    })
    .mockResolvedValueOnce(access);
  const afterPublish = vi.fn(async () => ({
    presale: 1,
    campaign: 1,
    aftersale: 1,
    product: 2,
  } as const));
  registerDashboardContentIpc(
    owner as ProductSession,
    () => dashboard,
    () => 'http://127.0.0.1:5173/',
    afterPublish,
  );
  const event = { sender: dashboard, senderFrame: frame } as IpcMainInvokeEvent;
  const publish = handlers.get(IPC_CHANNELS.DASHBOARD_CONTENT_PUBLISH)!;
  const request = publishPayload(csv, [productBinding]);
  const first = await publish(event, request);
  const second = await publish(event, request);
  expect(first).toMatchObject({ ok: true, releaseId: 'rel_owner_replay' });
  expect(second).toEqual(first);
  expect(afterPublish).toHaveBeenCalledTimes(1);
  expect(vi.mocked(owner.request).mock.calls.filter((call) => call[1] === '/v1/content/publish')).toHaveLength(1);
});

it('stops an unresolved job before the request and does not say the owner-only sentence', async () => {
  const coach = fakeSession('coach');
  const result = await dashboardContentPublish(coach, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
    message: UNRESOLVED_JOB_LABEL,
  });
  expect(result).not.toMatchObject({ message: CONTENT_PUBLISH_COPY.ownerPublish });
  expect(coach.request).not.toHaveBeenCalled();
});

it('keeps a source snapshot mismatch on its own sentence', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('FORBIDDEN', 'SOURCE_SNAPSHOT_MISMATCH'));
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
    message: CONTENT_IMPORT_FAILURE_COPY.SOURCE_SNAPSHOT_MISMATCH,
  });
  expect(result).not.toMatchObject({ message: CONTENT_PUBLISH_COPY.ownerPublish });
});

it('does not relabel a reasonless refusal as the owner-only sentence', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('FORBIDDEN'));
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN', message: '当前身份不能执行此操作' });
  expect(result).not.toMatchObject({ message: CONTENT_PUBLISH_COPY.ownerPublish });
});

it('shows the source denial instead of the owner-only sentence', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('FORBIDDEN', 'SOURCE_NOT_ELIGIBLE'));
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({
    ok: false,
    code: 'FORBIDDEN',
    message: CONTENT_PUBLISH_COPY.sourceIneligible,
  });
});

it('names a question identity conflict as its own problem instead of an in-flight draft', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request).mockRejectedValueOnce(new ProductHttpError('VALIDATION', 'QUESTION_IDENTITY_CONFLICT'));
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({
    ok: false,
    code: 'VALIDATION',
    message: CONTENT_IMPORT_FAILURE_COPY.QUESTION_IDENTITY_CONFLICT,
  });
  expect((result as Readonly<{ message: string }>).message)
    .not.toBe(CONTENT_IMPORT_FAILURE_COPY.IMPORT_IN_FLIGHT);
});

it('keeps the in-flight copy for the reasonless enqueue single-flight conflict', async () => {
  // sendConflict() sends no details, so the gate reaches the desktop as a bare CONFLICT.
  const inFlight = fakeSession('owner');
  vi.mocked(inFlight.request).mockRejectedValueOnce(new ProductHttpError('CONFLICT'));
  expect(await dashboardContentPublish(inFlight, publishPayload(csv, [productBinding]))).toMatchObject({
    ok: false,
    code: 'CONFLICT',
    message: CONTENT_IMPORT_FAILURE_COPY.IMPORT_IN_FLIGHT,
  });
});

function zipLocal(name: string, payload: Buffer): Buffer {
  const nameBytes = Buffer.from(name, 'utf8');
  const compressed = deflateRawSync(payload);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(payload.length, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  return Buffer.concat([header, nameBytes, compressed]);
}

function workbookBytes(): Buffer {
  const shared = Buffer.from(
    '<?xml version="1.0"?><sst><si><t>快捷短语</t></si><si><t>产品话术</t></si><si><t>面膜紫适用人群</t></si><si><t>亲亲这是话术</t></si></sst>',
  );
  const sheet = Buffer.from(
    '<?xml version="1.0"?><worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>'
    + '</sheetData></worksheet>',
  );
  const workbookXml = Buffer.from(
    '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="产品话术" r:id="rId1"/></sheets></workbook>',
  );
  const rels = Buffer.from(
    '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  return Buffer.concat([
    zipLocal('xl/sharedStrings.xml', shared),
    zipLocal('xl/worksheets/sheet1.xml', sheet),
    zipLocal('xl/workbook.xml', workbookXml),
    zipLocal('xl/_rels/workbook.xml.rels', rels),
  ]);
}

it('parses xlsx through the dashboard content parse channel and fail-closes unsigned senders', async () => {
  const frame = { parent: null };
  const dashboard = {
    id: 10,
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:5173/?role=dashboard',
    mainFrame: frame,
  } as unknown as WebContents;
  const query = { ...dashboard, id: 1 } as WebContents;
  registerDashboardContentIpc(
    fakeSession('coach') as ProductSession,
    () => dashboard,
    () => 'http://127.0.0.1:5173/',
  );
  const event = (sender: WebContents, senderFrame: unknown = frame) => (
    { sender, senderFrame } as IpcMainInvokeEvent
  );
  const parse = handlers.get(IPC_CHANNELS.DASHBOARD_CONTENT_PARSE)!;
  const payload = {
    sourceName: '【FAQ】MENOKIN话术.xlsx',
    bytes: new Uint8Array(workbookBytes()),
  };
  expect(await parse(event(query), payload)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await parse(event(dashboard))).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(await parse(event(dashboard), payload, { extra: true })).toMatchObject({
    ok: false,
    code: 'VALIDATION',
  });
  const parsed = await parse(event(dashboard), payload);
  expect(parsed).toMatchObject({
    ok: true,
    sourceName: '【FAQ】MENOKIN话术.xlsx',
    rows: [{ scene: '面膜紫适用人群', script: '亲亲这是话术', domain: 'product' }],
  });
});

it('posts frozen contract csv and rewrites xlsx filenames when stack bindings match', async () => {
  const owner = fakeSession('owner');
  const stackBinding = { domain: 'product' as const, source_version_id: 'srcv_stack_product_v1' };
  vi.mocked(owner.request).mockResolvedValueOnce({
    status: 202,
    value: { import_batch_id: 'imp_owner_xlsx', status: 'validating', source_binding_hash: 'a'.repeat(64) },
  });
  const imported = await dashboardContentImport(owner, {
    sourceName: '【FAQ】MENOKIN话术.xlsx',
    csvText: csv,
    sourceBindings: [stackBinding],
  });
  expect(imported).toEqual({ ok: true, importBatchId: 'imp_owner_xlsx' });
  const form = vi.mocked(owner.request).mock.calls[0]?.[2]?.form as FormData;
  const file = form.get('file') as File;
  expect(file).toBeInstanceOf(Blob);
  expect(file.name).toBe('【FAQ】MENOKIN话术.csv');
  const text = await file.text();
  expect(text).toContain('script_id,category,title,answer_text,source_version_id,source_ref,question_text');
  expect(text).toMatch(/upl[0-9a-f]{16},product,/u);
  expect(text).toContain('srcv_stack_product_v1,SRC-STACK-PRODUCT');
  expect(text).not.toMatch(/^scene,script,domain/u);
});

it('does not publish when import validation fails', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 202,
      value: { import_batch_id: 'imp_owner_fail', status: 'validating', source_binding_hash: 'a'.repeat(64) },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { import_batch_id: 'imp_owner_fail', status: 'failed' },
    });
  const result = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(result).toMatchObject({ ok: false, code: 'CONFLICT' });
  expect(owner.request).toHaveBeenCalledTimes(2);
  expect(vi.mocked(owner.request).mock.calls.some((call) => call[1] === '/v1/content/publish')).toBe(false);
});

it('publishes after import becomes staged', async () => {
  const owner = fakeSession('owner');
  vi.mocked(owner.request)
    .mockResolvedValueOnce({
      status: 202,
      value: { import_batch_id: 'imp_review_1', status: 'validating', source_binding_hash: 'a'.repeat(64) },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { import_batch_id: 'imp_review_1', status: 'staged' },
    })
    .mockResolvedValueOnce({
      status: 200,
      value: { release_id: 'rel_review', release_seq: 4, announcement_id: 'ann_r', source_binding_hash: 'a'.repeat(64) },
    });
  const published = await dashboardContentPublish(owner, publishPayload(csv, [productBinding]));
  expect(published).toEqual({
    ok: true, releaseId: 'rel_review', releaseSeq: 4, publisherDisplayName: 'synthetic',
    summary: '产品已更新 · 活动沿用 · 售前沿用 · 售后沿用',
  });
  expect(vi.mocked(owner.request).mock.calls.map((call) => call[1])).toEqual([
    '/v1/content/import',
    '/v1/content/import/imp_review_1',
    '/v1/content/publish',
  ]);
});

it('revokes the product session only for the dashboard main frame and reports an unconfirmed remote logout', async () => {
  const frame = { parent: null };
  const dashboard = { id: 10, isDestroyed: () => false, getURL: () => 'http://127.0.0.1:5173/?role=dashboard', mainFrame: frame } as unknown as WebContents;
  const query = { ...dashboard, id: 1 } as WebContents;
  const logout = vi.fn(async () => ({ ok: true as const }) as Awaited<ReturnType<ProductSession['logout']>>);
  const session = { ...fakeSession('owner'), logout } as unknown as ProductSession;
  registerDashboardContentIpc(session, () => dashboard, () => 'http://127.0.0.1:5173/');
  const event = (sender: WebContents, senderFrame: unknown = frame) => ({ sender, senderFrame }) as IpcMainInvokeEvent;
  const handler = handlers.get(IPC_CHANNELS.DASHBOARD_LOGOUT)!;
  expect(await handler(event(query))).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await handler(event(dashboard, { parent: frame }))).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(await handler(event(dashboard), 'token')).toMatchObject({ ok: false, code: 'VALIDATION' });
  expect(logout).not.toHaveBeenCalled();
  expect(await handler(event(dashboard))).toEqual({ ok: true });
  expect(logout).toHaveBeenCalledTimes(1);
  logout.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE', sessionEpoch: 2 } as unknown as Awaited<ReturnType<ProductSession['logout']>>);
  expect(await handler(event(dashboard))).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: '已退出本机，服务端退出未确认。' });
  logout.mockRejectedValueOnce(new Error('boom'));
  expect(await handler(event(dashboard))).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: '退出未完成，请重试。' });
});
