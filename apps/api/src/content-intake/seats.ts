import { createHash } from 'node:crypto';
import { createSeatPasswordFile, isValidNewSeatPassword, seatBindingIdFor, seatPasswordFilePath, SeatPasswordWriteUncertain, type SeatCredentialStatus, type SeatPasswordFile } from './seat-password-file.js';
import { createSeatSelfPassword, type SeatSelfPassword } from './seat-self-password.js';
import type { IntakePool, IntakeTransaction } from './transaction.js';

/**
 * Seat administration, forwarded to the privileged owner functions in migration 0067.
 *
 * This module holds no identity write of its own. `backend_identity.create_seat` and its siblings
 * are SECURITY DEFINER and owned by the cluster owner, which is the only role holding INSERT on
 * `subject_bindings` and `role_rules`. Forwarding is the whole job here.
 *
 * Two things this layer still owns, because they are not database state:
 *
 *   * the password entry, which lives in the identity server's file
 *   * the tenant, app and department the operator works in, which the API takes from its own
 *     configuration rather than from the request, so a caller cannot choose which home a seat
 *     lands in
 */
export type SeatView = Readonly<{
  displayName: string;
  username: string;
  post: string;
  enabled: boolean;
}>;

type SeatStatusView = SeatView & Readonly<{ credentialStatus: SeatCredentialStatus }>;

/** The refusal vocabulary these routes use. They sit outside the frozen OpenAPI bundle, the same
 *  way `GET /v1/auth/job` does, so the reasons are theirs and not the intake enum's. Every value
 *  here is something an operator can act on; anything else stays an internal failure. */
export const SEAT_REASONS = Object.freeze([
  'SEAT_INPUT_INVALID', 'SEAT_USERNAME_INVALID', 'SEAT_DISPLAY_NAME_INVALID',
  'SEAT_POST_INVALID', 'SEAT_PASSWORD_INVALID', 'SEAT_ROLE_NOT_IN_CEILING',
  'SEAT_HOME_INVALID', 'SEAT_HOME_UNKNOWN', 'SEAT_EXISTS',
  'SEAT_DISPLAY_NAME_TAKEN', 'SEAT_NOT_FOUND', 'SEAT_FORBIDDEN',
  'SEAT_PASSWORD_NOT_WRITTEN', 'SEAT_RESET_NOT_WRITTEN', 'SEAT_RESET_RESULT_UNKNOWN',
] as const);
export type SeatReason = (typeof SEAT_REASONS)[number];

export class SeatRefusal extends Error {
  constructor(readonly reason: SeatReason, options?: ErrorOptions) { super(reason, options); }
}

const POSTS: readonly string[] = Object.freeze(['客服', '客服主管']);
const ACTIONABLE = new Set<string>(SEAT_REASONS);
const UNIQUE_SEAT_CONSTRAINTS: Readonly<Record<string, SeatReason>> = Object.freeze({
  subject_bindings_pkey: 'SEAT_EXISTS',
  subject_bindings_user_id_key: 'SEAT_EXISTS',
  subject_bindings_provider_tenant_subject_key: 'SEAT_DISPLAY_NAME_TAKEN',
});

/** Database refusals map to SeatRefusal only when the operator can act on the named cause.
 *  Permission failures and unrelated constraint violations keep their original error. */
function translated(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error) {
    const failure = error as { code?: string; constraint?: string; message?: string };
    if (failure.code === '23505' && typeof failure.constraint === 'string') {
      const reason = UNIQUE_SEAT_CONSTRAINTS[failure.constraint];
      if (reason) throw new SeatRefusal(reason);
    }
    if (failure.code === 'ZA001' || failure.code === 'ZA003') {
      const reason = typeof failure.message === 'string' ? failure.message.split('\n')[0]!.trim() : '';
      if (ACTIONABLE.has(reason)) throw new SeatRefusal(reason as SeatReason);
    }
  }
  throw error;
}

function keysOnly(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SeatRefusal('SEAT_INPUT_INVALID');
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!keys.includes(key)) throw new SeatRefusal('SEAT_INPUT_INVALID');
  return record;
}

