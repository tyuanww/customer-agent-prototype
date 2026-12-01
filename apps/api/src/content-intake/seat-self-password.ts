import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthenticatedUser } from '../auth-service.js';
import { authenticatedProductSubject } from '../product-auth-service.js';
import { isValidNewSeatPassword, SeatPasswordWriteUncertain, seatBindingIdFor, type SelfServicePasswordFile } from './seat-password-file.js';
import { clock, IntakeRejection, lockProductSession, type IntakePool } from './transaction.js';

type SelfSeat = Readonly<{ username: string; subjectHash: string }>;

type ChangeResult = 'changed' | 'invalid-current' | 'invalid-new' | 'forbidden' | 'superseded'
  | 'rate-limited' | 'not-written' | 'unknown';

export type SeatSelfPassword = Readonly<{
  available: (actor: AuthenticatedUser) => Promise<boolean>;
  change: (actor: AuthenticatedUser, currentPassword: string, newPassword: string, operationId: string) => Promise<ChangeResult>;
  receipt: (actor: AuthenticatedUser, operationId: string) => Promise<'confirmed' | 'unknown'>;
}>;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const WINDOW_MS = 60_000;
const ATTEMPTS_PER_SEAT = 5;
const MAX_TRACKED_SEATS = 4_096;
const MAX_CONCURRENT_CHANGES = 8;

/** The current file receipt holds a different digest from an administrator reset. */
function receiptFor(seat: SelfSeat, actor: AuthenticatedUser, operationId: string): string {
  return digest(JSON.stringify(['seat-self-password', actor.user_id, seat.subjectHash, operationId]));
}

export function createSeatSelfPassword(
  pool: IntakePool,
  file: SelfServicePasswordFile,
  home: Readonly<{ tenantId: string; appId: string }>,
): SeatSelfPassword {
  const attempts = new Map<string, { until: number; count: number }>();
  const inFlight = new Set<string>();

  function reserve(subjectHash: string): boolean {
    const now = Date.now();
    for (const [key, attempt] of attempts) {
      if (attempt.until > now) break;
      attempts.delete(key);
    }
    if (inFlight.has(subjectHash) || inFlight.size >= MAX_CONCURRENT_CHANGES) return false;
    const previous = attempts.get(subjectHash);
    if (previous) {
      if (previous.count >= ATTEMPTS_PER_SEAT) return false;
      previous.count++;
    } else {
      if (attempts.size >= MAX_TRACKED_SEATS) return false;
      attempts.set(subjectHash, { until: now + WINDOW_MS, count: 1 });
    }
    inFlight.add(subjectHash);
    return true;
  }

  async function resolve(client: PoolClient, actor: AuthenticatedUser, subjectHash: string): Promise<SelfSeat | null> {
    const { rows } = await client.query<{ principal_id: string; person_key: string }>(
      `SELECT principal_id, person_key FROM content_intake.principals
        WHERE user_id = $1 AND tenant_id = $2 AND app_id = $3 AND identity_scope = 'confirmed-synthetic'
        LIMIT 2`, [actor.user_id, home.tenantId, home.appId]);
    if (rows.length !== 1) return null;
    const row = rows[0];
    if (!row || !row.principal_id.startsWith('seat_') || row.person_key !== row.principal_id) return null;
    const username = row.principal_id.slice('seat_'.length);
    const bindingId = seatBindingIdFor(username);
    if (!bindingId || digest(bindingId) !== subjectHash) return null;
    const allowed = await client.query<{ allowed: boolean }>(
      'SELECT content_intake.password_login_allowed($1) AS allowed', [bindingId]);
    return allowed.rows[0]?.allowed === true ? { username, subjectHash } : null;
  }

  async function withLiveSeat<T>(
    actor: AuthenticatedUser,
    unavailable: T,
    work: (seat: SelfSeat) => Promise<T>,
  ): Promise<T> {
    const subjectHash = authenticatedProductSubject(actor);
    if (!subjectHash) return unavailable;
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='5s'");
      const session = await lockProductSession({ query: client.query.bind(client), validUntil: () => undefined }, actor);
      const seat = await resolve(client, actor, subjectHash);
      if (!seat || await clock(client) >= session.validUntil) return unavailable;
      return await work(seat);
    } catch (error) {
      if (error instanceof IntakeRejection && error.code === 'UNAUTHORIZED') return unavailable;
      throw error;
    } finally {
      // The transaction owns session and binding row locks only. The file replace
      // is the sole write and has its own completion/receipt boundary.
      try {
        await client.query('ROLLBACK').catch(error => {
          broken = true;
          throw error;
        });
      } finally {
        client.release(broken);
      }
    }
  }

  return Object.freeze({
    available: actor => withLiveSeat(actor, false, seat => file.canChange(seat.username)),
    async change(actor, currentPassword, newPassword, operationId) {
      if (currentPassword.length < 1 || currentPassword.length > 256) return 'invalid-current';
      if (!isValidNewSeatPassword(newPassword) || currentPassword === newPassword) return 'invalid-new';
      const seat = await withLiveSeat<SelfSeat | null>(actor, null, async found => found);
      if (!seat) return 'forbidden';
      if (!reserve(seat.subjectHash)) return 'rate-limited';
      try {
        const result = await file.change({
          kind: 'signed-in',
          username: seat.username,
          currentPassword,
          newPassword,
          receipt: receiptFor(seat, actor, operationId),
          authorizeReplace: async replace => {
            const written = await withLiveSeat(actor, false, async live => {
              if (live.username !== seat.username || live.subjectHash !== seat.subjectHash) return false;
              await replace();
              return true;
            });
            if (!written) throw new IntakeRejection('SCOPE_DENIED', 'FORBIDDEN');
          },
        });
        switch (result) {
          case 'unavailable': return 'forbidden';
          case 'already-written': return 'unknown';
          case 'invalid-new': return 'invalid-new';
          default: return result;
        }
      } catch (error) {
        if (error instanceof IntakeRejection && error.code === 'FORBIDDEN') return 'forbidden';
        return error instanceof SeatPasswordWriteUncertain ? 'unknown' : 'not-written';
      } finally {
        inFlight.delete(seat.subjectHash);
      }
    },
    receipt: (actor, operationId) => withLiveSeat<'confirmed' | 'unknown'>(actor, 'unknown', async seat =>
      await file.hasResetReceipt(seat.username, receiptFor(seat, actor, operationId)) ? 'confirmed' : 'unknown'),
  });
}
