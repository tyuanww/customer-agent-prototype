import { useEffect, useState } from 'react';
import { EyeInvisibleOutlined, EyeOutlined, ScanOutlined } from '@ant-design/icons';
import type { FirstPasswordRecovery, InitialPasswordChangeResult, LoginAudience, LoginChooserState } from '@shared/login-window';
import { LoginPoster, LoginWordmark } from './login/LoginBrand';
import { Button, Card, Input, Label } from './login/primitives';
import './styles/radix-palette.css';
import './styles/workbench-tokens.css';
import './styles/login.css';

type AccountNotice = FirstPasswordRecovery | 'invalid-temporary';
type AccountError = 'invalid' | 'unavailable';

type LoginScreen =
  | { state: 'entry'; error?: AccountError }
  | { state: 'initial-password' }
  | { state: 'loading'; method: LoginAudience }
  | { state: 'failed'; failure: 'account' | 'feishu-start' | 'feishu-open' }
  | { state: Extract<LoginChooserState, 'waiting' | 'cancelled'> };

function readLoginScreen(): LoginScreen {
  const state = new URLSearchParams(window.location.search).get('loginState');
  switch (state) {
    case 'loading': return { state, method: 'feishu' };
    case 'failed': return { state, failure: 'feishu-open' };
    case 'waiting':
    case 'cancelled': return { state };
    default: return { state: 'entry' };
  }
}

function readPasswordRecovery(): FirstPasswordRecovery | null {
  const value = new URLSearchParams(window.location.search).get('passwordChange');
  return value === 'confirmed' || value === 'unknown' ? value : null;
}

const accountNotices = {
  confirmed: '上次提交的账号密码已修改，请用该账号的新密码登录。',
  unknown: '上次提交的改密结果仍待确认，请用该账号的新密码登录核对。',
  'invalid-temporary': '请重新验证管理员给你的临时密码。',
} satisfies Record<AccountNotice, string>;

const accountErrors = {
  invalid: '账号或密码不正确，请重试。',
  unavailable: '账号登录暂时不可用，请改用飞书或联系管理员。',
} satisfies Record<AccountError, string>;

const cancel = () => void window.loginWindow?.cancel();

