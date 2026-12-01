import { randomUUID } from 'node:crypto';
import { parseCoachUploadCsv, parseCoachUploadTable } from '../shared/coach-content-upload';
import { frozenImportCsv } from '../shared/content-frozen-import';
import { parseXlsxWorkbook } from './xlsx-first-sheet';
import {
  CONTENT_IMPORT_FAILURE_COPY,
  CONTENT_IMPORT_MAX_BYTES,
  CONTENT_IMPORT_TIMEOUT_MS,
  CONTENT_PUBLISH_COPY,
  ACTOR_IN_FLIGHT_IMPORT_ID,
  contentPublishGate,
  dashboardContentFailure,
  isDashboardContentImportRequest,
  isDashboardContentPublishRequest,
  type DashboardContentFailure,
  type DashboardContentImportRequest,
  type DashboardContentImportResult,
  type DashboardContentPublishResult,
  type DashboardContentRollbackResult,
  type DashboardContentSessionResult,
} from '../shared/dashboard-content';
import { ProductHttpError } from './product-http';
import { PERMISSION_DENIAL_MESSAGE, PRODUCT_ERRORS, UNRESOLVED_JOB_LABEL } from '../shared/product-session';
import type { ProductSession } from './product-session';
import { LIBRARY_DOMAINS, composeLibraryDelta, type LibraryDomainCounts } from '../shared/library-delta';

export type DashboardContentSessionClient = Pick<ProductSession, 'view' | 'request'>;
/** Runs after publish; returns the post-refresh per-domain counts when available (for the receipt deltas). */
export type DashboardContentAfterPublish = (sessionEpoch: number) => Promise<LibraryDomainCounts | null>;
export type DashboardContentOperationBoundary = Readonly<{
  signal: AbortSignal;
  beginCommit(): void;
}>;

function asFailure(error: unknown): DashboardContentFailure {
  if (!(error instanceof ProductHttpError)) return dashboardContentFailure('UNAVAILABLE');
  if (error.code === 'SOURCE_GATE_NOT_READY' || error.code === 'CLIPBOARD_FAILED') {
    return dashboardContentFailure('UNAVAILABLE');
  }
  if (error.reason && Object.hasOwn(CONTENT_IMPORT_FAILURE_COPY, error.reason)) {
    const message = CONTENT_IMPORT_FAILURE_COPY[error.reason as keyof typeof CONTENT_IMPORT_FAILURE_COPY];
    const code = error.code === 'FORBIDDEN' || error.code === 'CONFLICT' || error.code === 'VALIDATION'
      ? error.code
      : 'VALIDATION';
    return dashboardContentFailure(code, message);
  }
  // After the release path was fixed to report QUESTION_IDENTITY_CONFLICT as VALIDATION, the
  // only operator-facing CONFLICT left on this path is the enqueue single-flight gate
  // (assert_no_in_flight_content_import). That gate reaches us as a *reasonless* CONFLICT:
  // sendConflict() sends no details, and ConflictErrorEnvelope.details is optional. So the
  // in-flight sentence is keyed on the code, not on a reason that never crosses the wire.
  if (error.code === 'CONFLICT') {
    return dashboardContentFailure('CONFLICT', CONTENT_IMPORT_FAILURE_COPY.IMPORT_IN_FLIGHT);
  }
  if (error.code === 'GONE') {
    return dashboardContentFailure('GONE', CONTENT_IMPORT_FAILURE_COPY.NO_IN_FLIGHT);
  }
  if (error.code === 'FORBIDDEN') {
    if (error.reason === '没有权限，请找人开通。' || error.reason === '资料资格过期了，请稍后重试。') {
      return dashboardContentFailure('FORBIDDEN', error.reason);
    }
    if (error.reason === 'SOURCE_NOT_ELIGIBLE' || error.reason === 'SOURCE_SUSPENDED') {
      return dashboardContentFailure('FORBIDDEN', CONTENT_PUBLISH_COPY.sourceIneligible);
    }
    return dashboardContentFailure('FORBIDDEN');
  }
  if (error.code === 'NO_GRANT' || error.code === 'FACTS_EXPIRED' || error.code === 'CONSENT_REQUIRED') {
    return dashboardContentFailure('FORBIDDEN', PRODUCT_ERRORS[error.code]);
  }
  return dashboardContentFailure(error.code);
}

