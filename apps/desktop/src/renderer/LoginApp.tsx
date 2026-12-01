import { useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Segmented } from 'antd';
import { FoxHead } from './components/FoxHead';
import type { FirstPasswordRecovery, InitialPasswordChangeResult, LoginAudience, LoginChooserState } from '@shared/login-window';
import { IntakeAntdTheme } from './features/dashboard/intake-antd';
import './styles/radix-palette.css';
import './styles/workbench-tokens.css';
import './styles/login.css';

function readChooserState(search = window.location.search): LoginChooserState {
  const value = new URLSearchParams(search).get('loginState');
  return value === 'loading' || value === 'waiting' || value === 'failed' || value === 'cancelled' ? value : 'entry';
}

type AccountNotice = FirstPasswordRecovery | 'invalid-temporary';

const accountNotices = {
  confirmed: '上次提交的账号密码已修改，请用该账号的新密码登录。',
  unknown: '上次提交的改密结果仍待确认，请用该账号的新密码登录核对。',
  'invalid-temporary': '请重新验证管理员给你的临时密码。',
} satisfies Record<AccountNotice, string>;

function readPasswordRecovery(): FirstPasswordRecovery | null {
  const value = new URLSearchParams(window.location.search).get('passwordChange');
  return value === 'confirmed' || value === 'unknown' ? value : null;
}

