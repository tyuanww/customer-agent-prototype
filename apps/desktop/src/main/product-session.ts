import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  exactKeys,
  observeSessionJob,
  productFailure,
  sessionDisplayName,
  type JobSnapshot,
  type ProductSessionResult,
  type ProductSessionView,
  type SessionJobView,
} from '../shared/product-session';
import { parseContractSchema } from '@customer-agent/contracts';
import { parseRosterJobResponse } from '@customer-agent/job-roster';
import {
  isNoticeDecision,
  noticeFailure,
  type ProductNoticeDecisionRequest,
  type ProductNoticeDecisionResult,
  type ProductNoticeResult,
} from '../shared/product-notice';
import { ProductHttp, ProductHttpError, type ProductRequestHeaders } from './product-http';
import { readOperatorDisplayName } from './operator-display-names';

type StoredSession = { access_token: string; expires_at: string };
export type SessionStore = { read(): unknown; write(value: StoredSession): void; clear(): void };
export type LoginWindow = {
  /** Create an authorization only when handing off to the provider or sending the account callback. */
  open(operation: AbortController, authorize: () => Promise<string>): Promise<void | (() => void)>;
};
function validSession(v: unknown): v is StoredSession {
  return exactKeys(v, ['access_token', 'expires_at']) && typeof v.access_token === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(v.access_token) && typeof v.expires_at === 'string' && Number.isFinite(Date.parse(v.expires_at));
}
const SESSION_LIFETIME_MS = 15 * 60_000;
/** Server expiry is exactly 15 minutes from server time. A slightly slow office clock must still be accepted. */
const SESSION_CLOCK_SKEW_MS = 2 * 60_000;
export function sessionExpiryAccepted(expiresAt: string, now = Date.now()): boolean {
  const remaining = Date.parse(expiresAt) - now;
  return remaining > 0 && remaining <= SESSION_LIFETIME_MS + SESSION_CLOCK_SKEW_MS;
}
/** Owns credential lifetime and epoch. Sync store operations cannot race with logout. */
export class ProductSession {
  private epoch = 0;
  private token: StoredSession | null = null;
  private user: { userId: string; role: 'agent' | 'coach' | 'owner'; authMode: 'mock' | 'feishu' } | null = null;
  private operation: AbortController | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<(state: ProductSessionResult) => void>();
  private logoutListeners = new Set<() => void>();
  /** Fires before local credentials are cleared. Natural expiry is left to server renewal. */
  onExplicitLogout(listener: () => void) {
    this.logoutListeners.add(listener);
    return () => { this.logoutListeners.delete(listener); };
  }
  private job: SessionJobView | null = null;
  private jobObservation = 0;
  private acceptedJobObservation = 0;
  private remoteJob = false;
  constructor(readonly http: ProductHttp, private readonly store: SessionStore, private readonly window: LoginWindow,
    private readonly displayNameFor: (userId: string) => string | null = readOperatorDisplayName,
    private readonly jobSnapshotFor: (userId: string) => JobSnapshot | null = () => null) {}
  subscribe(listener: (state: ProductSessionResult) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit(state: ProductSessionResult) { for (const listener of this.listeners) listener(state); }
  private expireIfNeeded(): void {
    if (this.token && Date.parse(this.token.expires_at) <= Date.now()) this.invalidate();
  }
  view(): ProductSessionView {
    this.expireIfNeeded();
    const userId = this.user?.userId ?? null;
    const displayName = sessionDisplayName({
      role: this.user?.role ?? null,
      mappedName: userId ? this.displayNameFor(userId) : null,
    });
    return { ok: true, enabled: true, signedIn: !!this.token && !!this.user, sessionEpoch: this.epoch,
      userId, role: this.user?.role ?? null, authMode: this.user?.authMode ?? null,
      expiresAt: this.token?.expires_at ?? null, displayName,
      job: this.token && this.user ? this.job : null };
  }
  enableRemoteJobObservation(): void { this.remoteJob = true; }
  private async observeJob(userId: string, token: StoredSession, signal?: AbortSignal): Promise<SessionJobView> {
    let snapshot: JobSnapshot | null = null;
    let localUnavailable = false;
    try { snapshot = await this.jobSnapshotFor(userId); }
    catch { localUnavailable = true; }
    if (snapshot || !this.remoteJob) return observeSessionJob(snapshot, localUnavailable ? 'unavailable' : 'missing');
    try {
      const { value } = await this.http.request('/v1/auth/job', {
        token: token.access_token, signal, timeoutMs: 8_000,
      });
      const parsed = parseRosterJobResponse(value);
      if (!parsed) return observeSessionJob(null, 'unavailable');
      return observeSessionJob({ title: parsed.title, directory: parsed.directory,
        permissionState: parsed.permission_state, actions: parsed.actions });
    } catch (error) {
      const isMissing = error instanceof ProductHttpError && error.code === 'GONE' && error.reason === 'NOT_FOUND';
      return observeSessionJob(null, isMissing ? 'missing' : 'unavailable');
    }
  }
  private invalidate() {
    this.epoch++; this.operation?.abort(); this.operation = null; this.token = null; this.user = null; this.job = null;
    if (this.expiry) clearTimeout(this.expiry); this.expiry = null;
    let state: ProductSessionResult;
    try { this.store.clear(); state = this.view(); } catch { state = productFailure('UNAVAILABLE', this.epoch); }
    this.emit(state); return state;
  }
  private async identify(token: StoredSession, signal: AbortSignal) {
    const { value } = await this.http.request('/v1/auth/me', { token: token.access_token, signal, timeoutMs: 20_000 });
    if (!exactKeys(value, ['user_id', 'role', 'auth_mode']) || typeof value.user_id !== 'string'
      || value.user_id.length < 1 || value.user_id.length > 128
      || !['agent', 'coach', 'owner'].includes(value.role as string)
      || !['mock', 'feishu'].includes(value.auth_mode as string)) throw new ProductHttpError('UNAUTHORIZED');
    return { userId: value.user_id, role: value.role as 'agent' | 'coach' | 'owner', authMode: value.auth_mode as 'mock' | 'feishu' };
  }
  private async install(token: StoredSession, user: NonNullable<ProductSession['user']>, epoch: number, signal: AbortSignal) {
    if (signal.aborted || epoch !== this.epoch) throw new ProductHttpError('STALE');
    if (!sessionExpiryAccepted(token.expires_at)) throw new ProductHttpError('UNAUTHORIZED');
    this.store.write(token); this.epoch++; this.token = token; this.user = user; this.job = observeSessionJob(null);
    const remaining = Date.parse(token.expires_at) - Date.now();
    if (remaining <= 0) { this.invalidate(); throw new ProductHttpError('STALE'); }
    const observation = ++this.jobObservation;
    this.acceptedJobObservation = observation;
    this.expiry = setTimeout(() => { if (this.token === token) this.invalidate(); }, remaining); this.expiry.unref?.();
    const job = await this.observeJob(user.userId, token, signal);
    if (this.token === token && (signal.aborted || Date.parse(token.expires_at) <= Date.now())) this.invalidate();
    if (signal.aborted || token !== this.token) throw new ProductHttpError('STALE');
    if (observation === this.acceptedJobObservation) this.job = job;
    const state = this.view(); this.emit(state); return state;
  }
  private fail(error: unknown, epoch: number) {
    if (epoch !== this.epoch) return productFailure('STALE', epoch);
    this.invalidate();
    return productFailure(error instanceof ProductHttpError ? error.code : 'UNAVAILABLE', this.epoch);
  }
  async restore(): Promise<ProductSessionResult> {
    const epoch = this.epoch; const operation = new AbortController(); this.operation = operation;
    try {
      const stored = this.store.read(); if (stored === null) return this.view();
      if (!validSession(stored)) throw new ProductHttpError('UNAUTHORIZED');
      return await this.install(stored, await this.identify(stored, operation.signal), epoch, operation.signal);
    } catch (error) { return this.fail(error, epoch); }
    finally { if (this.operation === operation) this.operation = null; }
  }
  async status(): Promise<ProductSessionResult> {
    if (!this.view().signedIn || !this.token) return this.view();
    const epoch = this.epoch; const token = this.token;
    const observation = ++this.jobObservation;
    try {
      const user = await this.identify(token, AbortSignal.timeout(5_000));
      if (token !== this.token) return productFailure('STALE', epoch);
      if (observation < this.acceptedJobObservation) return this.view();
      this.acceptedJobObservation = observation;
      const changed = user.role !== this.user?.role || user.userId !== this.user?.userId || user.authMode !== this.user?.authMode;
      this.user = user;
      if (changed) { this.epoch++; this.job = observeSessionJob(null); this.emit(this.view()); }
      const job = await this.observeJob(user.userId, token);
      const current = this.view();
      if (token !== this.token) return productFailure('STALE', epoch);
      if (observation !== this.acceptedJobObservation) return current;
      const previousJob = JSON.stringify(this.job);
      this.job = job;
      if (JSON.stringify(this.job) !== previousJob) this.emit(this.view());
      return this.view();
    } catch (error) {
      if (token !== this.token) return productFailure('STALE', epoch);
      if (observation < this.acceptedJobObservation) return this.view();
      if (error instanceof ProductHttpError && (error.code === 'UNAUTHORIZED' || error.code === 'GONE')) {
        return this.fail(error, this.epoch);
      }
      return this.view();
    }
  }
  /** Main-only capability. Credentials remain private; late responses cannot cross identities. */
  async request(epoch: number, path: string, options: {
    body?: unknown; form?: FormData; signal?: AbortSignal; method?: string; timeoutMs?: number; maxResponseBytes?: number; responseType?: 'xlsx';
    headers?: ProductRequestHeaders;
  } = {}) {
    this.expireIfNeeded();
    if (!this.token || !this.user) throw new ProductHttpError('UNAUTHORIZED');
    if (epoch !== this.epoch) throw new ProductHttpError('STALE');
    const token = this.token;
    try {
      const result = await this.http.request(path, { ...options, token: token.access_token });
      this.expireIfNeeded();
      if (epoch !== this.epoch || token !== this.token) throw new ProductHttpError('STALE');
      return result;
    } catch (error) {
      if (epoch === this.epoch && error instanceof ProductHttpError && error.code === 'UNAUTHORIZED') this.invalidate();
      throw error;
    }
  }
  async currentNotice(): Promise<ProductNoticeResult> {
    const epoch = this.epoch;
    try {
      const { value } = await this.request(epoch, '/v1/notices/current', { timeoutMs: 5_000 });
      const notice = parseContractSchema('CurrentNoticeResponse', value);
      return { ok: true, sessionEpoch: epoch, ...notice };
    } catch (error) {
      return noticeFailure(error instanceof ProductHttpError ? error.code : 'UNAVAILABLE', this.epoch);
    }
  }
  async decideNotice(request: ProductNoticeDecisionRequest): Promise<ProductNoticeDecisionResult> {
    const epoch = this.epoch;
    if (!request || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.version) || !isNoticeDecision(request.decision)) {
      return noticeFailure('VALIDATION', epoch);
    }
    try {
      const { value } = await this.request(epoch, `/v1/notices/${encodeURIComponent(request.version)}/decision`, {
        method: 'POST',
        timeoutMs: 5_000,
        body: { decision: request.decision },
        headers: { 'idempotency-key': randomBytes(16).toString('hex') },
      });
      const decision = parseContractSchema('NoticeDecisionResponse', value);
      return { ...decision, sessionEpoch: epoch };
    } catch (error) {
      return noticeFailure(error instanceof ProductHttpError ? error.code : 'UNAVAILABLE', this.epoch);
    }
  }
  async login(): Promise<ProductSessionResult> {
    if (this.operation && !this.token) this.operation.abort();
    else if (this.operation) return productFailure('CONFLICT', this.epoch);
    if (this.token) return this.status();
    const cleared = this.invalidate(); if (!cleared.ok) return cleared;
    const epoch = this.epoch; const operation = new AbortController(); this.operation = operation;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let exchangedToken: string | undefined;
    let authorization: { loginId: string; verifier: string } | undefined;
    try {
      const markAuthenticated = await this.window.open(operation, async () => {
        const verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const { value: created } = await this.http.request('/v1/auth/login-requests', {
          body: { client_challenge: challenge, challenge_method: 'S256' }, signal: operation.signal, timeoutMs: 20_000,
        });
        if (!exactKeys(created, ['login_id', 'authorize_url', 'expires_at']) || typeof created.login_id !== 'string'
          || !/^login_[A-Za-z0-9_-]{43}$/.test(created.login_id) || typeof created.authorize_url !== 'string') throw new ProductHttpError('VALIDATION');
        authorization = { loginId: created.login_id, verifier };
        return created.authorize_url;
      });
      if (operation.signal.aborted) throw new ProductHttpError('CANCELLED');
      if (!authorization) throw new ProductHttpError('VALIDATION');
      const { loginId, verifier } = authorization;
      deadline = setTimeout(() => operation.abort(new ProductHttpError('UNAVAILABLE')), 120_000);
      for (;;) {
        const result = await this.http.request(`/v1/auth/login-requests/${loginId}/exchange`, { body: { client_verifier: verifier }, signal: operation.signal, timeoutMs: 20_000 });
        if (result.status === 202) { await delay(2_000, undefined, { signal: operation.signal }); continue; }
        const v = result.value;
        if (!exactKeys(v, ['access_token', 'token_type', 'expires_at']) || v.token_type !== 'Bearer') throw new ProductHttpError('VALIDATION');
        const token = { access_token: v.access_token, expires_at: v.expires_at };
        if (!validSession(token)) throw new ProductHttpError('VALIDATION');
        exchangedToken = token.access_token;
        const installed = await this.install(token, await this.identify(token, operation.signal), epoch, operation.signal);
        markAuthenticated?.();
        return installed;
      }
    } catch (error) {
      const reason: unknown = operation.signal.reason;
      const interruption = reason instanceof ProductHttpError ? reason : undefined;
      const current = epoch === this.epoch && this.operation === operation;
      const failure = current
        ? this.fail(interruption ?? error, epoch)
        : productFailure(interruption?.code ?? 'STALE', epoch);
      if ((current || interruption) && exchangedToken) {
        // Local state is already blocked; on network failure the token expires on the server.
        await this.revokeRetiredToken(exchangedToken);
      }
      return failure;
    }
    finally { clearTimeout(deadline); operation.abort(); if (this.operation === operation) this.operation = null; }
  }
  private async revokeRetiredToken(token: string): Promise<boolean> {
    if (this.token?.access_token === token) return true;
    try {
      await this.http.request('/v1/auth/logout', { token, method: 'POST' });
      return true;
    } catch {
      return false;
    }
  }
  async logout(): Promise<ProductSessionResult> {
    for (const listener of this.logoutListeners) {
      try { listener(); } catch {
        // Observer cleanup must never prevent local clear or remote revocation.
        console.warn('[desktop] product-session logout observer failed');
      }
    }
    const token = this.token?.access_token; const local = this.invalidate();
    if (token && !await this.revokeRetiredToken(token)) {
      return productFailure('UNAVAILABLE', local.sessionEpoch);
    }
    return local;
  }
  /** Synchronous local clear before Electron tears down; remote revoke is bounded. */
  shutdown() { return this.logout(); }
}