function importFileName(sourceName: string): string {
  const trimmed = sourceName.trim();
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.xlsx')) return trimmed;
  return `${trimmed}.csv`;
}

function importCsvText(
  rows: readonly { scene: string; script: string; domain?: 'presale' | 'campaign' | 'aftersale' | 'product' }[],
  csvText: string,
  bindings: DashboardContentImportRequest['sourceBindings'],
): string | null {
  return frozenImportCsv(rows, bindings) ?? (csvText.trim().length > 0 ? csvText : null);
}

function buildImportForm(csvText: string, sourceName: string, bindings: DashboardContentImportRequest['sourceBindings']): FormData {
  const form = new FormData();
  form.set('file', new Blob([csvText], { type: 'text/csv' }), importFileName(sourceName).replace(/\.xlsx$/i, '.csv'));
  form.set(
    'source_bindings',
    JSON.stringify(bindings.map((binding) => ({
      domain: binding.domain,
      source_version_id: binding.source_version_id,
    }))),
  );
  return form;
}

const IMPORT_BATCH_ID = /^imp_[A-Za-z0-9_-]{1,128}$/;
const IMPORT_READY = new Set(['staged', 'publishing', 'published']);
const IMPORT_DEAD = new Set(['failed', 'rolled_back']);
const IMPORT_POLL_MS = 1_500;
const IMPORT_POLL_BUDGET_MS = CONTENT_IMPORT_TIMEOUT_MS;

function parseImportBatchId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.import_batch_id !== 'string' || !IMPORT_BATCH_ID.test(record.import_batch_id)) return null;
  if (record.status !== 'validating') return null;
  return record.import_batch_id;
}

function parseImportStatus(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const status = (value as Record<string, unknown>).status;
  return typeof status === 'string' ? status : null;
}

async function waitUntilImportStaged(
  client: DashboardContentSessionClient,
  epoch: number,
  importBatchId: string,
  signal?: AbortSignal,
): Promise<true | DashboardContentFailure> {
  if (!IMPORT_BATCH_ID.test(importBatchId)) return dashboardContentFailure('VALIDATION');
  const path = `/v1/content/import/${importBatchId}`;
  const deadline = Date.now() + IMPORT_POLL_BUDGET_MS;
  while (Date.now() <= deadline) {
    signal?.throwIfAborted();
    let result: Awaited<ReturnType<DashboardContentSessionClient['request']>>;
    try {
      result = await client.request(epoch, path, { timeoutMs: 5_000, ...(signal ? { signal } : {}) });
    } catch (error) {
      if (error instanceof ProductHttpError && error.code === 'RATE_LIMITED') {
        if (Date.now() + IMPORT_POLL_MS > deadline) break;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, IMPORT_POLL_MS);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        });
        continue;
      }
      throw error;
    }
    const status = parseImportStatus(result.value);
    if (status && IMPORT_READY.has(status)) return true;
    if (status && IMPORT_DEAD.has(status)) return dashboardContentFailure('CONFLICT');
    if (status !== 'validating') return dashboardContentFailure('UNAVAILABLE');
    if (Date.now() + IMPORT_POLL_MS > deadline) break;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, IMPORT_POLL_MS);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    });
  }
  return dashboardContentFailure('UNAVAILABLE');
}

function parsePublishRelease(value: unknown): { releaseId: string; releaseSeq: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.release_id !== 'string' || record.release_id.length < 1) return null;
  const seq = typeof record.release_seq === 'string' ? Number(record.release_seq) : record.release_seq;
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) return null;
  return { releaseId: record.release_id, releaseSeq: seq as number };
}

