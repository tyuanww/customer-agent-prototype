import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { IntakePermissions } from '../../src/renderer/features/dashboard/IntakePermissions';
import {
  SEAT_CREATED_WITHOUT_PASSWORD,
  type SeatAccountApi,
  type SeatAccountIntent,
  type SeatAccountReply,
} from '../../src/shared/seat-account-intent';

const syntheticPassword = '  synthetic batch password  ';
const emptyList = { ok: true, action: 'list', seats: [] } satisfies SeatAccountReply;

function created(intent: Extract<SeatAccountIntent, { action: 'create' }>): SeatAccountReply {
  return {
    ok: true,
    action: 'create',
    seat: { displayName: intent.displayName, username: intent.username, post: intent.post, enabled: true },
  };
}

const settings = <IntakePermissions canViewGrantSettings={false} canManageAccounts active />;

async function openBatch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '批量建号' }));
  return screen.getByRole('dialog', { name: '批量建号' });
}

function fillRow(dialog: HTMLElement, index: number, name: string, username: string, password = syntheticPassword) {
  const row = within(within(dialog).getByRole('group', { name: `第 ${index} 行` }));
  fireEvent.change(row.getByLabelText('姓名'), { target: { value: name } });
  fireEvent.change(row.getByLabelText('登录名'), { target: { value: username } });
  fireEvent.change(row.getByLabelText('密码'), { target: { value: password } });
  return row;
}

function submitButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: '确认建号' });
}

function mutations(command: ReturnType<typeof vi.fn<SeatAccountApi['command']>>) {
  return command.mock.calls.map(([intent]) => intent).filter(intent => intent.action !== 'list');
}

function deferredReply() {
  let resolve = (_reply: SeatAccountReply) => {};
  const promise = new Promise<SeatAccountReply>(settle => { resolve = settle; });
  return { promise, resolve };
}

afterEach(() => { delete window.dashboardSeats; });

it('checks every row before creating and sends the validated batch in order through the existing command', async () => {
  const user = userEvent.setup();
  const first = deferredReply();
  const command = vi.fn<SeatAccountApi['command']>(async intent => {
    if (intent.action !== 'create') return emptyList;
    return intent.username === 'batch-one' ? first.promise : created(intent);
  });
  window.dashboardSeats = { command };
  const { rerender } = render(<IntakePermissions canViewGrantSettings={false} canManageAccounts={false} active />);
  expect(screen.queryByRole('button', { name: '批量建号' })).not.toBeInTheDocument();
  rerender(settings);
  const dialog = await openBatch(user);
  await user.click(submitButton(dialog));
  expect(within(dialog).getByRole('alert')).toHaveTextContent('第 1 行：姓名');
  fillRow(dialog, 1, '合成批量一', 'batch-one');
  await user.click(within(dialog).getByRole('button', { name: '添加一行' }));
  const second = fillRow(dialog, 2, '合成批量二', ' batch-one ');
  await user.click(submitButton(dialog));
  expect(within(dialog).getByRole('alert')).toHaveTextContent('第 2 行：批次内登录名重复');
  fillRow(dialog, 2, '合成批量一', 'batch-two');
  await user.click(submitButton(dialog));
  expect(within(dialog).getByRole('alert')).toHaveTextContent('第 2 行：批次内姓名重复');
  fillRow(dialog, 2, '合成批量二', 'batch-two', 'short');
  await user.click(submitButton(dialog));
  expect(within(dialog).getByRole('alert')).toHaveTextContent('第 2 行：密码须为 8 至 256 个字符');
  expect(mutations(command)).toEqual([]);

  fillRow(dialog, 2, '合成批量二', 'batch-two');
  await user.click(second.getByRole('combobox', { name: '岗位' }));
  await user.click(await screen.findByRole('option', { name: '客服主管' }));
  await user.click(submitButton(dialog));
  const firstIntent = {
    action: 'create', displayName: '合成批量一', username: 'batch-one', password: syntheticPassword, post: '客服',
  } satisfies SeatAccountIntent;
  expect(mutations(command)).toEqual([firstIntent]);
  expect(within(dialog).getByRole('status')).toHaveTextContent('已完成 0 / 2');
  expect(within(dialog).queryByRole('button', { name: '确认建号' })).not.toBeInTheDocument();

  await act(async () => { first.resolve(created(firstIntent)); });
  expect(mutations(command)).toEqual([firstIntent, {
    action: 'create', displayName: '合成批量二', username: 'batch-two', password: syntheticPassword, post: '客服主管',
  }]);
  expect(within(dialog).getByRole('status')).toHaveTextContent('2 个账号建号成功');
  expect(within(dialog).getAllByRole('listitem').map(row => row.textContent)).toEqual([
    'batch-one · 已建号',
    'batch-two · 已建号',
  ]);
  expect(command).toHaveBeenLastCalledWith({ action: 'list' });
});

