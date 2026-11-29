import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { IntakeUploadView } from '../../src/shared/content-intake-upload';
import type { IntakeManagementApi, IntakeManagementView } from '../../src/shared/content-intake-management';
import { IntakeUpload } from '../../src/renderer/features/dashboard/IntakeUpload';
import { IntakeManagement } from '../../src/renderer/features/dashboard/IntakeManagement';
import { intakeManagementData } from '../fixtures/intake-management-data';

afterEach(() => { delete window.dashboardIntake; });
function upload(overrides: Partial<IntakeUploadView> = {}): IntakeUploadView {
  return { phase: 'confirming', busy: false, authorized: true, validUntil: '2099-01-01T00:00:00Z', draftRevision: 1,
    sources: [{ selection: 'source-handle', category: 'product', label: '合成店铺 FAQ' }], sourceSelection: 'source-handle', revisionOf: null,
    file: { name: 'synthetic-faq.xlsx', bytes: 2048 }, principals: [
      { selection: 'self-handle', displayLabel: '合成整理人', enabled: true },
      { selection: 'editor-handle', displayLabel: '合成历史编辑', enabled: false },
    ], preparerSelection: null, editorSelections: [], confirmed: false, pending: null, job: null,
    canChoose: true, canSubmit: true, canRetry: false, canRefresh: false, canStop: false,
    canSaveReport: false, canOpen: false, canReset: true, notice: null, ...overrides };
}
function management(state: IntakeUploadView): IntakeManagementView {
  return { rollback: { available: false, impact: null, review: null, pending: null, result: null, hasReview: false, canExecute: false }, signedIn: true, displayName: '合成上传人', authorized: true, validUntil: state.validUntil,
    accessStatus: 'confirmed', candidates: [], moreCandidates: false, selected: null, material: null, materialPage: 0, canReview: false, quality: null, hasDraft: false,
    canConfirmSource: false, canPublish: false, canRevise: false, canCancel: false, review: null, workflowResult: null, pending: null, receipt: null, upload: state };
}
async function declare(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('combobox', { name: '整理责任人' }));
  await user.click(await screen.findByRole('option', { name: '合成整理人' }));
  await user.click(screen.getByRole('checkbox', { name: '实际改稿人 合成历史编辑' }));
  await user.click(screen.getByRole('checkbox', { name: '我已核对整理责任人及全部实际改稿人' }));
}
it('requires explicit human declarations and sends opaque choices without file or actor input', async () => {
  const apply = vi.fn(), user = userEvent.setup();
  render(<IntakeUpload view={upload()} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  const submit = screen.getByRole('button', { name: '上传并校验' });
  expect(submit).toBeDisabled();
  await declare(user);
  expect(submit).toBeEnabled();
  await user.click(submit);
  expect(apply).toHaveBeenLastCalledWith({ action: 'upload-submit', preparerSelection: 'self-handle', editorSelections: ['editor-handle'], confirmed: true });
  await user.click(screen.getByRole('checkbox', { name: '实际改稿人 合成整理人' }));
  expect(screen.getByRole('checkbox', { name: '我已核对整理责任人及全部实际改稿人' })).not.toBeChecked();
  expect(submit).toBeDisabled();
});
it('preserves declarations on status reads but requires a fresh confirmation for same-name same-size replacement', async () => {
  const apply = vi.fn(), user = userEvent.setup(), view = upload();
  const { rerender } = render(<IntakeUpload view={view} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  await declare(user);
  rerender(<IntakeUpload view={structuredClone(view)} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByRole('button', { name: '上传并校验' })).toBeEnabled();
  rerender(<IntakeUpload view={{ ...view, draftRevision: 2 }} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByRole('combobox', { name: '整理责任人' }).closest('.ant-select')).not.toHaveTextContent('合成整理人');
  expect(screen.getByRole('checkbox', { name: '实际改稿人 合成历史编辑' })).not.toBeChecked();
  expect(screen.getByRole('button', { name: '上传并校验' })).toBeDisabled();
});
it('shows total issues separately from the bounded page and saves the complete report using a pathless intent', async () => {
  const apply = vi.fn(), user = userEvent.setup();
  const view = upload({ phase: 'failed', canSubmit: false, canSaveReport: true,
    job: { state: 'failed', totalIssues: 125, excludedSheetCount: 2, excludedMediaCount: 1,
      issues: [{ code: 'MISSING_HEADER', message: '请补齐标准话术列', location: { sheet: 'FAQ', row: 1, column: 3 } }] } });
  render(<IntakeUpload view={view} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByText(/共 125 个问题，当前显示 1 个/)).toBeInTheDocument();
  expect(screen.getByText(/最近读取的服务端状态：校验未通过/)).toBeInTheDocument();
  expect(screen.getByRole('cell', { name: '1 / 3' })).toBeInTheDocument();
  expect(screen.getByText(/本批尚未生成待审核资料/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '保存完整错误报告' }));
  expect(apply).toHaveBeenCalledWith({ action: 'upload-save-report' });
  await user.click(screen.getByRole('button', { name: '选择 CSV / Excel 文件' }));
  expect(apply).toHaveBeenLastCalledWith({ action: 'upload-choose' });
});
it.each([true, false])('gives the next step after validation when the uploaded batch canOpen=%s', async canOpen => {
  const apply = vi.fn(), user = userEvent.setup();
  const view = upload({ phase: 'validated', canSubmit: false, canOpen,
    job: { state: 'validated', totalIssues: 0, excludedSheetCount: 0, excludedMediaCount: 0, issues: [] } });
  render(<IntakeUpload view={view} busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  const openBatch = screen.queryByRole('button', { name: '审核本次资料' });
  if (canOpen) {
    expect(openBatch).toBeEnabled();
    if (openBatch) await user.click(openBatch);
    expect(apply).toHaveBeenCalledWith({ action: 'upload-open' });
  } else {
    expect(openBatch).not.toBeInTheDocument();
    expect(screen.getByText('请告知有该来源查看权限的同事，由对方在「资料批次」中继续处理。')).toBeVisible();
  }
});

it('shows CSV record coordinates and offers a pathless choice for either supported format', async () => {
  const apply = vi.fn(), user = userEvent.setup();
  render(<IntakeUpload view={upload({ file: { name: 'synthetic-faq.csv', bytes: 1024 }, phase: 'failed', canSubmit: false,
    job: { state: 'failed', totalIssues: 1, excludedSheetCount: 0, excludedMediaCount: 0,
      issues: [{ code: 'REQUIRED', message: '补齐必填内容后整批重新上传', location: { sheet: 'CSV', row: 3, column: 8 } }] } })}
    busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByRole('status')).toHaveTextContent('整批校验未通过');
  expect(screen.getByText(/CSV 行号按记录计算/)).toBeInTheDocument();
  expect(screen.getByRole('cell', { name: '3 / 8' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: '资料校验结果' })).toHaveTextContent('本批尚未生成待审核资料');
  await user.click(screen.getByRole('button', { name: '选择 CSV / Excel 文件' }));
  expect(apply).toHaveBeenCalledWith({ action: 'upload-choose' });
});
it('keeps stopping available during a busy request and never labels it server cancellation', async () => {
  const apply = vi.fn(), user = userEvent.setup();
  render(<IntakeUpload view={upload({ phase: 'parsing', busy: true, canSubmit: false, canStop: true, canRefresh: true })}
    busy blocked refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByRole('button', { name: '刷新解析进度' })).toBeDisabled();
  expect(screen.getByText(/停止本机等待不会撤销服务器已接收的任务/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '停止本机等待' }));
  expect(apply).toHaveBeenCalledWith({ action: 'upload-stop' });
});
it('stops a pending upload through the management controller and ignores its late response', async () => {
  const user = userEvent.setup(); let view = management(upload());
  let resolve!: (reply: Awaited<ReturnType<IntakeManagementApi['command']>>) => void;
  let finishRetry!: (reply: Awaited<ReturnType<IntakeManagementApi['command']>>) => void;
  const command = vi.fn<IntakeManagementApi['command']>(async c => {
    if (c.action === 'upload-submit') {
      view = management(upload({ phase: 'uploading', busy: true, canStop: true, canSubmit: false }));
      return new Promise(done => { resolve = done; });
    }
    if (c.action === 'upload-retry') {
      view = management(upload({ phase: 'uploading', busy: true, pending: 'upload', canSubmit: false, canStop: true }));
      return new Promise(done => { finishRetry = done; });
    }
    if (c.action === 'upload-stop') view = management(upload({ phase: 'unknown', pending: 'upload', canSubmit: false, canRetry: true }));
    return { ok: true, view: structuredClone(view) };
  });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view: structuredClone(view) }), onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await screen.findByRole('combobox', { name: '整理责任人' }); await declare(user);
  await user.click(screen.getByRole('button', { name: '上传并校验' }));
  await user.click(await screen.findByRole('button', { name: '停止本机等待' }));
  await screen.findByText(/提交结果待确认/);
  await waitFor(() => expect(screen.getByRole('button', { name: '按原请求重试上传' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: '按原请求重试上传' }));
  await screen.findByText(/正在上传文件/);
  await act(async () => resolve({ ok: true, view: management(upload({ phase: 'validated', canSubmit: false, canOpen: true })) }));
  expect(screen.queryByText(/校验通过，待审核资料已生成/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '刷新资料权限' })).toBeDisabled();
  await act(async () => finishRetry({ ok: true, view: management(upload({ phase: 'validated', canSubmit: false, canOpen: true })) }));
  expect(await screen.findByText(/校验通过，待审核资料已生成/)).toBeInTheDocument();
  expect(command.mock.calls.map(([c]) => c.action)).toEqual(['list', 'upload-submit', 'upload-stop', 'upload-retry']);
});
it('continues showing automatic parse updates after a manual refresh', async () => {
  const user = userEvent.setup();
  const job = { totalIssues: 0, excludedSheetCount: 0, excludedMediaCount: 0, issues: [] };
  const parsing = management(upload({ phase: 'parsing', canSubmit: false, canRefresh: true, job: { ...job, state: 'parsing' } }));
  const validated = management(upload({ phase: 'validated', canSubmit: false, canOpen: true, job: { ...job, state: 'validated' } }));
  let finishOldRead!: (reply: Awaited<ReturnType<IntakeManagementApi['current']>>) => void;
  let finishLatestRead!: typeof finishOldRead;
  const current = vi.fn<IntakeManagementApi['current']>()
    .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
    .mockImplementation(() => new Promise(resolve => { finishLatestRead = resolve; }));
  const command = vi.fn<IntakeManagementApi['command']>().mockResolvedValue({ ok: true, view: parsing });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command, current, onInvalidated: () => () => undefined };
  render(<IntakeManagement />);

  const refresh = await screen.findByRole('button', { name: '刷新解析进度' });
  await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
  await user.click(refresh);
  expect(command).toHaveBeenLastCalledWith({ action: 'upload-refresh' });
  await act(async () => finishOldRead({ ok: true, view: { ...parsing, upload: { ...parsing.upload, busy: true, canRefresh: false } } }));
  expect(screen.getByRole('button', { name: '刷新解析进度' })).toBeEnabled();
  await waitFor(() => expect(current).toHaveBeenCalledTimes(2));
  await act(async () => finishLatestRead({ ok: true, view: validated }));

  expect(await screen.findByRole('button', { name: '审核本次资料' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '刷新解析进度' })).not.toBeInTheDocument();
});
it('can stop a manual refresh while the automatic read is still waiting', async () => {
  const user = userEvent.setup();
  const parsing = management(upload({ phase: 'parsing', canSubmit: false, canRefresh: true,
    job: { state: 'parsing', totalIssues: 0, excludedSheetCount: 0, excludedMediaCount: 0, issues: [] } }));
  const stopped = { ...parsing, upload: { ...parsing.upload, phase: 'stopped' as const } };
  let finishRead!: (reply: Awaited<ReturnType<IntakeManagementApi['current']>>) => void;
  let finishRefresh!: (reply: Awaited<ReturnType<IntakeManagementApi['command']>>) => void;
  const current = vi.fn<IntakeManagementApi['current']>()
    .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
    .mockResolvedValue({ ok: true, view: stopped });
  const command = vi.fn<IntakeManagementApi['command']>(async ({ action }) => {
    if (action === 'upload-refresh') return new Promise(resolve => { finishRefresh = resolve; });
    return { ok: true, view: action === 'upload-stop' ? stopped : parsing };
  });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command, current, onInvalidated: () => () => undefined };
  render(<IntakeManagement />);

  await user.click(await screen.findByRole('button', { name: '刷新解析进度' }));
  const stop = await screen.findByRole('button', { name: '停止本机等待' });
  expect(current).toHaveBeenCalledTimes(1);
  await user.click(stop);
  expect(command).toHaveBeenLastCalledWith({ action: 'upload-stop' });
  await act(async () => { finishRefresh({ ok: true, view: parsing }); finishRead({ ok: true, view: parsing }); });
  expect(screen.getByText(/已停止本机等待：/)).toBeVisible();
});
it('protects an already opened candidate from a new native file selection while allowing report reads', async () => {
  const user = userEvent.setup();
  const view = { ...management(upload({ phase: 'validated', canSubmit: false, canSaveReport: true })), selected: intakeManagementData(1).candidate };
  const command = vi.fn(async () => ({ ok: true as const, view }));
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view }), onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await user.click(await screen.findByRole('button', { name: '上传资料' }));
  expect(await screen.findByRole('button', { name: '选择 CSV / Excel 文件' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '保存完整错误报告' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '查看材料' })).toBeEnabled();
});
it.each([
  { name: 'source input', field: '来源版本', hasDraft: false },
  { name: 'publication input', field: '发布标题', hasDraft: false },
  { name: 'saved quality draft', field: null, hasDraft: true },
])('blocks history refresh for $name while keeping report download available', async ({ field, hasDraft }) => {
  const user = userEvent.setup(), data = intakeManagementData(1); data.candidate.state = 'ready';
  if (field === '发布标题') data.candidate.sourceEvidenceVersion = 1;
  const view: IntakeManagementView = { ...management(upload({ phase: 'validated', canSubmit: false, canRefresh: true, canSaveReport: true })),
    selected: data.candidate, material: data.material, canConfirmSource: true, canPublish: true, hasDraft };
  const command = vi.fn<IntakeManagementApi['command']>(async () => ({ ok: true, view: structuredClone(view) }));
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view: structuredClone(view) }), onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await user.click(await screen.findByRole('button', { name: '上传资料' }));
  const refresh = await screen.findByRole('button', { name: '刷新解析进度' });
  if (field) {
    expect(refresh).toBeEnabled();
    await user.type(screen.getByRole('textbox', { name: field }), '尚未提交的合成输入');
  }
  expect(refresh).toBeDisabled();
  command.mockClear();
  await user.click(refresh);
  expect(command).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '保存完整错误报告' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '保存完整错误报告' }));
  expect(command).toHaveBeenCalledWith({ action: 'upload-save-report' });
  if (field) expect(screen.getByRole('textbox', { name: field })).toHaveValue('尚未提交的合成输入');
});
it('re-reads Main after an upload IPC failure and preserves declarations only in the still-current draft', async () => {
  const user = userEvent.setup(), view = management(upload());
  let fail!: () => void;
  const current = vi.fn(async () => ({ ok: true as const, view: structuredClone(view) }));
  const command = vi.fn<IntakeManagementApi['command']>(async c => {
    if (c.action === 'upload-choose') return new Promise((_resolve, reject) => { fail = () => reject(new Error('synthetic IPC reply lost')); });
    return { ok: true, view: structuredClone(view) };
  });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command, current, onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await screen.findByRole('combobox', { name: '整理责任人' }); await declare(user);
  await user.click(screen.getByRole('button', { name: '选择 CSV / Excel 文件' }));
  await waitFor(() => expect(current).toHaveBeenCalled());
  await act(async () => fail());
  await screen.findByRole('alert');
  expect(current).toHaveBeenCalled();
  expect(screen.getByRole('combobox', { name: '整理责任人' }).closest('.ant-select')).toHaveTextContent('合成整理人');
  expect(screen.getByRole('checkbox', { name: '我已核对整理责任人及全部实际改稿人' })).toBeChecked();
});
it('can refresh permissions without discarding an uncertain upload or requiring a new login', async () => {
  const user = userEvent.setup(), view = management(upload({ phase: 'unknown', authorized: false, file: null,
    principals: [], pending: 'upload', canSubmit: false, canChoose: false, canRetry: true }));
  const command = vi.fn<IntakeManagementApi['command']>(async () => ({ ok: true, view: structuredClone(view) }));
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view: structuredClone(view) }), onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  expect(await screen.findByRole('button', { name: '按原请求重试上传' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '刷新资料权限' }));
  expect(command).toHaveBeenLastCalledWith({ action: 'list', next: false });
});
it('keeps the batch read error after recovering a previously uncertain upload', async () => {
  const user = userEvent.setup();
  const pending = management(upload({ phase: 'unknown', pending: 'upload', canSubmit: false, canRetry: true }));
  const batchListFailure = { stage: 'batches' as const, retryFirstBatchPage: true };
  const failed = { ...pending, batchListFailure, authorized: false, accessStatus: 'unknown' as const, validUntil: null,
    upload: upload({ phase: 'unknown', authorized: false, file: null, principals: [], pending: 'upload', canSubmit: false, canRetry: true }) };
  const recovered = { ...management(upload({ phase: 'validated', canSubmit: false, canOpen: true,
    job: { state: 'validated', totalIssues: 0, excludedMediaCount: 0, excludedSheetCount: 0, issues: [] } })), batchListFailure };
  let current = pending;
  let lists = 0;
  const command = vi.fn<IntakeManagementApi['command']>(async c => {
    if (c.action === 'list') {
      lists++;
      if (lists === 2) {
        current = failed;
        return { ok: false, code: 'UNAVAILABLE', message: '资料批次暂时无法读取。', view: failed };
      }
    }
    if (c.action === 'upload-retry') current = recovered;
    if (lists === 3) current = { ...recovered, batchListFailure: undefined };
    return { ok: true, view: current };
  });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view: current }), onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await user.click(await screen.findByRole('button', { name: '刷新资料权限' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('资料批次暂时无法读取。');
  await user.click(screen.getByRole('button', { name: '按原请求重试上传' }));
  expect(await screen.findByRole('button', { name: '审核本次资料' })).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent('资料批次暂时无法读取。');
  await user.click(screen.getByRole('button', { name: '重新读取第一页批次' }));
  expect(await screen.findByRole('region', { name: '资料批次列表' })).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(command).toHaveBeenLastCalledWith({ action: 'list', next: false });
});

it.each(['revoked', 'unavailable'] as const)('does not retain personal material when IPC recovery is %s', async outcome => {
  const user = userEvent.setup(), view = management(upload()); let recovering = false;
  const current = vi.fn<IntakeManagementApi['current']>(async () => {
    if (!recovering) return { ok: true, view: structuredClone(view) };
    if (outcome === 'unavailable') throw new Error('synthetic IPC unavailable');
    return { ok: true, view: management(upload({ authorized: false, file: null, principals: [], canSubmit: false })) };
  });
  const command = vi.fn<IntakeManagementApi['command']>(async c => {
    if (c.action === 'upload-choose') { recovering = true; throw new Error('synthetic IPC reply lost'); }
    return { ok: true, view: structuredClone(view) };
  });
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command, current, onInvalidated: () => () => undefined };
  render(<IntakeManagement />);
  await screen.findByRole('combobox', { name: '整理责任人' }); await declare(user);
  await user.click(screen.getByRole('button', { name: '选择 CSV / Excel 文件' }));
  await screen.findByRole('alert');
  expect(screen.queryByRole('combobox', { name: '整理责任人' })).not.toBeInTheDocument();
  expect(screen.queryByText('synthetic-faq.xlsx')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重新读取当前状态' })).toBeEnabled();
});

it('offers only local discard when revision details are hidden after import revocation', async () => {
  const apply = vi.fn(), user = userEvent.setup();
  render(<IntakeUpload view={upload({ authorized: false, sources: [], sourceSelection: null, file: null,
    revisionOf: null, principals: [], canChoose: false, canSubmit: false, canReset: true })}
    busy={false} blocked={false} refreshBlocked={false} stopping={false} apply={apply} />);
  expect(screen.getByRole('button', { name: '选择 CSV / Excel 文件' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '清除本地上传准备' }));
  expect(apply).toHaveBeenCalledWith({ action: 'upload-reset' });
});

it('retains upload declarations across collapse and overview, and dismisses the upload reset dialog', async () => {
  const user = userEvent.setup(), view = management(upload());
  const command = vi.fn<IntakeManagementApi['command']>(async () => ({ ok: true, view: structuredClone(view) }));
  window.dashboardIntake = { mode: async () => ({ ok: true, enabled: true }), command,
    current: async () => ({ ok: true, view: structuredClone(view) }), onInvalidated: () => () => undefined };
  const page = render(<IntakeManagement />);
  await screen.findByRole('combobox', { name: '整理责任人' }); await declare(user);
  await user.click(screen.getByRole('button', { name: '收起上传区' }));
  expect(screen.queryByRole('combobox', { name: '整理责任人' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '上传资料' }));
  expect(screen.getByRole('button', { name: '上传并校验' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '重新选择来源' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  page.rerender(<IntakeManagement presentation="overview" onOpenReview={() => undefined} />);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: '上传并校验' })).not.toBeInTheDocument();
  page.rerender(<IntakeManagement />);
  expect(screen.getByRole('checkbox', { name: '我已核对整理责任人及全部实际改稿人' })).toBeChecked();
  expect(screen.getByRole('combobox', { name: '整理责任人' }).closest('.ant-select')).toHaveTextContent('合成整理人');
  expect(screen.getByRole('checkbox', { name: '实际改稿人 合成历史编辑' })).toBeChecked();
  expect(screen.getByRole('button', { name: '上传并校验' })).toBeEnabled();
  expect(command.mock.calls.map(([c]) => c.action)).toEqual(['list']);
});