const XLSX_IMAGE_FAILURE: Readonly<Record<string, string>> = {
  IMAGE_FORMAT_UNSUPPORTED: 'Excel 里有图片不是 PNG 或 JPEG，请另存为这两种格式后重试。',
  IMAGE_LIMIT: 'Excel 里的图片过大：单张不超过 5MiB，合计不超过 8MiB，最多 100 张。',
  IMAGE_MISSING: 'Excel 里有图片文件缺失，请在 Excel 中重新插入图片后重试。',
  IMAGE_DRAWING_MISSING: 'Excel 里有图片文件缺失，请在 Excel 中重新插入图片后重试。',
  IMAGE_RELATIONSHIP_MISSING: 'Excel 里有图片文件缺失，请在 Excel 中重新插入图片后重试。',
  IMAGE_RELATIONSHIP_INVALID: 'Excel 里的图片位置无法识别，请在 Excel 中重新插入图片后重试。',
  IMAGE_ROW_INVALID: 'Excel 里的图片位置无法识别，请在 Excel 中重新插入图片后重试。',
};

export function dashboardContentParseUpload(payload: unknown): ReturnType<typeof parseCoachUploadCsv> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: 'invalid-table', message: '无法解析上传文件。' };
  }
  const record = payload as Record<string, unknown>;
  const bytes = record.bytes instanceof ArrayBuffer
    ? Buffer.from(record.bytes)
    : record.bytes instanceof Uint8Array
      ? Buffer.from(record.bytes)
      : Array.isArray(record.bytes)
        ? Buffer.from(record.bytes as number[])
        : null;
  if (typeof record.sourceName !== 'string' || bytes === null) {
    return { ok: false, code: 'invalid-table', message: '无法解析上传文件。' };
  }
  const sourceName = record.sourceName.trim() || 'upload.xlsx';
  if (bytes.length > CONTENT_IMPORT_MAX_BYTES) {
    return { ok: false, code: 'too-large', message: `文件超过 ${String(CONTENT_IMPORT_MAX_BYTES / (1024 * 1024))}MiB。请缩小表格后重新选择。` };
  }
  let workbook: ReturnType<typeof parseXlsxWorkbook>;
  try {
    workbook = parseXlsxWorkbook(bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    const message = XLSX_IMAGE_FAILURE[reason] ?? 'Excel 未能解析，请确认是 .xlsx 文件后重试。';
    return { ok: false, code: 'binary-workbook', message };
  }
  const parsed = parseCoachUploadTable(workbook.table, sourceName);
  if (!parsed.ok) return parsed;
  const images: { index: number; dataUrl: string }[] = [];
  for (const image of workbook.images) {
    const index = parsed.sourceRows?.indexOf(image.row) ?? -1;
    if (index < 0) return { ok: false, code: 'invalid-table', message: `第 ${String(image.row)} 行有图片，但这一行不会导入。请补全或修改这一行后重试。` };
    images.push({ index, dataUrl: image.dataUrl });
  }
  return { ...parsed, images, notices: [...(parsed.notices ?? []), ...workbook.notices] };
}

export function dashboardContentSession(
  session: DashboardContentSessionClient | null,
): DashboardContentSessionResult {
  if (!session) {
    return Object.freeze({ ok: true, enabled: false, signedIn: false, role: null, displayName: null, job: null });
  }
  const view = session.view();
  return Object.freeze({
    ok: true,
    enabled: view.enabled,
    signedIn: view.signedIn,
    sessionEpoch: view.sessionEpoch,
    role: view.signedIn ? view.role : null,
    displayName: view.signedIn ? view.displayName : null,
    job: view.signedIn ? view.job ?? null : null,
  });
}

async function withSession<T>(
  session: DashboardContentSessionClient | null,
  work: (client: DashboardContentSessionClient, epoch: number) => Promise<T | DashboardContentFailure>,
): Promise<T | DashboardContentFailure> {
  if (!session) return dashboardContentFailure('UNAVAILABLE', CONTENT_PUBLISH_COPY.noProduct);
  const view = session.view();
  if (!view.enabled) return dashboardContentFailure('UNAVAILABLE', CONTENT_PUBLISH_COPY.noProduct);
  if (!view.signedIn || view.role === null) {
    return dashboardContentFailure('UNAUTHORIZED', CONTENT_PUBLISH_COPY.noSession);
  }
  try {
    return await work(session, view.sessionEpoch);
  } catch (error) {
    return asFailure(error);
  }
}