export function LoginApp() {
  const [accountNotice, setAccountNotice] = useState<AccountNotice | null>(readPasswordRecovery);
  const [accountOnly] = useState(() => new URLSearchParams(location.search).get('loginMode') === 'account');
  const [screen, setScreen] = useState<LoginScreen>(accountOnly ? { state: 'entry' } : readLoginScreen);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) cancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function chooseFeishu() {
    setPassword('');
    setScreen({ state: 'loading', method: 'feishu' });
    const result = await window.loginWindow?.chooseFeishu();
    if (result?.ok) {
      setScreen({ state: 'waiting' });
    } else if (result?.code === 'CANCELLED') {
      setScreen({ state: 'cancelled' });
    } else {
      setScreen({ state: 'failed', failure: !result || result.code === 'UNAVAILABLE' ? 'feishu-open' : 'feishu-start' });
    }
  }

  async function submitAccount() {
    setScreen({ state: 'loading', method: 'account' });
    const result = await window.loginWindow?.submitAccount(username, password);
    if (!result) {
      setScreen({ state: 'entry', error: 'unavailable' });
      return;
    }
    if (result.ok) return;
    switch (result.code) {
      case 'CHANGE_REQUIRED':
        setPassword('');
        setAccountNotice(null);
        setScreen({ state: 'initial-password' });
        return;
      case 'INVALID':
        setScreen({ state: 'entry', error: 'invalid' });
        return;
      case 'UNAVAILABLE':
        setScreen({ state: 'entry', error: 'unavailable' });
        return;
      case 'FAILED':
      case 'VALIDATION':
        setScreen({ state: 'failed', failure: 'account' });
        return;
      case 'CANCELLED':
        setPassword('');
        setScreen({ state: 'cancelled' });
    }
  }

  function returnToAccount(notice: AccountNotice | null = null) {
    setAccountNotice(notice);
    setScreen({ state: 'entry' });
  }

  function clearInvalid() {
    if (screen.state === 'entry' && screen.error === 'invalid') setScreen({ state: 'entry' });
  }

  let body;
  switch (screen.state) {
    case 'entry':
      body = (
        <AccountForm username={username} password={password} error={screen.error} notice={accountNotice}
          changeUsername={value => { setUsername(value); clearInvalid(); }}
          changePassword={value => { setPassword(value); clearInvalid(); }}
          submit={() => void submitAccount()} chooseFeishu={accountOnly ? undefined : chooseFeishu} />
      );
      break;
    case 'loading':
    case 'waiting':
      body = <>
        <p className="login-copy" role="status">
          {screen.state === 'loading'
            ? (screen.method === 'account' ? '正在验证账号…' : '正在打开浏览器…')
            : '请在浏览器里完成授权，完成后这里会自动继续。'}
        </p>
        <Button type="button" className="login-button" variant="outline" autoFocus onClick={cancel}>取消</Button>
      </>;
      break;
    case 'failed':
      body = <>
        <p className="login-error" role="alert">
          {screen.failure === 'feishu-open' ? '无法打开浏览器，请重试。' : '无法开始登录。'}
        </p>
        <div className="login-actions">
          <Button type="button" className="login-button" autoFocus onClick={() => {
            if (screen.failure === 'account') void submitAccount();
            else void chooseFeishu();
          }}>重试</Button>
          <Button type="button" className="login-button" variant="outline" onClick={cancel}>取消</Button>
        </div>
      </>;
      break;
    case 'cancelled':
      body = <>
        <p className="login-copy" role="status">已取消登录。</p>
        <Button type="button" className="login-button" autoFocus onClick={() => setScreen({ state: 'entry' })}>重新登录</Button>
      </>;
      break;
    case 'initial-password':
      body = <InitialPasswordForm username={username} returnToAccount={returnToAccount} />;
      break;
  }

  return (
    <main className="login-window">
      <section className="login-form-side" aria-labelledby="login-title">
        <LoginWordmark />
        <Card className="login-card">
          <h1 className="login-title" id="login-title">
            {screen.state === 'initial-password' ? '修改临时密码' : accountOnly ? '使用账号登录' : '使用账号和飞书账号登录'}
          </h1>
          <div className="login-content">{body}</div>
        </Card>
      </section>
      <LoginPoster />
    </main>
  );
}

function AccountForm({ username, password, error, notice, changeUsername, changePassword, submit, chooseFeishu }: {
  username: string;
  password: string;
  error?: AccountError;
  notice: AccountNotice | null;
  changeUsername: (value: string) => void;
  changePassword: (value: string) => void;
  submit: () => void;
  chooseFeishu: (() => void) | undefined;
}) {
  const [visiblePassword, setVisiblePassword] = useState(false);
  const invalid = error === 'invalid';

  return <>
    <form className="login-form" method="post" onSubmit={event => { event.preventDefault(); submit(); }}>
      {notice && <p className="login-copy" role="status">{accountNotices[notice]}</p>}
      <div className="login-field">
        <Label htmlFor="login-username">登录名</Label>
        <Input className="login-input" id="login-username" name="username" autoComplete="username"
          autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="请输入登录名" required
          value={username} aria-invalid={invalid || undefined} aria-describedby={invalid ? 'account-error' : undefined}
          onChange={event => changeUsername(event.target.value)} />
      </div>
      <div className="login-field">
        <Label htmlFor="login-password">密码</Label>
        <div className="login-password-field">
          <Input className="login-input" id="login-password" name="password" type={visiblePassword ? 'text' : 'password'}
            autoComplete="current-password" placeholder="请输入密码" required value={password}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? 'account-error' : undefined}
            onChange={event => changePassword(event.target.value)} />
          <Button type="button" variant="ghost" size="icon" className="login-password-toggle"
            aria-label={visiblePassword ? '隐藏密码' : '显示密码'} aria-controls="login-password"
            onClick={() => setVisiblePassword(visible => !visible)}>
            {visiblePassword ? <EyeInvisibleOutlined aria-hidden /> : <EyeOutlined aria-hidden />}
          </Button>
        </div>
        <p className="login-error login-account-error" role={error ? 'alert' : undefined} id="account-error">
          {error === 'unavailable' && !chooseFeishu ? '账号登录暂时不可用，请联系管理员。' : error && accountErrors[error]}
        </p>
      </div>
      <Button type="submit" className="login-button login-button-wide">登录</Button>
    </form>
    {chooseFeishu && <>
      <div className="login-divider" aria-hidden="true">或</div>
      <Button type="button" variant="outline" className="login-button login-button-wide" onClick={chooseFeishu}>
        <ScanOutlined aria-hidden />飞书登录
      </Button>
    </>}
    <p className="login-support">没有账号或忘记密码，请联系管理员。</p>
  </>;
}