function seatIdentity(value: unknown): { username: string; bindingId: string } {
  if (typeof value !== 'string') throw new SeatRefusal('SEAT_USERNAME_INVALID');
  const username = value.trim();
  const bindingId = seatBindingIdFor(username);
  if (bindingId === null) throw new SeatRefusal('SEAT_USERNAME_INVALID');
  return { username, bindingId };
}

function passwordOf(value: unknown): string {
  if (!isValidNewSeatPassword(value)) throw new SeatRefusal('SEAT_PASSWORD_INVALID');
  return value;
}

function resetReceiptFor(actorId: string, operationId: string): string {
  return createHash('sha256').update(JSON.stringify([actorId, operationId])).digest('hex');
}

export type SeatService = Readonly<{
  selfPassword?: SeatSelfPassword;
  capabilities: (actorId: string) => Promise<{ readonly canManage: boolean }>;
  list: (actorId: string) => Promise<readonly SeatView[]>;
  listStatuses: (actorId: string) => Promise<readonly SeatStatusView[]>;
  create: (actorId: string, input: unknown) => Promise<SeatView>;
  reset: (actorId: string, input: unknown, operationId?: string) => Promise<{ username: string }>;
  resetReceipt: (actorId: string, username: string, operationId: string) => Promise<{ status: 'confirmed' | 'unknown' }>;
  disable: (actorId: string, input: unknown) => Promise<{ username: string }>;
}>;

