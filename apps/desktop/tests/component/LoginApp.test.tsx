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

describe('LoginApp', () => {
  it('defaults to Feishu and only labels the chooser 飞书 / 账号', () => {
    const { container } = mountLogin();
    expect(screen.getByRole('button', { name: '飞书登录' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '飞书' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '账号' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: '飞书' }).closest('.ant-segmented-item')).toHaveClass('ant-segmented-item-selected');
    expect(screen.getByText('将用浏览器打开飞书登录。')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/内部|外包|将在此窗口打开/);
  });

  it('shows browser-open copy while Feishu login is in flight, then waits in the chooser', async () => {
    let finish!: (value: { ok: true }) => void;
    mountLogin(undefined, () => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '飞书登录' }));
    expect(await screen.findByText('正在打开浏览器…')).toBeInTheDocument();
    finish({ ok: true });
    expect(await screen.findByText('请在浏览器里完成授权，完成后这里会自动继续。')).toBeInTheDocument();
  });

  it('distinguishes a blocked browser from a rejected authorize URL', async () => {
    const { chooseFeishu } = mountLogin(undefined, async () => ({ ok: false, code: 'UNAVAILABLE' }));
    fireEvent.click(screen.getByRole('button', { name: '飞书登录' }));
    expect(await screen.findByText('无法打开浏览器，请重试。')).toBeInTheDocument();
    chooseFeishu.mockResolvedValueOnce({ ok: false, code: 'VALIDATION' });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('无法开始登录。')).toBeInTheDocument();
  });

  it('shows separate password recovery and account setup instructions on the account tab', () => {
    mountLogin();
    expect(screen.queryByText(/忘记密码/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: '账号' }));

    expect(screen.getByText('忘记密码？请联系管理员，提供登录名。管理员核验身份后会重置密码。')).toBeVisible();
    expect(screen.getByText('没有账号？请联系管理员开通。')).toBeVisible();
    expect(screen.getByRole('button', { name: '登录' })).toBeEnabled();
  });

  it('submits the account form through the login preload and keeps invalid copy generic', async () => {
    const { submitAccount } = mountLogin();
    fireEvent.click(screen.getByRole('radio', { name: '账号' }));
    fireEvent.change(screen.getByRole('textbox', { name: '登录名' }), { target: { value: 'synthetic_agent' } });
    fireEvent.change(document.querySelector('input[name="password"]') as HTMLInputElement, { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(submitAccount).toHaveBeenCalledWith('synthetic_agent', 'nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，请重试。');
    expect(screen.queryByText('正在打开浏览器…')).not.toBeInTheDocument();
  });

  it('shows account busy copy while the password check is in flight', async () => {
    let finish!: (value: { ok: false; code: 'INVALID' }) => void;
    mountLogin(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('radio', { name: '账号' }));
    fireEvent.change(screen.getByRole('textbox', { name: '登录名' }), { target: { value: 'synthetic_agent' } });
    fireEvent.change(document.querySelector('input[name="password"]') as HTMLInputElement, { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('正在验证账号…')).toBeInTheDocument();
    finish({ ok: false, code: 'INVALID' });
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，请重试。');
  });

  it('prompts for a first change and returns an uncertain result to the cleared sign-in form', async () => {
    const { changeInitialPassword, submitAccount } = mountLogin(async () => ({ ok: false, code: 'CHANGE_REQUIRED' }), undefined,
      async () => ({ ok: false, code: 'CHANGE_UNCERTAIN' }));
    fireEvent.click(screen.getByRole('radio', { name: '账号' }));
    fireEvent.change(screen.getByRole('textbox', { name: '登录名' }), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('密码', { exact: true }), { target: { value: 'temp-password' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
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

  it('opens the account tab with the confirmed recovery notice and empty credentials', () => {
    window.history.replaceState({}, '', '/?role=login&passwordChange=confirmed');
    mountLogin();
    expect(screen.getByRole('radio', { name: '账号' })).toBeChecked();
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