const initialFields = [
  { field: 'current', label: '临时密码', autoComplete: 'current-password' },
  { field: 'next', label: '新密码', autoComplete: 'new-password' },
  { field: 'confirmation', label: '确认新密码', autoComplete: 'new-password' },
] as const;

const emptyPasswords = { current: '', next: '', confirmation: '' };

function InitialPasswordForm({ username, returnToAccount }: {
  username: string;
  returnToAccount: (notice?: AccountNotice) => void;
}) {
  const [passwords, setPasswords] = useState(emptyPasswords);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (saving) return;
    if (!passwords.current) { setError('请输入临时密码。'); return; }
    if (passwords.next.length < 8 || passwords.next === passwords.current) {
      setError('新密码须为 8 至 256 个字符，且与临时密码不同。'); return;
    }
    if (passwords.next !== passwords.confirmation) { setError('两次输入的新密码不一致。'); return; }
    const api = window.loginWindow;
    if (!api) { setError('密码未修改，请重试。'); return; }
    setSaving(true);
    setError('');
    let result: InitialPasswordChangeResult;
    try {
      result = await api.changeInitialPassword(passwords.current, passwords.next);
    } catch {
      result = { ok: false, code: 'CHANGE_UNCERTAIN' };
    }
    if (result.ok) return;
    switch (result.code) {
      case 'INVALID_NEW':
        setError('新密码须为 8 至 256 个字符，且与临时密码不同。'); break;
      case 'NOT_WRITTEN':
        setError('密码未修改，请重试。'); break;
      case 'INVALID':
        returnToAccount('invalid-temporary'); return;
      case 'CHANGED_SIGN_IN_AGAIN':
        returnToAccount('confirmed'); return;
      case 'CANCELLED':
        returnToAccount(); return;
      default:
        returnToAccount('unknown'); return;
    }
    setSaving(false);
  };

  return (
    <form className="login-form" method="post" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <p className="login-copy">首次使用账号登录，请先修改临时密码。</p>
      {saving && <p className="login-copy" role="status">正在修改密码。若关窗，请先用新密码重新登录核对。</p>}
      {error && <p className="login-error" role="alert">{error}</p>}
      <div className="login-field">
        <Label htmlFor="initial-login-username">登录名</Label>
        <Input className="login-input" id="initial-login-username" name="username" autoComplete="username" value={username} readOnly />
      </div>
      {initialFields.map(({ field, label, autoComplete }) => (
        <div className="login-field" key={field}>
          <Label htmlFor={`initial-password-${field}`}>{label}</Label>
          <Input className="login-input" id={`initial-password-${field}`} name={`initial-password-${field}`}
            type="password" autoComplete={autoComplete} value={passwords[field]}
            autoFocus={field === 'current'} maxLength={256} disabled={saving}
            onChange={event => { setPasswords({ ...passwords, [field]: event.target.value }); setError(''); }} />
        </div>
      ))}
      <div className="login-actions">
        <Button type="submit" className="login-button" disabled={saving}>修改密码并登录</Button>
        <Button type="button" className="login-button" variant="outline" disabled={saving}
          onClick={() => returnToAccount()}>返回账号登录</Button>
      </div>
    </form>
  );
}