export async function dashboardContentImport(
  session: DashboardContentSessionClient | null,
  payload: unknown,
): Promise<DashboardContentImportResult> {
  if (!isDashboardContentImportRequest(payload)) return dashboardContentFailure('VALIDATION');
  return withSession(session, async (client, epoch) => {
    const view = client.view();
    if (!view.signedIn || view.role === null) {
      return dashboardContentFailure('UNAUTHORIZED', CONTENT_PUBLISH_COPY.noSession);
    }
    if (view.job?.status !== 'resolved' || view.job.actions.import !== true) {
      if (view.job?.status === 'unresolved' && view.job.reason === 'unavailable') {
        return dashboardContentFailure('UNAVAILABLE', view.job.label);
      }
      return dashboardContentFailure(
        'FORBIDDEN',
        view.job?.status === 'resolved' ? PERMISSION_DENIAL_MESSAGE : UNRESOLVED_JOB_LABEL,
      );
    }
    if (payload.sourceBindings.length < 1) {
      return dashboardContentFailure('VALIDATION', CONTENT_PUBLISH_COPY.missingBindings);
    }
    const parsed = parseCoachUploadCsv(payload.csvText, payload.sourceName);
    if (!parsed.ok) return dashboardContentFailure('VALIDATION', parsed.message);
    const frozen = importCsvText(parsed.rows, parsed.csvText, payload.sourceBindings);
    if (!frozen) return dashboardContentFailure('VALIDATION', CONTENT_PUBLISH_COPY.missingBindings);
    const result = await client.request(epoch, '/v1/content/import', {
      form: buildImportForm(frozen, payload.sourceName, payload.sourceBindings),
      timeoutMs: CONTENT_IMPORT_TIMEOUT_MS,
      headers: { 'idempotency-key': randomUUID() },
    });
    const importBatchId = parseImportBatchId(result.value);
    if (!importBatchId) return dashboardContentFailure('UNAVAILABLE');
    return Object.freeze({ ok: true, importBatchId });
  });
}

