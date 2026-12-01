import { Button, Input, Modal, Select } from 'antd';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { DEFAULT_INTAKE_POST, INTAKE_POSTS, type IntakePost } from '@shared/intake-post-actions';
import { isSeatAccountUsername, type SeatAccountApi, type SeatAccountIntent } from '@shared/seat-account-intent';

const MAX_ROWS = 20;
const POSTS = INTAKE_POSTS.map(post => ({ value: post, label: post }));
const UNCONFIRMED = '建号结果暂未确认。';

type CreateSeat = Extract<SeatAccountIntent, { action: 'create' }>;
type DraftRow = { id: number; post: IntakePost };
type SeatOutcome = { username: string } & (
  | { kind: 'created' | 'partial' | 'unattempted' }
  | { kind: 'stopped'; message: string }
);
type BatchView =
  | { kind: 'editing'; rows: DraftRow[]; error: string }
  | { kind: 'saving'; total: number; created: number }
  | { kind: 'finished'; outcomes: SeatOutcome[] };
type BatchRun = { kind: 'saving'; queue: CreateSeat[] } | { kind: 'finished' };

function newDraft(): BatchView {
  return { kind: 'editing', rows: [{ id: 0, post: DEFAULT_INTAKE_POST }], error: '' };
}

function clearPasswords(form: HTMLFormElement | null) {
  for (const field of form?.querySelectorAll<HTMLInputElement>('input[name^="password-"]') ?? []) {
    field.value = '';
    field.defaultValue = '';
  }
}

function validate(form: HTMLFormElement, rows: readonly DraftRow[]): CreateSeat[] | string {
  if (rows.length < 1 || rows.length > MAX_ROWS) return `请输入 1 至 ${MAX_ROWS} 个账号。`;
  const fields = new FormData(form);
  const usernames = new Set<string>();
  const names = new Set<string>();
  const queue: CreateSeat[] = [];
  for (const [index, { id, post }] of rows.entries()) {
    const displayName = String(fields.get(`name-${id}`) ?? '').trim();
    const username = String(fields.get(`username-${id}`) ?? '').trim();
    const password = String(fields.get(`password-${id}`) ?? '');
    const row = `第 ${index + 1} 行`;
    if (!displayName || displayName.length > 256 || /\p{Cc}/u.test(displayName)) return `${row}：姓名须为 1 至 256 字，且不能含控制字符。`;
    if (!isSeatAccountUsername(username)) return `${row}：登录名只能用字母、数字、下划线或连字符，最长 64 位。`;
    if (password.length < 8 || password.length > 256) return `${row}：密码须为 8 至 256 个字符，前后空格会保留。`;
    if (usernames.has(username)) return `${row}：批次内登录名重复。`;
    if (names.has(displayName)) return `${row}：批次内姓名重复，请在姓名里加区分。`;
    usernames.add(username);
    names.add(displayName);
    queue.push({ action: 'create', displayName, username, post, password });
  }
  return queue;
}

async function createOne(api: SeatAccountApi, intent: CreateSeat): Promise<SeatOutcome> {
  const { username } = intent;
  try {
    const response = api.command({ ...intent });
    intent.password = '';
    const reply = await response;
    if (reply.ok && reply.action === 'create' && reply.seat.username === username) return { kind: 'created', username };
    if (!reply.ok && 'kind' in reply && reply.kind === 'created-without-password' && reply.username === username) {
      return { kind: 'partial', username };
    }
    return { kind: 'stopped', username, message: reply.ok ? UNCONFIRMED : reply.message };
  } catch {
    intent.password = '';
    return { kind: 'stopped', username, message: UNCONFIRMED };
  }
}

const OUTCOME_LABEL = {
  created: '已建号',
  partial: '已建号，密码待确认',
  stopped: '已停止',
  unattempted: '未提交',
} satisfies Record<SeatOutcome['kind'], string>;