it('stops after a partial create, never submits the remaining row, and opens the existing reset for that login', async () => {
  const user = userEvent.setup();
  const command = vi.fn<SeatAccountApi['command']>(async intent => {
    if (intent.action === 'create' && intent.username === 'batch-partial') {
      return { ok: false, kind: 'created-without-password', username: intent.username, message: SEAT_CREATED_WITHOUT_PASSWORD };
    }
    if (intent.action === 'create') return created(intent);
    if (intent.action === 'reset') return { ok: true, action: 'reset', username: intent.username };
    return emptyList;
  });
  window.dashboardSeats = { command };
  render(settings);
  const dialog = await openBatch(user);
  fillRow(dialog, 1, '合成成功账号', 'batch-done');
  await user.click(within(dialog).getByRole('button', { name: '添加一行' }));
  fillRow(dialog, 2, '合成待恢复账号', 'batch-partial');
  await user.click(within(dialog).getByRole('button', { name: '添加一行' }));
  fillRow(dialog, 3, '合成未提交账号', 'batch-unattempted');
  await user.click(submitButton(dialog));
  expect(within(dialog).getByRole('status')).toHaveTextContent('1 个账号建号成功');
  expect(within(dialog).getAllByRole('listitem').map(row => row.textContent)).toEqual([
    'batch-done · 已建号',
    'batch-partial · 已建号，密码待确认',
    'batch-unattempted · 未提交',
  ]);
  expect(dialog.querySelector('input[type="password"]')).toBeNull();
  expect(within(dialog).queryByRole('button', { name: '确认建号' })).not.toBeInTheDocument();
  expect(mutations(command).map(intent => intent.username)).toEqual(['batch-done', 'batch-partial']);

  await user.click(within(dialog).getByRole('button', { name: '立即重置密码' }));
  const reset = screen.getByRole('dialog', { name: '重置密码' });
  expect(reset).toHaveTextContent('batch-partial');
  expect(within(reset).getByLabelText('新密码')).toHaveValue('');
  await user.type(within(reset).getByLabelText('新密码'), 'synthetic reset password');
  await user.click(within(reset).getByRole('button', { name: '确认重置' }));
  expect(mutations(command)).toHaveLength(3);
  expect(mutations(command).at(-1)).toEqual({ action: 'reset', username: 'batch-partial', password: 'synthetic reset password' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it.each([
  { name: 'an unresolved reply', work: () => Promise.resolve({ ok: false, message: '操作结果还未确认。' } satisfies SeatAccountReply) },
  { name: 'a bridge rejection', work: () => Promise.reject(new Error('synthetic reply lost')) },
  { name: 'a refusal', work: () => Promise.resolve({ ok: false, message: '当前身份不能管理账号。' } satisfies SeatAccountReply) },
])('stops on $name and offers no batch resend', async ({ work }) => {
  const user = userEvent.setup();
  const command = vi.fn<SeatAccountApi['command']>(async intent => intent.action === 'create' ? work() : emptyList);
  window.dashboardSeats = { command };
  render(settings);
  const dialog = await openBatch(user);
  fillRow(dialog, 1, '合成待核对账号', 'batch-check');
  await user.click(within(dialog).getByRole('button', { name: '添加一行' }));
  fillRow(dialog, 2, '合成未提交账号', 'batch-later');
  await user.click(submitButton(dialog));
  expect(within(dialog).getByText('请按此登录名核对账号列表。结果未确认时请勿重新建号。')).toBeVisible();
  expect(within(dialog).getAllByRole('listitem')[1]).toHaveTextContent('batch-later · 未提交');
  expect(within(dialog).queryByRole('button', { name: '确认建号' })).not.toBeInTheDocument();
  expect(mutations(command).map(intent => intent.username)).toEqual(['batch-check']);

  await user.click(within(dialog).getByRole('button', { name: '关闭' }));
  const fresh = await openBatch(user);
  expect(within(fresh).getAllByRole('group')).toHaveLength(1);
  expect(within(fresh).getByLabelText('密码')).toHaveValue('');
  expect(mutations(command)).toHaveLength(1);
});

it('drops the remaining queue when the account capability is lost mid-batch', async () => {
  const user = userEvent.setup();
  const first = deferredReply();
  const command = vi.fn<SeatAccountApi['command']>(async intent => intent.action === 'create' ? first.promise : emptyList);
  window.dashboardSeats = { command };
  const { rerender } = render(settings);
  const dialog = await openBatch(user);
  fillRow(dialog, 1, '合成在途账号', 'batch-in-flight');
  await user.click(within(dialog).getByRole('button', { name: '添加一行' }));
  fillRow(dialog, 2, '合成未提交账号', 'batch-later');
  await user.click(submitButton(dialog));
  rerender(<IntakePermissions canViewGrantSettings={false} canManageAccounts={false} active />);
  await act(async () => { first.resolve(created({
    action: 'create', displayName: '合成在途账号', username: 'batch-in-flight', password: syntheticPassword, post: '客服',
  })); });
  expect(screen.queryByRole('dialog', { name: '批量建号' })).not.toBeInTheDocument();
  expect(mutations(command).map(intent => intent.username)).toEqual(['batch-in-flight']);
});
