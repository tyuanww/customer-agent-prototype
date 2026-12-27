import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { PageUseSnapshot, PermissionsUse } from '@shared/page-use';
import type { WorkbenchKind } from '@shared/workbench-mode';
import { IntakeLibrary } from './IntakeLibrary';
import { IntakeManagement } from './IntakeManagement';
import { IntakeOverview } from './IntakeOverview';
import { IntakePermissions } from './IntakePermissions';
import { SopLibraryModule } from './SopLibraryModule';
import { WorkbenchFailed, WorkbenchLoading } from './WorkbenchState';
import { isIntakePreview } from '../../lib/window-role';
import { INTAKE_DESTINATION_ROWS, type IntakeDestination, type IntakeDestinationRow } from './intake-destination-rows';

export function readIntakePreviewPage(
  location: Pick<Location, 'hostname' | 'search'>,
  canOpenSettings: boolean,
): IntakeDestination {
  if (!isIntakePreview(location)) return 'overview';
  const page = new URLSearchParams(location.search).get('page');
  if ((page === 'settings' || page === 'permissions') && !canOpenSettings) return 'overview';
  if (page === 'announce') return 'wording';
  if (page === 'permissions') return 'settings';
  return INTAKE_DESTINATION_ROWS.find((row) => row.id === page)?.id ?? 'overview';
}

export function rememberPreviewPage(id: IntakeDestination) {
  const location = window.location;
  if (!isIntakePreview(location)) return;
  const url = new URL(location.href);
  url.searchParams.set('page', id);
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

export type IntakeDestinationContext = {
  active: IntakeDestination;
  visibleRows: readonly IntakeDestinationRow[];
  grantGate: Extract<PermissionsUse, { state: 'open' }> | null;
  canManageAccounts: boolean;
  sopPage: Pick<Extract<PageUseSnapshot, { phase: 'ready' }>, 'epoch' | 'sop'> | undefined;
  seatLibraryOnly: boolean;
  sessionPhase: 'pending' | 'signed-out' | 'ready';
  sessionKey: string;
  workbenchMode: WorkbenchKind | null;
  showManualSopHint: boolean;
  workbenchStatus: 'pending' | 'ready' | 'error';
  onRetryWorkbench: () => void;
  onOpen: (target: 'wording' | 'materials' | 'settings') => void;
  onTodoCount: (count: number) => void;
};

const INTAKE_DESTINATION_MOUNTS: {
  [Id in IntakeDestination]: (ctx: IntakeDestinationContext) => ReactNode;
} = {
  overview: (ctx) => ctx.workbenchMode === 'legacy' ? <IntakeOverview key={ctx.sessionKey} mode={ctx.workbenchMode} onOpen={ctx.onOpen} onTodoCount={ctx.onTodoCount} /> : null,
  wording: (ctx) => {
    const active = ctx.active === 'wording';
    return <section hidden={!active} aria-label="内容库">
      <IntakeLibrary active={active} includeSop={ctx.workbenchMode === 'legacy'} seatNotice={ctx.seatLibraryOnly} />
    </section>;
  },
  sop: (ctx) => ctx.workbenchMode === 'legacy'
    ? <SopLibraryModule key={ctx.sopPage?.epoch} sop={ctx.sopPage?.sop} />
    : <section className="dash-module" data-testid="module-sop">
        <h1 className="desk-sr">SOP</h1>
        <p className="content-empty">
          {ctx.workbenchMode !== 'product-remote' || !ctx.showManualSopHint ? '工作台尚未开放 SOP 学习与执行。' : null}
          {ctx.showManualSopHint ? '点狐狸头打开查询窗，再选择「手动找流程」。' : null}
        </p>
      </section>,
  materials: (ctx) => {
    const overview = ctx.active === 'overview' && ctx.workbenchMode !== 'legacy';
    return <MaterialsDestination key={ctx.sessionKey} active={ctx.active === 'materials' || overview}
      presentation={overview ? 'overview' : 'review'} onOpenReview={() => ctx.onOpen('materials')} />;
  },
  settings: (ctx) => (
    <div hidden={ctx.active !== 'settings'}>
      <IntakePermissions
        active={ctx.active === 'settings'}
        canViewGrantSettings={ctx.grantGate !== null}
        canManageAccounts={ctx.canManageAccounts}
        gate={ctx.grantGate}
      />
    </div>
  ),
};

function MaterialsDestination({ active, presentation, onOpenReview }: { active: boolean; presentation: 'overview' | 'review'; onOpenReview: () => void }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return <div hidden={!active}>{(visited || active) &&
    <IntakeManagement active={active} presentation={presentation} onOpenReview={onOpenReview} />}</div>;
}

export function renderIntakeDestinations(ctx: IntakeDestinationContext): ReactNode {
  if (ctx.sessionPhase !== 'ready') {
    const pending = ctx.sessionPhase === 'pending';
    return <section className="dash-module" data-testid={pending ? 'module-job-pending' : 'module-signed-out'}>
      <p>{pending ? '正在确认你的职务……' : '请先登录。'}</p>
    </section>;
  }
  if (ctx.workbenchStatus === 'pending') {
    return <section className="dash-module" aria-label="工作台"><WorkbenchLoading label="正在确认工作台" /></section>;
  }
  if (ctx.workbenchStatus === 'error') {
    return <section className="dash-module" aria-label="工作台"><WorkbenchFailed message="工作台暂不可用，请重试。" onRetry={ctx.onRetryWorkbench} /></section>;
  }
  return ctx.visibleRows.filter((row) => row.keepAlive || row.id === ctx.active).map((row) => (
    <Fragment key={row.id}>{INTAKE_DESTINATION_MOUNTS[row.id](ctx)}</Fragment>
  ));
}