export function SeatBatchCreate({ open, onClose, onSettled, onReset }: {
  open: boolean;
  onClose: () => void;
  onSettled: () => void;
  onReset: (username: string) => void;
}) {
  const id = useId();
  const [view, setView] = useState<BatchView>(newDraft);
  const run = useRef<BatchRun | null>(null);
  const nextRow = useRef(1);
  const form = useRef<HTMLFormElement>(null);
  const errorSummary = useRef<HTMLParagraphElement>(null);
  const error = view.kind === 'editing' ? view.error : '';
  const saving = view.kind === 'saving';

  useEffect(() => { if (error) errorSummary.current?.focus(); }, [error]);
  useLayoutEffect(() => () => {
    if (run.current?.kind === 'saving') run.current.queue.length = 0;
    run.current = null;
  }, []);

  async function createBatch(api: SeatAccountApi, queue: CreateSeat[]) {
    const total = queue.length;
    const outcomes: SeatOutcome[] = [];
    run.current = { kind: 'saving', queue };
    setView({ kind: 'saving', total, created: 0 });
    for (let intent = queue.shift(); intent; intent = queue.shift()) {
      const outcome = await createOne(api, intent);
      // A closed settings page may have lost its account capability while the last request was in flight.
      if (run.current?.kind !== 'saving' || run.current.queue !== queue) {
        onSettled();
        return;
      }
      outcomes.push(outcome);
      if (outcome.kind !== 'created') break;
      setView({ kind: 'saving', total, created: outcomes.length });
    }
    for (const { username } of queue) outcomes.push({ kind: 'unattempted', username });
    queue.length = 0;
    run.current = { kind: 'finished' };
    setView({ kind: 'finished', outcomes });
    onSettled();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view.kind !== 'editing' || run.current !== null) return;
    const api = window.dashboardSeats;
    if (!api) {
      setView({ ...view, error: '账号暂不可用。' });
      return;
    }
    const queue = validate(event.currentTarget, view.rows);
    if (typeof queue === 'string') {
      setView({ ...view, error: queue });
      return;
    }
    clearPasswords(event.currentTarget);
    void createBatch(api, queue);
  }

  function close() {
    if (run.current?.kind === 'saving') return;
    clearPasswords(form.current);
    onClose();
  }

  const partial = view.kind === 'finished' ? view.outcomes.find(outcome => outcome.kind === 'partial') : undefined;
  const editing = view.kind === 'editing';
  return <Modal open={open} title="批量建号" width={760} destroyOnHidden
    transitionName="" maskTransitionName="" mask={{ closable: false }}
    keyboard={!saving} closable={editing}
    styles={{ body: { maxHeight: 'min(64vh, 560px)', overflowY: 'auto', overscrollBehavior: 'contain' } }}
    onCancel={close} afterClose={() => { run.current = null; setView(newDraft()); }}
    footer={editing ? <>
      <Button onClick={close}>取消</Button>
      <Button type="primary" htmlType="submit" form={id}>确认建号</Button>
    </> : saving ? null : <>
      <Button autoFocus={!partial} onClick={close}>关闭</Button>
      {partial && <Button autoFocus type="primary" onClick={() => onReset(partial.username)}>立即重置密码</Button>}
    </>}>
    {view.kind === 'editing' && <form id={id} ref={form} method="post" noValidate onSubmit={submit}>
      <p>单次最多 {MAX_ROWS} 个账号，确认后按顺序创建。每个账号的密码须为 8 至 256 个字符。</p>
      {error && <p ref={errorSummary} role="alert" tabIndex={-1}>{error}</p>}
      {view.rows.map((row, index) => {
        const field = (name: string) => `${id}-${row.id}-${name}`;
        return <fieldset key={row.id} className="seat-batch-row" onInput={() => {
          if (error) setView({ ...view, error: '' });
        }}>
          <legend>第 {index + 1} 行</legend>
          <label htmlFor={field('name')}>姓名
            <Input id={field('name')} name={`name-${row.id}`} autoComplete="off" required autoFocus />
          </label>
          <label htmlFor={field('username')}>登录名
            <Input id={field('username')} name={`username-${row.id}`} required
              autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
          </label>
          <label htmlFor={field('password')}>密码
            <Input.Password id={field('password')} name={`password-${row.id}`} autoComplete="new-password" minLength={8} required />
          </label>
          <label htmlFor={field('post')}><span id={field('post-label')}>岗位</span>
            <Select<IntakePost> id={field('post')} aria-labelledby={field('post-label')} value={row.post} virtual={false} options={POSTS}
              onChange={post => setView({ ...view, rows: view.rows.map(item => item.id === row.id ? { ...item, post } : item) })} />
          </label>
          <Button aria-label={`删除第 ${index + 1} 行`} type="text" disabled={view.rows.length === 1}
            onClick={() => setView({ kind: 'editing', rows: view.rows.filter(item => item.id !== row.id), error: '' })}>删除</Button>
        </fieldset>;
      })}
      <Button disabled={view.rows.length >= MAX_ROWS} onClick={() => {
        setView({ kind: 'editing', rows: [...view.rows, { id: nextRow.current++, post: DEFAULT_INTAKE_POST }], error: '' });
      }}>添加一行</Button>
    </form>}
    {view.kind === 'saving' && <p role="status">正在建号，已完成 {view.created} / {view.total}。</p>}
    {view.kind === 'finished' && <>
      <p role="status">本批次已结束，{view.outcomes.filter(outcome => outcome.kind === 'created').length} 个账号建号成功。</p>
      <ul className="seat-batch-results" aria-label="逐行结果">
        {view.outcomes.map(outcome => <li key={outcome.username}>
          <strong>{outcome.username}</strong> · {OUTCOME_LABEL[outcome.kind]}
          {outcome.kind === 'stopped' && <>
            <p>{outcome.message}</p>
            <p>请按此登录名核对账号列表。结果未确认时请勿重新建号。</p>
          </>}
        </li>)}
      </ul>
    </>}
  </Modal>;
}
