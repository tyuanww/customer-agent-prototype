import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoginWindowApi } from '../../src/shared/login-window';
import { LoginApp } from '../../src/renderer/LoginApp';

afterEach(() => {
  cleanup();
  delete window.loginWindow;
  window.history.replaceState({}, '', '/');
});

function mountLogin(
  submitAccount?: LoginWindowApi['submitAccount'],
  chooseFeishu?: LoginWindowApi['chooseFeishu'],
  changeInitialPassword?: LoginWindowApi['changeInitialPassword'],
) {
  const api = {
    chooseFeishu: vi.fn(chooseFeishu ?? (async () => ({ ok: true as const }))),
    submitAccount: vi.fn(submitAccount ?? (async () => ({ ok: false as const, code: 'INVALID' as const }))),
    changeInitialPassword: vi.fn(changeInitialPassword ?? (async () => ({ ok: true as const }))),
    cancel: vi.fn(async () => undefined),
  };
  window.loginWindow = api;
  const view = render(<LoginApp />);
  return { ...api, ...view };
}

function submitForm(username: string, password: string) {
  fireEvent.change(screen.getByRole('textbox', { name: '登录名' }), { target: { value: username } });
  fireEvent.change(screen.getByLabelText('密码', { exact: true }), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
}

describe('LoginApp', () => {
  it('shows the account form and both login methods together', () => {
    mountLogin();
    expect(screen.getByRole('heading', { name: '使用账号和飞书账号登录' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '登录' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '飞书登录' })).toBeEnabled();
    expect(screen.getByLabelText('登录名')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('密码', { exact: true })).toHaveAttribute('autocomplete', 'current-password');
    expect(screen.getByText('没有账号或忘记密码，请联系管理员。')).toBeVisible();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('keeps account recovery and service errors free of unavailable login methods', async () => {
    window.history.replaceState({}, '', '/?loginMode=account&loginState=waiting&passwordChange=unknown');
    const { chooseFeishu } = mountLogin(async () => ({ ok: false, code: 'UNAVAILABLE' }));
    expect(screen.getByRole('heading')).toHaveTextContent('使用账号登录');
    expect(screen.getByRole('status')).toHaveTextContent('改密结果仍待确认');
    expect(screen.queryByText('或')).toBeNull();
    submitForm('alice', 'secret');
    expect(await screen.findByRole('alert')).toHaveTextContent('账号登录暂时不可用，请联系管理员。');
    expect(screen.queryByText(/飞书/)).toBeNull();
    expect(chooseFeishu).not.toHaveBeenCalled();
  });

  it('shows and hides the password without submitting', () => {
    const { submitAccount } = mountLogin();
    const password = screen.getByLabelText('密码', { exact: true });
    fireEvent.change(password, { target: { value: 'synthetic-password' } });
    expect(password).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: '显示密码' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue('synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
    expect(password).toHaveAttribute('type', 'password');
    expect(submitAccount).not.toHaveBeenCalled();
  });

  it('shows browser-open copy while Feishu login is in flight, then waits in the chooser', async () => {
    let finish!: (value: { ok: true }) => void;
    const { chooseFeishu, cancel } = mountLogin(undefined, () => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '飞书登录' }));
    expect(chooseFeishu).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await screen.findByText('正在打开浏览器…')).toBeInTheDocument();
    finish({ ok: true });
    expect(await screen.findByText('请在浏览器里完成授权，完成后这里会自动继续。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('distinguishes a blocked browser from a rejected authorize URL', async () => {
    const { chooseFeishu } = mountLogin(undefined, async () => ({ ok: false, code: 'UNAVAILABLE' }));
    fireEvent.click(screen.getByRole('button', { name: '飞书登录' }));
    expect(await screen.findByText('无法打开浏览器，请重试。')).toBeInTheDocument();
    chooseFeishu.mockResolvedValueOnce({ ok: false, code: 'VALIDATION' });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('无法开始登录。')).toBeInTheDocument();
  });

  it('submits the account form through the login preload and keeps invalid copy generic', async () => {
    const { submitAccount } = mountLogin();
    submitForm('synthetic_agent', 'nope');
    expect(submitAccount).toHaveBeenCalledWith('synthetic_agent', 'nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，请重试。');
    expect(screen.getByText('没有账号或忘记密码，请联系管理员。')).toBeVisible();
    expect(screen.getByRole('button', { name: '飞书登录' })).toBeEnabled();
  });

  it('shows account busy copy while the password check is in flight', async () => {
    let finish!: (value: { ok: false; code: 'INVALID' }) => void;
    mountLogin(() => new Promise((resolve) => { finish = resolve; }));
    submitForm('synthetic_agent', 'synthetic-password');
    expect(await screen.findByText('正在验证账号…')).toBeInTheDocument();
    finish({ ok: false, code: 'INVALID' });
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，请重试。');
  });

  it('retries the account login after a startup failure', async () => {
    const { submitAccount, chooseFeishu } = mountLogin(async () => ({ ok: false, code: 'FAILED' }));
    submitForm('synthetic_agent', 'synthetic-password');
    expect(await screen.findByRole('alert')).toHaveTextContent('无法开始登录。');
    submitAccount.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('账号登录暂时不可用，请改用飞书或联系管理员。');
    expect(submitAccount).toHaveBeenCalledTimes(2);
    expect(submitAccount).toHaveBeenLastCalledWith('synthetic_agent', 'synthetic-password');
    expect(chooseFeishu).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '飞书登录' })).toBeEnabled();
  });

  it('prompts for a first change and returns an uncertain result to the cleared sign-in form', async () => {
    const { changeInitialPassword, submitAccount } = mountLogin(async () => ({ ok: false, code: 'CHANGE_REQUIRED' }), undefined,
      async () => ({ ok: false, code: 'CHANGE_UNCERTAIN' }));
    submitForm('alice', 'temp-password');
    const change = await screen.findByRole('button', { name: '修改密码并登录' });
    const temporary = screen.getByLabelText('临时密码');
    expect(temporary).toHaveValue('');
    expect(temporary).toHaveAttribute('autocomplete', 'current-password');
    fireEvent.change(temporary, { target: { value: 'temp-password' } });
    fireEvent.change(screen.getByLabelText('新密码', { exact: true }), { target: { value: ' new-password ' } });
    fireEvent.click(change);
    expect(await screen.findByRole('alert')).toHaveTextContent('两次输入的新密码不一致');
    expect(changeInitialPassword).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: ' new-password ' } });
    fireEvent.click(change);
    expect(changeInitialPassword).toHaveBeenCalledExactlyOnceWith('temp-password', ' new-password ');
    expect(await screen.findByText(/上次提交的改密结果仍待确认/)).toHaveAttribute('role', 'status');
    expect(screen.getByLabelText('密码', { exact: true })).toHaveValue('');
    expect(screen.queryByRole('button', { name: '修改密码并登录' })).not.toBeInTheDocument();
    submitAccount.mockResolvedValueOnce({ ok: false, code: 'INVALID' });
    fireEvent.change(screen.getByLabelText('密码', { exact: true }), { target: { value: ' new-password ' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，请重试。');
    expect(screen.getByRole('status')).toHaveTextContent('上次提交的改密结果仍待确认');
    expect(changeInitialPassword).toHaveBeenCalledOnce();
  });

  it('opens with the confirmed recovery notice and empty credentials', () => {
    window.history.replaceState({}, '', '/?role=login&passwordChange=confirmed');
    mountLogin();
    expect(screen.getByRole('status')).toHaveTextContent('上次提交的账号密码已修改，请用该账号的新密码登录。');
    expect(screen.getByLabelText('登录名')).toHaveValue('');
    expect(screen.getByLabelText('密码', { exact: true })).toHaveValue('');
  });

  it('cancels from Escape', () => {
    const { cancel } = mountLogin();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(cancel).toHaveBeenCalled();
  });
});