export function createSeatService(
  pool: IntakePool,
  passwordFile: SeatPasswordFile,
  home: Readonly<{ tenantId: string; appId: string; departmentId: string }>,
): SeatService {
  async function rows<T>(sql: string, values: readonly unknown[]): Promise<T[]> {
    const client = await pool.connect();
    const transaction = client as unknown as IntakeTransaction;
    let failed = false;
    try {
      const result = await transaction.query(sql, values as unknown[]);
      return result.rows as T[];
    } catch (error) {
      failed = true;
      translated(error);
    } finally {
      client.release(failed);
    }
  }

  async function requireAdministrator(actorId: string): Promise<void> {
    const found = await rows<{ allowed: boolean }>(
      'SELECT content_intake.seat_administration_allowed($1) AS allowed', [actorId]);
    if (found[0]?.allowed !== true) throw new SeatRefusal('SEAT_FORBIDDEN');
  }

  async function list(): Promise<readonly SeatView[]> {
    const found = await rows<{ out_username: string; out_display_name: string; out_post: string; out_enabled: boolean }>(
      'SELECT * FROM backend_identity.list_seats($1,$2)', [home.tenantId, home.appId]);
    return Object.freeze(found.map((row) => Object.freeze({
      displayName: row.out_display_name,
      username: row.out_username,
      post: row.out_post,
      enabled: row.out_enabled,
    })));
  }

  return Object.freeze({
    async capabilities(actorId) {
      try {
        await requireAdministrator(actorId);
        return { canManage: true };
      } catch (error) {
        if (error instanceof SeatRefusal && error.reason === 'SEAT_FORBIDDEN') return { canManage: false };
        throw error;
      }
    },

    async list(actorId) {
      await requireAdministrator(actorId);
      return list();
    },

    async listStatuses(actorId) {
      await requireAdministrator(actorId);
      const seats = await list();
      if (seats.length === 0) return [];
      const statuses = await passwordFile.statuses(seats.map((seat) => seat.username));
      return seats.map((seat) => ({ ...seat, credentialStatus: statuses.get(seat.username) ?? 'unavailable' }));
    },

    async create(actorId, input) {
      await requireAdministrator(actorId);
      const record = keysOnly(input, ['displayName', 'username', 'password', 'post']);
      const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
      if (displayName.length < 1 || displayName.length > 256) throw new SeatRefusal('SEAT_DISPLAY_NAME_INVALID');
      const { username, bindingId } = seatIdentity(record.username);
      const post = typeof record.post === 'string' && POSTS.includes(record.post) ? record.post : null;
      if (!post) throw new SeatRefusal('SEAT_POST_INVALID');
      const password = passwordOf(record.password);

      const created = await rows<{ out_job_id: string }>(
        'SELECT * FROM backend_identity.create_seat($1,$2,$3,$4,$5,$6,$7)',
        [username, displayName, post, home.tenantId, home.appId, home.departmentId, actorId]);
      if (!created[0]) throw new SeatRefusal('SEAT_INPUT_INVALID');

      // The identity rows are committed first. A crash here leaves a seat that exists and cannot
      // log in, which the list shows and a reset repairs; the reverse order would leave a working
      // password for a binding that was rolled back.
      try {
        await passwordFile.upsert(username, bindingId, password, { requireInitialChangeIfMissing: true });
      } catch (error) {
        throw new SeatRefusal('SEAT_PASSWORD_NOT_WRITTEN', { cause: error });
      }
      return Object.freeze({ displayName, username, post, enabled: true });
    },

    async reset(actorId, input, operationId) {
      await requireAdministrator(actorId);
      // The HTTP route puts the path username into this object after rejecting a body copy.
      // Dropping it here made every reset look like a bad request.
      const record = keysOnly(input, ['username', 'password']);
      const { username, bindingId } = seatIdentity(record.username);
      const password = passwordOf(record.password);
      // Reset writes no database state, so existence comes from the list the operator reads.
      if (!(await list()).some((seat) => seat.username === username)) throw new SeatRefusal('SEAT_NOT_FOUND');
      try {
        const receipt = operationId === undefined ? undefined : resetReceiptFor(actorId, operationId);
        await passwordFile.upsert(username, bindingId, password, { resetReceipt: receipt, requireInitialChangeIfMissing: true });
      } catch (error) {
        if (operationId === undefined) throw new SeatRefusal('SEAT_PASSWORD_NOT_WRITTEN', { cause: error });
        throw new SeatRefusal(error instanceof SeatPasswordWriteUncertain
          ? 'SEAT_RESET_RESULT_UNKNOWN' : 'SEAT_RESET_NOT_WRITTEN', { cause: error });
      }
      return { username };
    },

    async resetReceipt(actorId, requestedUsername, operationId) {
      await requireAdministrator(actorId);
      const { username } = seatIdentity(requestedUsername);
      if (username !== requestedUsername) throw new SeatRefusal('SEAT_USERNAME_INVALID');
      if (!(await list()).some((seat) => seat.username === username)) return { status: 'unknown' };
      const confirmed = await passwordFile.hasResetReceipt(username, resetReceiptFor(actorId, operationId));
      return { status: confirmed ? 'confirmed' : 'unknown' };
    },

    async disable(actorId, input) {
      await requireAdministrator(actorId);
      const record = keysOnly(input, ['username']);
      const { username } = seatIdentity(record.username);
      await rows('SELECT backend_identity.disable_seat($1,$2,$3)', [username, home.tenantId, home.appId]);
      return { username };
    },
  });
}

/** The tenant and app are the API's own configuration, never a request field. */
export function seatHome(env: Readonly<Record<string, string | undefined>>): { tenantId: string; appId: string; departmentId: string } {
  const tenantId = env.SEAT_TENANT_ID?.trim() || env.ROSTER_TENANT_ID?.trim() || '';
  const appId = env.SEAT_APP_ID?.trim() || env.ROSTER_APP_ID?.trim() || '';
  const departmentId = env.SEAT_DEPARTMENT_ID?.trim() || 'dept-menokin';
  if (!tenantId || !appId) throw new Error('seat home is not configured');
  return { tenantId, appId, departmentId };
}

export function createSeatServiceFromEnv(
  pool: IntakePool,
  stackRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): SeatService {
  const home = seatHome(env);
  const passwords = createSeatPasswordFile(seatPasswordFilePath(stackRoot));
  return Object.freeze({ ...createSeatService(pool, passwords, home), selfPassword: createSeatSelfPassword(pool, passwords, home) });
}