export async function dashboardContentPublish(
  session: DashboardContentSessionClient | null,
  payload: unknown,
  afterPublish?: DashboardContentAfterPublish,
  operation?: DashboardContentOperationBoundary,
): Promise<DashboardContentPublishResult> {
  if (!isDashboardContentPublishRequest(payload)) return dashboardContentFailure('VALIDATION');
  return withSession(session, async (client, epoch) => {
    const view = client.view();
    if (!view.signedIn || view.role === null) {
      return dashboardContentFailure('UNAUTHORIZED', CONTENT_PUBLISH_COPY.noSession);
    }
    // The renderer sends the rows it actually resolved (including any domain override the
    // operator set). Re-parsing csvText here would silently discard that, so the effective
    // rows are the source of truth; the request validator already proved their shape.
    const frozen = importCsvText(payload.rows, payload.csvText, payload.sourceBindings);
    if (!frozen) return dashboardContentFailure('VALIDATION', CONTENT_PUBLISH_COPY.missingBindings);
    const gate = contentPublishGate({
      productAvailable: true,
      signedIn: true,
      role: view.role,
      job: view.job ?? null,
      rows: payload.rows,
      sourceBindings: payload.sourceBindings,
    });
    if (!gate.allowed) return dashboardContentFailure(gate.code, gate.message);
    const imported = await client.request(epoch, '/v1/content/import', {
      form: buildImportForm(frozen, payload.sourceName, payload.sourceBindings),
      timeoutMs: CONTENT_IMPORT_TIMEOUT_MS,
      headers: { 'idempotency-key': randomUUID() },
      ...(operation ? { signal: operation.signal } : {}),
    });
    const importBatchId = parseImportBatchId(imported.value);
    if (!importBatchId) return dashboardContentFailure('UNAVAILABLE');
    const ready = await waitUntilImportStaged(client, epoch, importBatchId, operation?.signal);
    if (ready !== true) return ready;
    // 四库 delta：本批绑定的域 = 本版已更新；其余 = 本版沿用。条数在 refresh 后用当次 snapshot
    // 内存补拿，拿不到就省略括号数字（不编造）。同一句既进 Announcement.summary，也进回执。
    const boundDomains = new Set(payload.sourceBindings.map((binding) => binding.domain));
    const delta = composeLibraryDelta(
      LIBRARY_DOMAINS.filter((domain) => boundDomains.has(domain)).map((domain) => ({ domain, count: null })),
    );
    operation?.signal.throwIfAborted();
    operation?.beginCommit();
    const published = await client.request(epoch, '/v1/content/publish', {
      body: {
        import_batch_id: importBatchId,
        title: payload.title.trim(),
        summary: delta,
      },
      headers: { 'idempotency-key': randomUUID() },
      ...(operation ? { signal: operation.signal } : {}),
    });
    const release = parsePublishRelease(published.value);
    if (!release) return dashboardContentFailure('UNAVAILABLE');
    let counts: LibraryDomainCounts | null = null;
    if (afterPublish) {
      try {
        // afterPublish 让 ProductAnnounce.refresh 跑一次并回报当次 snapshot 的域计数。
        counts = await afterPublish(epoch);
      } catch {
        // Publish already committed. Next product search still refreshAnnounce.
      }
    }
    // 用 refresh 后的域条数补进回执 delta；拿不到就省略括号数字（不编造）。
    // Announcement.summary 在发布时已写入同一句（不含条数），发布后不再改。
    const summary = counts
      ? composeLibraryDelta(LIBRARY_DOMAINS.filter((domain) => boundDomains.has(domain))
        .map((domain) => ({ domain, count: counts?.[domain] ?? null })))
      : delta;
    return Object.freeze({
      ok: true,
      releaseId: release.releaseId,
      releaseSeq: release.releaseSeq,
      publisherDisplayName: view.displayName,
      summary,
    });
  });
}

export async function dashboardContentRollbackPrevious(
  session: DashboardContentSessionClient | null,
  operation?: DashboardContentOperationBoundary,
): Promise<DashboardContentRollbackResult> {
  return withSession(session, async (client, epoch) => {
    const view = client.view();
    if (!view.signedIn || view.role === null) {
      return dashboardContentFailure('UNAUTHORIZED', CONTENT_PUBLISH_COPY.noSession);
    }
    operation?.signal.throwIfAborted();
    operation?.beginCommit();
    const response = await client.request(epoch, '/v1/content/rollback-previous', {
      method: 'POST',
      headers: { 'idempotency-key': randomUUID() },
      ...(operation ? { signal: operation.signal } : {}),
    });
    const release = parsePublishRelease(response.value);
    const record = response.value as Record<string, unknown> | null;
    const rollbackOf = record === null ? undefined : Reflect.get(record, 'rollback_of_release_id');
    if (!release || typeof rollbackOf !== 'string' || rollbackOf.length < 1) {
      return dashboardContentFailure('UNAVAILABLE');
    }
    return Object.freeze({
      ok: true as const,
      releaseId: release.releaseId,
      releaseSeq: release.releaseSeq,
      rollbackOfReleaseId: rollbackOf,
      publisherDisplayName: view.displayName,
    });
  });
}

export async function dashboardContentCancelInFlight(
  session: DashboardContentSessionClient | null,
  operation?: DashboardContentOperationBoundary,
): Promise<DashboardContentFailure | { ok: true }> {
  return withSession(session, async (client, epoch) => {
    operation?.signal.throwIfAborted();
    operation?.beginCommit();
    await client.request(epoch, `/v1/content/import/${ACTOR_IN_FLIGHT_IMPORT_ID}/cancel`, {
      body: { reason: 'in-flight-self' },
      headers: { 'idempotency-key': randomUUID() },
      ...(operation ? { signal: operation.signal } : {}),
    });
    return Object.freeze({ ok: true as const });
  });
}
