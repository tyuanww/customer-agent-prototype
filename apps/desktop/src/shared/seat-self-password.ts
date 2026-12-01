import { exactKeys } from './product-session';

export type SeatSelfPasswordIntent =
  | { action: 'status' | 'recover' }
  | { action: 'change'; currentPassword: string; newPassword: string };

export type SeatSelfPasswordReply =
  | { phase: 'unavailable' | 'ineligible' | 'ready' | 'busy' | 'unknown' | 'changed' }
  | { phase: 'failed'; message: string };

export type SeatSelfPasswordApi = {
  command(intent: SeatSelfPasswordIntent): Promise<SeatSelfPasswordReply>;
};

export function isSeatSelfPasswordIntent(value: unknown): value is SeatSelfPasswordIntent {
  if (exactKeys(value, ['action'])) return value.action === 'status' || value.action === 'recover';
  return exactKeys(value, ['action', 'currentPassword', 'newPassword']) && value.action === 'change'
    && typeof value.currentPassword === 'string' && value.currentPassword.length >= 1 && value.currentPassword.length <= 256
    && typeof value.newPassword === 'string' && value.newPassword.length >= 8 && value.newPassword.length <= 256;
}
