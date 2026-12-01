import { Button, Input, Modal, Space } from 'antd';
import { useEffect, useId, useRef, useState, type ComponentRef, type FormEvent } from 'react';
import type { SeatSelfPasswordApi, SeatSelfPasswordIntent, SeatSelfPasswordReply } from '../../../shared/seat-self-password';

export function SeatSelfPasswordDialog({ api, onClose }: Readonly<{
  api: SeatSelfPasswordApi;
  onClose: () => void;
}>) {
  const formId = useId();
  const currentInput = useRef<ComponentRef<typeof Input.Password>>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [outcome, setOutcome] = useState<SeatSelfPasswordReply | { phase: 'loading' }>({ phase: 'loading' });
  const [working, setWorking] = useState(false);
  const submitting = useRef(false);
  const [confirmationInvalid, setConfirmationInvalid] = useState(false);
  const passwordForm = outcome.phase === 'ready' || outcome.phase === 'failed';

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const status = await api.command({ action: 'status' });
        if (!active) return;
        setOutcome(status);
        if (status.phase === 'busy') {
          const settled = await api.command({ action: 'recover' });
          if (active) setOutcome(settled);
        }
      } catch {
        if (active) setOutcome({ phase: 'unavailable' });
      }
    };
    void load();
    return () => { active = false; };
  }, [api]);

  useEffect(() => {
    if (passwordForm) currentInput.current?.focus();
  }, [passwordForm]);

  async function command(intent: SeatSelfPasswordIntent) {
    if (submitting.current) return;
    submitting.current = true;
    setWorking(true);
    if (intent.action === 'change') setOutcome({ phase: 'busy' });
    try {
      setOutcome(await api.command(intent));
    } catch {
      setOutcome({ phase: 'unknown' });
    } finally {
      setWorking(false);
      submitting.current = false;
    }
  }

  function clearPasswords() {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmation('');
  }

  function close() {
    clearPasswords();
    onClose();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (newPassword !== confirmation) {
      setConfirmationInvalid(true);
      event.currentTarget.querySelector<HTMLInputElement>('[name="confirmation"]')?.focus();
      return;
    }
    clearPasswords();
    void command({ action: 'change', currentPassword, newPassword });
  }

  const unavailable = outcome.phase === 'unavailable' || outcome.phase === 'ineligible';
  return <Modal
    title="修改密码" open width={440} mask={{ closable: false }}
    onCancel={close}
    afterOpenChange={open => { if (open) currentInput.current?.focus(); }}
    footer={<Space>
      <Button autoInsertSpace={false} onClick={close}>{passwordForm ? '取消' : '关闭'}</Button>
      {outcome.phase === 'unknown' && <Button type="primary" autoInsertSpace={false} loading={working}
        onClick={() => void command({ action: 'recover' })}>核对上次修改</Button>}
      {outcome.phase === 'changed' && <Button autoInsertSpace={false}
        onClick={() => setOutcome({ phase: 'ready' })}>再次修改</Button>}
      {passwordForm && <Button type="primary" autoInsertSpace={false}
        htmlType="submit" form={formId}>保存密码</Button>}
    </Space>}
  >
    {outcome.phase === 'changed' && <p role="status">密码已修改。下次登录请使用新密码。</p>}
    {unavailable && <p role="status">当前无法核对或修改密码。请关闭后重新打开账号菜单。</p>}
    {outcome.phase === 'loading' && <p role="status">正在读取密码状态…</p>}
    {outcome.phase === 'busy' && <p role="status">正在确认修改结果。关闭后可再次打开查看。</p>}
    {outcome.phase === 'unknown' && <p role="status">
      {working ? '正在核对上次修改…' : '上次修改结果还未确认。可以核对原操作，或重新登录核对密码。'}
    </p>}
    {outcome.phase === 'failed' && <p role="alert">{outcome.message}</p>}
    {passwordForm && <form id={formId} method="post" aria-label="修改密码" onSubmit={submit}>
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        <div>
          <label htmlFor={`${formId}-current`}>当前密码</label>
          <Input.Password ref={currentInput} id={`${formId}-current`} name="currentPassword" autoComplete="current-password"
            required maxLength={256} disabled={working} value={currentPassword}
            onChange={event => setCurrentPassword(event.target.value)} />
        </div>
        <div>
          <label htmlFor={`${formId}-new`}>新密码</label>
          <Input.Password id={`${formId}-new`} name="newPassword" autoComplete="new-password"
            aria-describedby={`${formId}-hint`} required minLength={8} maxLength={256} disabled={working} value={newPassword}
            onChange={event => { setNewPassword(event.target.value); setConfirmationInvalid(false); }} />
          <small id={`${formId}-hint`}>8 至 256 个字符，前后空格会保留。</small>
        </div>
        <div>
          <label htmlFor={`${formId}-confirmation`}>确认新密码</label>
          <Input.Password id={`${formId}-confirmation`} name="confirmation" autoComplete="new-password"
            aria-invalid={confirmationInvalid || undefined} aria-describedby={confirmationInvalid ? `${formId}-mismatch` : undefined}
            required maxLength={256} disabled={working} value={confirmation}
            onChange={event => { setConfirmation(event.target.value); setConfirmationInvalid(false); }} />
          {confirmationInvalid && <p id={`${formId}-mismatch`} role="alert">两次输入的新密码不一致。</p>}
        </div>
      </Space>
    </form>}
  </Modal>;
}
