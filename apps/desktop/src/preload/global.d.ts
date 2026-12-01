import type { IntakeCatalogApi } from '../shared/content-intake-catalog';
import type { IntakePermissionApi } from '../shared/content-intake-permissions';
import type { PageUseApi } from '../shared/page-use';
import type { SeatSelfPasswordApi } from '../shared/seat-self-password';
import type { SeatAccountApi } from '../shared/seat-account-intent';
import type { IntakeManagementApi } from '../shared/content-intake-management';
import type { CustomerAgentApi } from '../shared/contracts';
import type { DashboardContentApi } from '../shared/dashboard-content';
import type { DashboardIterationApi } from '../shared/dashboard-iteration';
import type { DashboardOpsApi } from '../shared/dashboard-ops-loop';
import type { DashboardUsageLogApi } from '../shared/dashboard-usage-log';
import type { WorkbenchModeReply } from '../shared/workbench-mode';
import type { SopWorkbookOpenReply } from '../shared/sop-workbook-preview';
import type { DashboardWordingApi } from '../shared/dashboard-wording';
import type { DashboardOperationsApi } from './dashboard';
import type { LoginWindowApi } from '../shared/login-window';
import type { SopWindowApi } from '../shared/sop-window';

declare global {
  interface Window {
    dashboardIntakeCatalog?: IntakeCatalogApi;
    dashboardPageUse?: PageUseApi;
    dashboardPermissions?: IntakePermissionApi;
    dashboardSeatSelfPassword?: SeatSelfPasswordApi;
    dashboardSeats?: SeatAccountApi;
    dashboardIntake?: IntakeManagementApi;
    customerAgent?: CustomerAgentApi;
    dashboardWording?: DashboardWordingApi;
    dashboardOperations?: DashboardOperationsApi;
    dashboardContent?: DashboardContentApi;
    dashboardIteration?: DashboardIterationApi;
    dashboardOps?: DashboardOpsApi;
    dashboardUsageLog?: DashboardUsageLogApi;
    dashboardWorkbench?: { mode(): Promise<WorkbenchModeReply> };
    dashboardSopWorkbook?: { open(): Promise<SopWorkbookOpenReply> };
    loginWindow?: LoginWindowApi;
    sopWindow?: SopWindowApi;
  }
}

export {};