export function LoginApp() {
  const [accountNotice, setAccountNotice] = useState<AccountNotice | null>(readPasswordRecovery);
  const [audience, setAudience] = useState<LoginAudience>(() => accountNotice ? 'account' : 'feishu');
  const [state, setState] = useState<LoginChooserState>(readChooserState);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const [initialChange, setInitialChange] = useState(false);
  const [failKind, setFailKind] = useState<'start' | 'open' | null>(null);
  const busy = state === 'loading' || state === 'waiting';
  const cancel = () => void window.loginWindow?.cancel();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void window.loginWindow?.cancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const chooseFeishu = async () => {
    setState('loading');
    setInvalid(false);
    setFailKind(null);
    const result = await window.loginWindow!.chooseFeishu();
    if (result.ok) { setState('waiting'); return; }
    if (result.code === 'CANCELLED') { setState('cancelled'); return; }
    if (result.code === 'UNAVAILABLE') { setFailKind('open'); setState('failed'); return; }
    setFailKind('start');
    setState('failed');
  };

  const submitAccount = async () => {
    setInvalid(false);
    setAccountUnavailable(false);
    setState('loading');
    const result = await window.loginWindow!.submitAccount(username, password);
    if (result.ok) return;
    if (result.code === 'CHANGE_REQUIRED') {
      setPassword('');
      setAccountNotice(null);
      setInitialChange(true);
      setState('entry');
      return;
    }
    if (result.code === 'INVALID') { setInvalid(true); setState('entry'); return; }
    if (result.code === 'UNAVAILABLE') { setAccountUnavailable(true); setState('entry'); return; }
    if (result.code === 'FAILED' || result.code === 'VALIDATION') { setFailKind('start'); setState('failed'); return; }
    if (result.code === 'CANCELLED') setState('cancelled');
  };

  const returnToAccount = (notice: AccountNotice | null = null) => {
    setInitialChange(false);
    setAccountNotice(notice);
  };

  const failedCopy = failKind === 'start' ? '无法开始登录。' : '无法打开浏览器，请重试。';

  let body;
  if (state === 'loading') {
    body = <>
      <p className="login-copy">{audience === 'account' ? '正在验证账号…' : '正在打开浏览器…'}</p>
      <div className="login-actions"><Button onClick={cancel}>取消</Button></div>
    </>;
  } else if (state === 'waiting') {
    body = <>
      <p className="login-copy">请在浏览器里完成授权，完成后这里会自动继续。</p>
      <div className="login-actions"><Button onClick={cancel}>取消</Button></div>
    </>;
  } else if (state === 'failed') {
    body = <>
      <p className="login-copy is-error" role="alert">{failedCopy}</p>
      <div className="login-actions">
        <Button type="primary" onClick={() => void chooseFeishu()}>重试</Button>
        <Button onClick={cancel}>取消</Button>
      </div>
    </>;
  } else if (state === 'cancelled') {
    body = <>
      <p className="login-copy">已取消登录。</p>
      <div className="login-actions">
        <Button type="primary" autoFocus onClick={() => { setState('entry'); setAudience('feishu'); setFailKind(null); }}>重新登录</Button>
      </div>
    </>;
  } else if (initialChange) {
    body = <InitialPasswordForm username={username} returnToAccount={returnToAccount} />;
  } else {
    body = <>
      <Segmented<LoginAudience>
        block
        className="login-segmented"
        aria-label="登录方式"
        value={audience}
        disabled={busy}
        options={[
          { label: '飞书', value: 'feishu' },
          { label: '账号', value: 'account' },
        ]}
        onChange={(value) => { setAudience(value); setInvalid(false); }}
      />
      {audience === 'feishu' ? <>
        <p className="login-copy">将用浏览器打开飞书登录。</p>
        <div className="login-actions">
          <Button type="primary" autoFocus disabled={busy} onClick={() => void chooseFeishu()}>飞书登录</Button>
          <Button disabled={busy} onClick={cancel}>取消</Button>
        </div>
      </> : (
        <Form layout="vertical" requiredMark={false} component={false}>
          <form className="login-form" onSubmit={(event) => { event.preventDefault(); void submitAccount(); }}>
          {accountNotice ? <p className="login-copy" role="status">{accountNotices[accountNotice]}</p> : null}
          {invalid ? <Alert type="error" showIcon={false} role="alert" title="账号或密码不正确，请重试。" /> : null}
          {accountUnavailable ? <Alert type="error" showIcon={false} role="alert" title="账号登录暂时不可用，请改用飞书或联系管理员。" /> : null}
          <p className="login-copy">使用管理员给你的登录名和密码。</p>
          <Form.Item label="登录名" htmlFor="login-username">
            <Input id="login-username" name="username" autoComplete="username" value={username} disabled={busy}
              onChange={(event) => { setUsername(event.target.value); setInvalid(false); }} />
          </Form.Item>
          <Form.Item label="密码" htmlFor="login-password">
            <Input.Password id="login-password" name="password" autoComplete="current-password" value={password} disabled={busy}
              visibilityToggle={false}
              onChange={(event) => { setPassword(event.target.value); setInvalid(false); }} />
          </Form.Item>
          <div className="login-actions">
            <Button type="primary" htmlType="submit" disabled={busy}>登录</Button>
            <Button disabled={busy} onClick={cancel}>取消</Button>
          </div>
          <p className="login-hint">忘记密码？请联系管理员，提供登录名。管理员核验身份后会重置密码。</p>
          <p className="login-hint">没有账号？请联系管理员开通。</p>
          </form>
        </Form>
      )}
    </>;
  }

  return (
    <IntakeAntdTheme>
      <div className="login-window">
        <header className="login-header">
          <FoxHead size={32} />
          <h1 className="login-title">登录</h1>
        </header>
        {body}
      </div>
    </IntakeAntdTheme>
  );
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
    setSaving(true);
    setError('');
    let result: InitialPasswordChangeResult;
    try {
      result = await window.loginWindow!.changeInitialPassword(passwords.current, passwords.next);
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
    <Form layout="vertical" requiredMark={false} component={false}>
      <form className="login-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p className="login-copy">首次使用账号登录，请先修改临时密码。</p>
        {saving && <p className="login-copy" role="status">正在修改密码。若关窗，请先用新密码重新登录核对。</p>}
        {error ? <Alert type="error" showIcon={false} role="alert" title={error} /> : null}
        <Form.Item label="登录名" htmlFor="initial-login-username">
          <Input id="initial-login-username" name="username" autoComplete="username" value={username} readOnly />
        </Form.Item>
        {initialFields.map(({ field, label, autoComplete }) => (
          <Form.Item key={field} label={label} htmlFor={`initial-password-${field}`}>
            <Input.Password id={`initial-password-${field}`} name={`initial-password-${field}`} autoComplete={autoComplete}
              value={passwords[field]} autoFocus={field === 'current'} maxLength={256} disabled={saving} visibilityToggle={false}
              onChange={event => { setPasswords({ ...passwords, [field]: event.target.value }); setError(''); }} />
          </Form.Item>
        ))}
        <div className="login-actions">
          <Button type="primary" htmlType="submit" loading={saving} disabled={saving}>修改密码并登录</Button>
          <Button disabled={saving} onClick={() => returnToAccount()}>返回账号登录</Button>
        </div>
      </form>
    </Form>
  );
}
