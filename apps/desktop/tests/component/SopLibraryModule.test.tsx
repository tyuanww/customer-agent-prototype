import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SopLibraryModule } from '../../src/renderer/features/dashboard/SopLibraryModule';
import { OPS_LOOP_COPY, type DashboardSopNode } from '../../src/shared/dashboard-ops-loop';
import type { SopUse } from '../../src/shared/page-use';

const openSop = (nodes: readonly DashboardSopNode[]): SopUse => ({
  state: 'open',
  nodes,
});

const RAW_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function expectSeatStatus(text: string) {
  const status = screen.getByTestId('sop-write-status');
  expect(status).toHaveTextContent(text);
  const raw = status.textContent ?? '';
  expect(raw).not.toContain('sop_');
  expect(raw).not.toMatch(RAW_UUID);
}

describe('SopLibraryModule', () => {
  beforeEach(() => {
    delete window.dashboardContent;
    delete window.dashboardOps;
  });

  afterEach(() => {
    delete window.dashboardContent;
    delete window.dashboardOps;
  });

  it('renders fail-closed SOP writes without a synthetic catalog', () => {
    render(<SopLibraryModule />);
    const module = screen.getByTestId('module-sop');
    expect(screen.getByRole('heading', { level: 1, name: 'SOP' })).toBeInTheDocument();
    expect(module).toHaveTextContent('请先登录后再管理 SOP。');
    expect(module).not.toHaveTextContent('未接入');
    expect(screen.getByTestId('sop-library-empty')).toHaveTextContent('请先登录后再管理 SOP。');
    expect(screen.getByTestId('sop-library-empty')).not.toHaveTextContent('未接入');
    expect(screen.getByTestId('sop-update')).not.toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-delete')).toHaveClass('ant-btn-dangerous');
    expect(screen.getByTestId('sop-upload')).toBeDisabled();
    expect(screen.getByTestId('sop-delete')).toBeDisabled();
    expect(screen.getByTestId('sop-upload')).not.toHaveClass('ant-btn-primary');
    expect(screen.queryByTestId('sop-library-list')).not.toBeInTheDocument();
    expect(screen.queryByText('过敏凭证')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '发布' })).not.toBeInTheDocument();
  });

  it('keeps upload, update, delete, and custom steps off before a catalog is open', async () => {
    const user = userEvent.setup();
    render(<SopLibraryModule />);
    expect(screen.getByTestId('sop-library-empty')).toHaveTextContent('请先登录后再管理 SOP。');
    expect(screen.getByTestId('sop-upload')).toBeDisabled();
    expect(screen.getByTestId('sop-upload-input')).toBeDisabled();
    expect(screen.getByTestId('sop-update')).toBeDisabled();
    expect(screen.getByTestId('sop-delete')).toBeDisabled();
    expect(screen.getByTestId('sop-custom-step')).toBeDisabled();
    await user.click(screen.getByTestId('sop-export'));
    expect(screen.getByTestId('sop-export')).toBeDisabled();
    expect(screen.getByText('请先登录后再管理 SOP。')).toBeVisible();
    expect(screen.queryByTestId('sop-write-status')).toBeNull();
  });

  it('updates the selected live SOP node without enabling deletion', async () => {
    const sopPatch = vi.fn(async () => ({
      nodeId: 'n2',
      parentNodeId: 'n1',
      title: '核对',
      body: '再核对',
      sortKey: 1,
      version: 5,
      lifecycle: 'active' as const,
    }));
    const sopDelete = vi.fn(async () => ({
      nodeId: 'n2',
      parentNodeId: 'n1',
      title: '核对',
      body: '再核对',
      sortKey: 1,
      version: 6,
      lifecycle: 'deleted' as const,
    }));
    const sopCatalog = vi.fn(async () => ({
      ok: true as const,
      productSessionId: 'default',
      items: [
        {
          nodeId: 'n1', parentNodeId: null, title: '停手', body: '先停手',
          sortKey: 0, version: 1, lifecycle: 'active' as const,
        },
        {
          nodeId: 'n2', parentNodeId: 'n1', title: '核对', body: '再核对',
          sortKey: 1, version: 4, lifecycle: 'active' as const,
        },
      ],
    }));
    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog,
      sopImport: vi.fn(),
      sopPatch,
      sopDelete,
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    const user = userEvent.setup();
    render(<SopLibraryModule sop={openSop([
      { nodeId: 'n1', parentNodeId: null, title: '停手', body: '先停手', sortKey: 0, version: 1, lifecycle: 'active' },
      { nodeId: 'n2', parentNodeId: 'n1', title: '核对', body: '再核对', sortKey: 1, version: 4, lifecycle: 'active' },
    ])} />);
    expect(screen.getByTestId('sop-library-list')).toHaveTextContent('核对');
    expect(sopCatalog).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('sop-node-n2'));
    await user.click(screen.getByTestId('sop-update'));
    await waitFor(() => expect(sopPatch).toHaveBeenCalledWith({
      nodeId: 'n2', expectedVersion: 4, title: '核对', body: '再核对', sortKey: 1,
    }));
    expect(sopCatalog).not.toHaveBeenCalled();
    expectSeatStatus('已更新「核对」。');
    expect(screen.getByTestId('sop-update')).toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-delete')).toHaveClass('ant-btn-dangerous');
    expect(screen.getByTestId('sop-delete')).not.toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-upload')).not.toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-export')).not.toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-custom-step')).not.toHaveClass('ant-btn-primary');
    expect(screen.getByTestId('sop-node-n2')).not.toHaveClass('ant-btn-primary');

    expect(screen.getByTestId('sop-delete')).toBeDisabled();
    expect(sopDelete).not.toHaveBeenCalled();
  });

  it('blocks updating an allergy step that lacks 停手确认 copy', async () => {
    const sopPatch = vi.fn();
    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog: vi.fn(async () => ({
        ok: true as const,
        productSessionId: 'default',
        items: [{
          nodeId: 'n1', parentNodeId: null, title: '过敏处理', body: '继续使用即可',
          sortKey: 0, version: 1, lifecycle: 'active' as const,
        }],
      })),
      sopImport: vi.fn(),
      sopPatch,
      sopDelete: vi.fn(),
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    const user = userEvent.setup();
    render(<SopLibraryModule sop={openSop([{
      nodeId: 'n1', parentNodeId: null, title: '过敏处理', body: '继续使用即可',
      sortKey: 0, version: 1, lifecycle: 'active',
    }])} />);
    expect(screen.getByTestId('sop-library-list')).toHaveTextContent('过敏处理');
    await user.click(screen.getByTestId('sop-update'));
    expect(screen.getByTestId('sop-write-status')).toHaveTextContent(OPS_LOOP_COPY.allergyStop);
    expect(sopPatch).not.toHaveBeenCalled();
  });

  it('does not upload when the signed-in job cannot upload SOP', async () => {
    const sopImport = vi.fn();
    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog: vi.fn(async () => ({
        ok: true as const,
        productSessionId: 'default',
        items: [{
          nodeId: 'n1', parentNodeId: null, title: '停手', body: '先停手',
          sortKey: 0, version: 1, lifecycle: 'active' as const,
        }],
      })),
      sopImport,
      sopPatch: vi.fn(),
      sopDelete: vi.fn(),
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    render(<SopLibraryModule sop={{ state: 'closed' }} />);
    expect(screen.queryByTestId('sop-library-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('sop-library-empty')).toHaveTextContent('没有权限，请找人开通。');
    expect(screen.getByTestId('sop-upload')).toBeDisabled();
    expect(screen.getByTestId('sop-upload-input')).toBeDisabled();
    expect(screen.getByTestId('sop-custom-step')).toBeDisabled();
    expect(sopImport).not.toHaveBeenCalled();
  });

  it('blocks oversized SOP files and imports a custom step as replace-all', async () => {
    const sopImport = vi.fn(async (_csvText: string) => ({
      ok: true as const, productSessionId: 'default', nodeCount: 2,
    }));
    const sopCatalog = vi.fn(async () => ({
      ok: true as const,
      productSessionId: 'default',
      items: [
        {
          nodeId: 'n1', parentNodeId: null, title: '停手', body: '先停手',
          sortKey: 0, version: 1, lifecycle: 'active' as const,
        },
        {
          nodeId: 'gone', parentNodeId: null, title: '已删', body: '不展示',
          sortKey: 9, version: 1, lifecycle: 'deleted' as const,
        },
      ],
    }));
    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog,
      sopImport,
      sopPatch: vi.fn(),
      sopDelete: vi.fn(),
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    const user = userEvent.setup();
    render(<SopLibraryModule sop={openSop([
      { nodeId: 'n1', parentNodeId: null, title: '停手', body: '先停手', sortKey: 0, version: 1, lifecycle: 'active' },
      { nodeId: 'gone', parentNodeId: null, title: '已删', body: '不展示', sortKey: 9, version: 1, lifecycle: 'deleted' },
    ])} />);
    expect(screen.getByTestId('sop-library-list')).toHaveTextContent('停手');
    expect(screen.queryByText('已删')).not.toBeInTheDocument();

    const oversized = new File([new Uint8Array(256 * 1024 + 1)], 'sop.csv', { type: 'text/csv' });
    await user.upload(screen.getByTestId('sop-upload-input'), oversized);
    expect(screen.getByTestId('sop-write-status')).toHaveTextContent('SOP 文件超过 256KB');
    expect(sopImport).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('sop-custom-step'));
    expect(screen.getByTestId('sop-write-status')).toHaveTextContent('请先填写新步骤的名称。');
    expect(sopImport).not.toHaveBeenCalled();
    await user.type(screen.getByRole('textbox', { name: '新步骤名称' }), '自定义步骤');
    await user.click(screen.getByTestId('sop-custom-step'));
    await waitFor(() => expect(sopImport).toHaveBeenCalled());
    expect(sopImport.mock.calls[0]?.[0]).toContain('自定义步骤');
    expect(sopImport.mock.calls[0]?.[0]).toContain('sop_');
    expect(sopImport.mock.calls[0]?.[0]).toContain('node_id,parent_node_id,title,body,sort_key');
    expect(sopCatalog).not.toHaveBeenCalled();
    expectSeatStatus('已整树导入「自定义步骤」。');
  });

  it('surfaces catalog failures and an empty product session without a synthetic tree', async () => {
    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog: vi.fn(async () => ({
        ok: false as const, code: 'FORBIDDEN' as const, message: '当前角色不能执行这个操作。',
      })),
      sopImport: vi.fn(),
      sopPatch: vi.fn(),
      sopDelete: vi.fn(),
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    const { unmount } = render(<SopLibraryModule sop={{ state: 'closed' }} />);
    expect(screen.getByTestId('sop-library-empty')).toHaveTextContent('没有权限，请找人开通。');
    expect(screen.queryByTestId('sop-write-status')).toBeNull();
    expect(screen.getByTestId('sop-library-empty')).not.toHaveTextContent('未接入');
    expect(screen.getByTestId('sop-library-empty')).not.toHaveTextContent('请先登录后再管理 SOP。');
    unmount();

    window.dashboardOps = {
      retrieval: vi.fn(),
      sopCatalog: vi.fn(async () => ({
        ok: true as const, productSessionId: 'default', items: [],
      })),
      sopImport: vi.fn(),
      sopPatch: vi.fn(),
      sopDelete: vi.fn(),
      scriptDelete: vi.fn(),
      softwareCatalog: vi.fn(),
      softwareOpenDownload: vi.fn(),
    };
    render(<SopLibraryModule sop={{ state: 'open', nodes: [] }} />);
    expect(screen.getByTestId('sop-library-empty')).toHaveTextContent('还没有 SOP 步骤。');
    expect(screen.getByText('还没有 SOP 步骤。上传 CSV 后会出现在这里。')).toBeVisible();
    expect(screen.queryByTestId('sop-write-status')).toBeNull();
    expect(screen.getByTestId('sop-export')).toBeDisabled();
    expect(screen.getByTestId('sop-upload')).toBeEnabled();
    expect(screen.getByTestId('sop-library-empty')).not.toHaveTextContent('未接入');
  });
});
