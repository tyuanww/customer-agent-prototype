import { SOURCE_CONFIRMATION_HEADER } from '@customer-agent/content-intake';
import { exactKeys, PRODUCT_ERRORS, type ProductErrorCode } from '../shared/product-session.ts';
import { desktopFetch } from './desktop-fetch.ts';

export class ProductHttpError extends Error {
  constructor(readonly code: ProductErrorCode, readonly reason?: string,
    readonly response?: Readonly<{ status: number; routeMissing: boolean }>) { super(PRODUCT_ERRORS[code]); }
}
/** Only configured loopback origins; no userinfo, path, fragment, query or implicit ports. */
export function loopbackOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ProductHttpError('VALIDATION'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ProductHttpError('VALIDATION');
  }
  return url.origin;
}

function isPublicHostname(hostname: string): boolean {
  if (hostname.length < 4 || hostname.length > 253) return false;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return false;
  if (hostname.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return false;
  if (!hostname.includes('.')) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(hostname);
}

/** Loopback http://127.0.0.1:<port> or https://hostname (no userinfo, path, or non-443 port). */
export function productOrigin(value: string): string {
  try { return loopbackOrigin(value); } catch { /* try https */ }
  let url: URL;
  try { url = new URL(value); } catch { throw new ProductHttpError('VALIDATION'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new ProductHttpError('VALIDATION');
  }
  if (url.pathname !== '/' && url.pathname !== '') throw new ProductHttpError('VALIDATION');
  if (url.port && url.port !== '443') throw new ProductHttpError('VALIDATION');
  if (!isPublicHostname(url.hostname)) throw new ProductHttpError('VALIDATION');
  return url.origin;
}
export const SEAT_RESET_OPERATION_HEADER = 'x-seat-reset-operation';
export const SEAT_SELF_PASSWORD_OPERATION_HEADER = 'x-seat-self-password-operation';
const EXTRA_HEADERS = ['x-client-id', 'x-snapshot-lease', 'if-none-match', 'x-intake-contract-set', 'x-sop-continuation', 'idempotency-key', SOURCE_CONFIRMATION_HEADER, SEAT_RESET_OPERATION_HEADER, SEAT_SELF_PASSWORD_OPERATION_HEADER] as const;
export type ProductRequestHeaders = Partial<Record<(typeof EXTRA_HEADERS)[number], string>>;
export type ProductHttpResult = {
  status: number; value: unknown;
  etag?: string; leaseToken?: string; leaseExpiresAt?: string; sourceConfirmation?: string;
};
export class ProductHttp {
  readonly origin: string;
  constructor(origin: string, private readonly transport: typeof fetch = desktopFetch) {
    this.origin = productOrigin(origin);
  }
  /** Bounded response and deadline. No retries: mutations may have committed. */
  async request(path: string, options: {
    body?: unknown; form?: FormData; token?: string; signal?: AbortSignal; method?: string;
    timeoutMs?: number; maxResponseBytes?: number; responseType?: 'xlsx';
    headers?: ProductRequestHeaders;
  } = {}): Promise<ProductHttpResult> {
    if (!path.startsWith('/v1/') || path.includes('..') || path.includes('://') || path.includes('\\')) throw new ProductHttpError('VALIDATION');
    if (options.body !== undefined && options.form !== undefined) throw new ProductHttpError('VALIDATION');
    const timeoutMs = options.timeoutMs ?? 5_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new ProductHttpError('VALIDATION');
    // Main callers can spend their own remaining catalog budget; renderer input
    // never controls this limit. Existing requests retain their 1 MiB ceiling.
    const maxResponseBytes = options.maxResponseBytes ?? 1_048_576;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 32 * 1024 * 1024) throw new ProductHttpError('VALIDATION');
    const extra = options.headers ?? {};
    if (Object.keys(extra).some(name => !(EXTRA_HEADERS as readonly string[]).includes(name))) throw new ProductHttpError('VALIDATION');
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const started = Date.now();
    const hasPayload = options.body !== undefined || options.form !== undefined;
    const method = options.method ?? (hasPayload ? 'POST' : 'GET');
    try {
      const response = await this.transport(new URL(path, this.origin), {
        method,
        redirect: 'error', signal,
        headers: { ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)) },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) }
          : options.form !== undefined ? { body: options.form }
          : {}),
      });
      const sourceConfirmation = response.headers.get(SOURCE_CONFIRMATION_HEADER);
      const meta = {
        ...(sourceConfirmation === null ? {} : { sourceConfirmation }),
        ...(response.headers.get('etag') ? { etag: response.headers.get('etag')! } : {}),
        ...(response.headers.get('x-snapshot-lease') ? { leaseToken: response.headers.get('x-snapshot-lease')! } : {}),
        ...(response.headers.get('x-snapshot-lease-expires') ? { leaseExpiresAt: response.headers.get('x-snapshot-lease-expires')! } : {}),
      };
      if (response.status === 304) { await response.body?.cancel(); return { status: 304, value: null, ...meta }; }
      if (!response.ok) {
        const failure = await mapFailure(response, method, path);
        // Paths may contain login/qualification IDs; queries may contain cursors.
        // Log only controlled diagnostics, never URL, payload or provider text.
        console.info(`[desktop] product-http ${response.status} ${failure.code} ${String(Date.now() - started)}ms`);
        throw new ProductHttpError(failure.code, failure.reason, { status: response.status, routeMissing: failure.routeMissing });
      }
      if (extra['x-intake-contract-set'] && response.headers.get('x-intake-contract-set') !== extra['x-intake-contract-set']) {
        await response.body?.cancel(); throw new ProductHttpError('VALIDATION');
      }
      if (response.status === 204) return { status: 204, value: null, ...meta };
      if (options.responseType === 'xlsx') {
        if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
          !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
          await response.body?.cancel(); throw new ProductHttpError('UNAVAILABLE');
        }
        const value = await readBytes(response, maxResponseBytes, signal);
        signal.throwIfAborted();
        // A report is an XLSX archive, never HTML or JSON renamed by the server.
        if (value.length < 4 || value.readUInt32LE(0) !== 0x04034b50) throw new ProductHttpError('UNAVAILABLE');
        return { status: response.status, value, ...meta };
      }
      return { status: response.status, value: JSON.parse(await readBounded(response, maxResponseBytes)), ...meta };
    } catch (error) {
      if (error instanceof ProductHttpError) throw error;
      const name = error instanceof Error ? error.name : 'unknown';
      const cause = error !== null && typeof error === 'object' && 'cause' in error
        ? (error as { cause?: { code?: unknown; message?: unknown } }).cause
        : undefined;
      const causeCode = cause && typeof cause === 'object' ? cause.code : undefined;
      const safeCause = typeof causeCode === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(causeCode) ? ` ${causeCode}` : '';
      const safeName = ['AbortError', 'TimeoutError', 'TypeError', 'SyntaxError', 'Error'].includes(name) ? name : 'Error';
      console.info(`[desktop] product-http transport ${safeName}${safeCause} ${String(Date.now() - started)}ms`);
      const reason = options.signal?.reason;
      const timedOut = name === 'TimeoutError' || (reason instanceof Error && reason.name === 'TimeoutError');
      throw new ProductHttpError(!timedOut && options.signal?.aborted ? 'CANCELLED' : 'UNAVAILABLE');
    }
  }
}
async function readBounded(response: Response, maxBytes = 1_048_576): Promise<string> {
  return (await readBytes(response, maxBytes)).toString('utf8');
}
async function readBytes(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  if (!response.body) throw new ProductHttpError('UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  // Fetch normally cancels its body on abort; this also bounds injected/native
  // transports whose stream does not itself listen to the request signal.
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    for (;;) {
      const chunk = await reader.read(); signal?.throwIfAborted(); if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new ProductHttpError('UNAVAILABLE'); }
      chunks.push(chunk.value);
    }
  } finally { signal?.removeEventListener('abort', cancel); reader.releaseLock(); }
  return Buffer.concat(chunks);
}
async function mapFailure(response: Response, method: string, path: string): Promise<{ code: ProductErrorCode; reason?: string; routeMissing: boolean }> {
  const codes: Record<number, ProductErrorCode> = { 400: 'VALIDATION', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'GONE', 409: 'CONFLICT', 410: 'GONE', 413: 'VALIDATION', 429: 'RATE_LIMITED', 503: 'OVERLOADED' };
  let mapped = codes[response.status] ?? 'UNAVAILABLE';
  let reason: string | undefined;
  let routeMissing = false;
  try {
    const value: unknown = JSON.parse(await readBounded(response));
    // Fastify's unregistered-route response is distinct from an application NOT_FOUND.
    routeMissing = response.status === 404 && exactKeys(value, ['message', 'error', 'statusCode'])
      && value.error === 'Not Found' && value.statusCode === 404 && value.message === `Route ${method}:${path} not found`;
    const parsed = value as { code?: unknown; error?: { code?: unknown; message?: unknown; details?: { reason?: unknown } } };
    if (typeof parsed?.error?.details?.reason === 'string') reason = parsed.error.details.reason;
    if (response.status === 422 && parsed?.code === 'SOP_BLOCKED') reason = parsed.code;
    if (response.status === 409 && (parsed?.code === 'SOP_STALE' || parsed?.code === 'IDEMPOTENCY_CONFLICT'
      || parsed?.code === 'CONTRACT_UPGRADE_REQUIRED')) reason = parsed.code;
    const notice = parsed?.error?.details && typeof parsed.error.details === 'object'
      ? Reflect.get(parsed.error.details, 'notice') : undefined;
    if (notice === 'current-required') mapped = 'CONSENT_REQUIRED';
    if (parsed?.error?.message === '没有权限，请找人开通。' || parsed?.error?.message === '资料资格过期了，请稍后重试。') {
      reason = parsed.error.message;
    }
    if (response.status === 404 && parsed?.error?.code === 'NOT_FOUND' && reason === undefined) reason = 'NOT_FOUND';
    if (reason === 'SOURCE_GATE_NOT_READY') mapped = 'SOURCE_GATE_NOT_READY';
  } catch { await response.body?.cancel().catch(() => undefined); }
  return reason === undefined ? { code: mapped, routeMissing } : { code: mapped, reason, routeMissing };
}
