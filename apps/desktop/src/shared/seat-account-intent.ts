import { exactKeys } from './product-session.ts';
import { isIntakePost, type IntakePost } from './intake-post-actions.ts';

export type SeatAccountIntent =
  | { action: 'list' }
  | { action: 'create'; displayName: string; username: string; password: string; post: IntakePost }
  | { action: 'reset'; username: string; password: string }
  | { action: 'recover-reset'; username: string }
  | { action: 'disable'; username: string };

export type SeatAccountRecord = {
  displayName: string;
  username: string;
  post: IntakePost;
  enabled: boolean;
};

export type SeatCredentialStatus = 'configured' | 'not-configured' | 'unavailable';
export type SeatAccountStatusRecord = SeatAccountRecord & { credentialStatus: SeatCredentialStatus };
export const SEAT_CREATED_WITHOUT_PASSWORD = '账号已创建，密码未能确认写入。';
export const SEAT_RESET_UNCONFIRMED = '上次重置结果还未确认。';

export type SeatAccountReply =
  | { ok: true; action: 'list'; seats: SeatAccountStatusRecord[] }
  | { ok: true; action: 'create'; seat: SeatAccountRecord }
  | { ok: true; action: 'reset'; username: string }
  | { ok: true; action: 'disable'; username: string }
  | { ok: false; kind: 'created-without-password'; username: string; message: typeof SEAT_CREATED_WITHOUT_PASSWORD }
  | { ok: false; kind: 'reset-unconfirmed'; message: typeof SEAT_RESET_UNCONFIRMED }
  | { ok: false; message: string };

export type SeatAccountApi = {
  command(intent: SeatAccountIntent): Promise<SeatAccountReply>;
};

function text(value: unknown): value is string {
  return typeof value === 'string';
}

export function isSeatAccountIntent(value: unknown): value is SeatAccountIntent {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.action === 'list') return exactKeys(record, ['action']);
  if (record.action === 'recover-reset') return exactKeys(record, ['action', 'username']) && isSeatAccountUsername(record.username);
  if (record.action === 'disable') return exactKeys(record, ['action', 'username']) && text(record.username);
  if (record.action === 'reset') {
    return exactKeys(record, ['action', 'username', 'password']) && text(record.username) && text(record.password);
  }
  return record.action === 'create'
    && exactKeys(record, ['action', 'displayName', 'username', 'password', 'post'])
    && text(record.displayName) && text(record.username) && text(record.password)
    && text(record.post) && isIntakePost(record.post);
}

const SEAT_FIELDS = ['displayName', 'username', 'post', 'enabled'] as const;

export function isSeatAccountUsername(value: unknown): value is string {
  return text(value) && value === value.trim() && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function seatFields(row: Record<string, unknown>): SeatAccountRecord | null {
  if (!text(row.displayName) || !isSeatAccountUsername(row.username) || !text(row.post) || !isIntakePost(row.post) || typeof row.enabled !== 'boolean') return null;
  return { displayName: row.displayName, username: row.username, post: row.post, enabled: row.enabled };
}

export function parseSeatAccountRecord(value: unknown): SeatAccountRecord | null {
  return exactKeys(value, SEAT_FIELDS) ? seatFields(value) : null;
}

export function parseSeatAccountStatus(value: unknown): SeatAccountStatusRecord | null {
  if (!exactKeys(value, [...SEAT_FIELDS, 'credentialStatus'])) return null;
  const { credentialStatus } = value;
  if (credentialStatus !== 'configured' && credentialStatus !== 'not-configured' && credentialStatus !== 'unavailable') return null;
  const seat = seatFields(value);
  return seat ? { ...seat, credentialStatus } : null;
}
