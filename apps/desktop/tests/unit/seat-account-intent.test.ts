import { expect, it } from 'vitest';
import { isSeatAccountIntent } from '../../src/shared/seat-account-intent';

it('accepts the seat intents and rejects a password-only extra field', () => {
  expect(isSeatAccountIntent({ action: 'list' })).toBe(true);
  expect(isSeatAccountIntent({ action: 'list', username: 'seatui' })).toBe(false);
  expect(isSeatAccountIntent({ action: 'create', displayName: '外包甲', username: 'seatui', password: 'pw', post: '客服' })).toBe(true);
  expect(isSeatAccountIntent({ action: 'reset', username: 'seatui', password: 'pw' })).toBe(true);
  expect(isSeatAccountIntent({ action: 'disable', username: 'seatui' })).toBe(true);
  expect(isSeatAccountIntent({ action: 'create', displayName: '外包甲', username: 'seatui', password: 'pw', post: '客服', file: 'password-accounts.json' })).toBe(false);
  expect(isSeatAccountIntent({ action: 'disable', username: 'seatui', password: 'pw' })).toBe(false);
});
