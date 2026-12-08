export type LoginAudience = 'feishu' | 'account';
export type FirstPasswordRecovery = 'confirmed' | 'unknown';

export type LoginChooserState = 'entry' | 'loading' | 'waiting' | 'failed' | 'cancelled';

export type LoginWindowCommandResult =
  | { ok: true }
  | { ok: false; code: 'INVALID' | 'UNAVAILABLE' | 'FAILED' | 'CANCELLED' | 'VALIDATION' };

export type AccountLoginResult = LoginWindowCommandResult | { ok: false; code: 'CHANGE_REQUIRED' };

export type InitialPasswordChangeResult = LoginWindowCommandResult | {
  ok: false;
  code: 'INVALID_NEW' | 'NOT_WRITTEN' | 'CHANGE_UNCERTAIN' | 'CHANGED_SIGN_IN_AGAIN';
};

export type LoginWindowApi = {
  chooseFeishu(): Promise<LoginWindowCommandResult>;
  submitAccount(username: string, password: string): Promise<AccountLoginResult>;
  changeInitialPassword(currentPassword: string, newPassword: string): Promise<InitialPasswordChangeResult>;
  cancel(): Promise<void>;
};

export function isLoginWindowCommandResult(value: unknown): value is LoginWindowCommandResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.ok === true) return Object.keys(record).length === 1;
  return isCommandError(value, ['INVALID', 'UNAVAILABLE', 'FAILED', 'CANCELLED', 'VALIDATION']);
}

export function isAccountLoginResult(value: unknown): value is AccountLoginResult {
  return isLoginWindowCommandResult(value) || isCommandError(value, ['CHANGE_REQUIRED']);
}

export function isInitialPasswordChangeResult(value: unknown): value is InitialPasswordChangeResult {
  return isLoginWindowCommandResult(value)
    || isCommandError(value, ['INVALID_NEW', 'NOT_WRITTEN', 'CHANGE_UNCERTAIN', 'CHANGED_SIGN_IN_AGAIN']);
}

function isCommandError(value: unknown, codes: readonly string[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const code: unknown = Reflect.get(value, 'code');
  return Reflect.get(value, 'ok') === false && typeof code === 'string' && codes.includes(code);
}
