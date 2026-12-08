import { randomUUID } from 'node:crypto';
import { ipcMain, type WebContents } from 'electron';
import { exactKeys } from '../shared/product-session';
import { isSeatSelfPasswordIntent, type SeatSelfPasswordReply } from '../shared/seat-self-password';
import { ProductHttpError, SEAT_SELF_PASSWORD_OPERATION_HEADER } from './product-http';
import type { ProductSession } from './product-session';
import { isTrustedMainFrameSender } from './sender-guard';

const CHANNEL = 'dashboard:seat-self-password';
const PATH = '/v1/intake/seat-self/password';
// A write can wait up to ten seconds for the credential file lock.
const WRITE_TIMEOUT_MS = 20_000;
const UNAVAILABLE: SeatSelfPasswordReply = { phase: 'unavailable' };
const INELIGIBLE: SeatSelfPasswordReply = { phase: 'ineligible' };
const UNKNOWN: SeatSelfPasswordReply = { phase: 'unknown' };

const REFUSALS = new Map([
  ['SEAT_SELF_CURRENT_PASSWORD_INVALID', { status: 400, message: '当前密码不正确。' }],
  ['SEAT_SELF_NEW_PASSWORD_INVALID', { status: 400, message: '新密码须为 8 至 256 个字符，且与当前密码不同。' }],
  ['SEAT_SELF_SUPERSEDED', { status: 409, message: '密码已变化，请用最新密码重新填写。' }],
  ['SEAT_SELF_RATE_LIMITED', { status: 429, message: '尝试次数过多，请稍后再试。' }],
  ['SEAT_SELF_NOT_WRITTEN', { status: 500, message: '密码没有写入，请重试。' }],
]);

type TerminalReply =
  | { phase: 'changed' | 'unknown' }
  | { phase: 'failed'; message: string };

type Attempt =
  | { kind: 'running'; result: Promise<SeatSelfPasswordReply> }
  | { kind: 'settled'; id: string; reply: TerminalReply };

type SessionState = {
  epoch: number;
  available: boolean;
  attempt: Attempt | null;
  statusRequest: Promise<SeatSelfPasswordReply> | null;
  changeVersion: number;
};

function projectAttempt(attempt: Attempt): SeatSelfPasswordReply {
  return attempt.kind === 'running' ? { phase: 'busy' } : attempt.reply;
}

export function registerSeatSelfPasswordIpc(
  session: ProductSession | null,
  dashboard: () => WebContents | null,
  devUrl: () => string | undefined,
): () => void {
  let state: SessionState | null = null;

  ipcMain.handle(CHANNEL, async (event, ...args: unknown[]): Promise<SeatSelfPasswordReply> => {
    const contents = dashboard();
    const [raw] = args;
    if (!contents || !isTrustedMainFrameSender(event, [contents], devUrl()) || !session
      || args.length !== 1 || !isSeatSelfPasswordIntent(raw)) return UNAVAILABLE;
    const view = session.view();
    if (state?.epoch !== view.sessionEpoch) state = null;
    if (!view.signedIn) return UNAVAILABLE;
    const epoch = view.sessionEpoch;
    const current = state ??= { epoch, available: false, attempt: null, statusRequest: null, changeVersion: 0 };
    const stillSignedIn = () => {
      const live = session.view();
      return live.signedIn && live.sessionEpoch === epoch;
    };

    if (raw.action === 'status') {
      if (current.attempt) return projectAttempt(current.attempt);
      const version = current.changeVersion;
      current.statusRequest ??= (async () => {
        let value: unknown;
        try {
          ({ value } = await session.request(epoch, PATH, { maxResponseBytes: 1_024 }));
        } catch {
          // Without a valid projection, capability can be checked again on demand.
        } finally {
          current.statusRequest = null;
        }
        if (!stillSignedIn()) return UNAVAILABLE;
        if (current.attempt) return projectAttempt(current.attempt);
        if (version !== current.changeVersion) return INELIGIBLE;
        if (!exactKeys(value, ['available']) || typeof value.available !== 'boolean') {
          current.available = false;
          return UNAVAILABLE;
        }
        current.available = value.available;
        return current.available ? { phase: 'ready' } : INELIGIBLE;
      })();
      return current.statusRequest;
    }

    if (raw.action === 'recover') {
      const attempt = current.attempt;
      if (!attempt) return UNAVAILABLE;
      if (attempt.kind === 'running') return attempt.result;
      if (attempt.reply.phase !== 'unknown') return attempt.reply;
      const { id } = attempt;
      const result = Promise.resolve().then(async (): Promise<SeatSelfPasswordReply> => {
        let reply: TerminalReply = { phase: 'unknown' };
        try {
          const { value } = await session.request(epoch, `${PATH}/receipt`, {
            method: 'GET', headers: { [SEAT_SELF_PASSWORD_OPERATION_HEADER]: id }, maxResponseBytes: 1_024,
          });
          if (exactKeys(value, ['status']) && value.status === 'confirmed') reply = { phase: 'changed' };
        } catch {
          // A transport failure leaves the original operation unconfirmed.
        }
        if (!stillSignedIn()) return UNAVAILABLE;
        current.attempt = { kind: 'settled', id, reply };
        return reply;
      });
      current.attempt = { kind: 'running', result };
      return result;
    }

    if (raw.action !== 'change') return UNAVAILABLE;
    if (current.attempt?.kind === 'running') return { phase: 'busy' };
    if (current.attempt?.reply.phase === 'unknown') return UNKNOWN;
    if (!current.available) return UNAVAILABLE;
    const id = randomUUID();
    current.changeVersion++;
    const result = Promise.resolve().then(async (): Promise<SeatSelfPasswordReply> => {
      let reply: TerminalReply = { phase: 'unknown' };
      try {
        const { value } = await session.request(epoch, PATH, {
          method: 'POST', headers: { [SEAT_SELF_PASSWORD_OPERATION_HEADER]: id }, maxResponseBytes: 1_024,
          timeoutMs: WRITE_TIMEOUT_MS,
          body: { currentPassword: raw.currentPassword, newPassword: raw.newPassword },
        });
        if (exactKeys(value, ['status']) && value.status === 'changed') reply = { phase: 'changed' };
      } catch (error) {
        if (error instanceof ProductHttpError && error.reason) {
          const status = error.response?.status;
          if (error.reason === 'SEAT_SELF_FORBIDDEN' && status === 403) {
            if (!stillSignedIn()) return UNAVAILABLE;
            current.available = false;
            current.attempt = null;
            return INELIGIBLE;
          }
          const refusal = REFUSALS.get(error.reason);
          if (refusal && status === refusal.status) reply = { phase: 'failed', message: refusal.message };
        }
      }
      if (!stillSignedIn()) return UNAVAILABLE;
      current.attempt = { kind: 'settled', id, reply };
      return reply;
    });
    current.attempt = { kind: 'running', result };
    return result;
  });

  return () => { ipcMain.removeHandler(CHANNEL); };
}
