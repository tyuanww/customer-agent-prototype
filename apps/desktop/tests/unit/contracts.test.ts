import { transpileModule, ModuleKind } from 'typescript';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COPY_SUCCESS_MESSAGE, IPC_CHANNEL_WHITELIST, IPC_CHANNELS } from '../../src/shared/contracts';

const loginPreload = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/preload/login.ts'),
  'utf8',
);
const sopPreload = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/preload/sop.ts'),
  'utf8',
);
const dashboardPreload = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/preload/dashboard.ts'),
  'utf8',
);
const overlayPreload = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/preload/index.ts'),
  'utf8',
);
import { ALLOWED_HELP_STATUS, FORBIDDEN_HELP_PHRASES } from '../../src/shared/product-help';
import { ACTOR_IN_FLIGHT_IMPORT_ID } from '../../src/shared/dashboard-content';

function readApiSource(relative: string): string {
  return readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), relative),
    'utf8',
  );
}

describe('IPC whitelist', () => {
  it('only allows the typed overlay and clipboard channels', () => {
    expect(IPC_CHANNEL_WHITELIST).toEqual([
      IPC_CHANNELS.INTAKE_QUERY_MODE, IPC_CHANNELS.INTAKE_QUERY_ACCESS, IPC_CHANNELS.INTAKE_QUERY_CONDITIONS, IPC_CHANNELS.INTAKE_QUERY_SELECT,
      IPC_CHANNELS.INTAKE_QUERY_SEARCH, IPC_CHANNELS.INTAKE_QUERY_COPY, IPC_CHANNELS.INTAKE_QUERY_CANCEL,
      IPC_CHANNELS.INTAKE_QUERY_SOP_CANDIDATES, IPC_CHANNELS.INTAKE_QUERY_OPEN_SOP_CANDIDATE,
      IPC_CHANNELS.INTAKE_QUERY_INVALIDATED,
      IPC_CHANNELS.PRODUCT_SEARCH,
      IPC_CHANNELS.PRODUCT_CANCEL_SEARCH,
      IPC_CHANNELS.PRODUCT_COPY_ADOPT,
      IPC_CHANNELS.PRODUCT_SESSION_STATUS,
      IPC_CHANNELS.PRODUCT_LOGIN,
      IPC_CHANNELS.PRODUCT_LOGOUT,
      IPC_CHANNELS.PRODUCT_NOTICE_CURRENT,
      IPC_CHANNELS.PRODUCT_NOTICE_DECISION,
      IPC_CHANNELS.PRODUCT_SESSION_CHANGED,
      IPC_CHANNELS.PRODUCT_ANNOUNCE_REFRESH,
      IPC_CHANNELS.PRODUCT_ANNOUNCE_INVALIDATED,
      IPC_CHANNELS.PRODUCT_ANNOUNCE_UNREAD,
      IPC_CHANNELS.PRODUCT_ANNOUNCE_MARK_READ,
      IPC_CHANNELS.PRODUCT_ANNOUNCE_CONTENT_UPDATED,
      IPC_CHANNELS.PRODUCT_ESCALATE,
      IPC_CHANNELS.PRODUCT_RECORD_TERMINAL,
      IPC_CHANNELS.PRODUCT_INACCURACY_REPORT,
      IPC_CHANNELS.PRODUCT_CATALOG,
      IPC_CHANNELS.PRODUCT_RETRIEVAL_PREFERENCE_GET,
      IPC_CHANNELS.PRODUCT_RETRIEVAL_PREFERENCE_SET,
      IPC_CHANNELS.COPY_TEXT,
      IPC_CHANNELS.GET_WINDOW_CONTEXT,
      IPC_CHANNELS.QUERY_SUBSCRIBED,
      IPC_CHANNELS.OPEN_SEARCH,
      IPC_CHANNELS.OPEN_DASHBOARD,
      IPC_CHANNELS.DASHBOARD_WORDING_LIST,
      IPC_CHANNELS.DASHBOARD_CONTENT_SESSION,
      IPC_CHANNELS.DASHBOARD_LOGOUT,
      IPC_CHANNELS.DASHBOARD_CONTENT_PARSE,
      IPC_CHANNELS.DASHBOARD_CONTENT_PUBLISH,
      IPC_CHANNELS.DASHBOARD_CONTENT_ROLLBACK_PREVIOUS,
      IPC_CHANNELS.DASHBOARD_CONTENT_CANCEL_IN_FLIGHT,
      IPC_CHANNELS.DASHBOARD_ITERATION_LIST,
      IPC_CHANNELS.DASHBOARD_ITERATION_START,
      IPC_CHANNELS.DASHBOARD_ITERATION_CLOSE,
      IPC_CHANNELS.DASHBOARD_INACCURACY_OUTCOMES,
      IPC_CHANNELS.DASHBOARD_OPS_RETRIEVAL,
      IPC_CHANNELS.DASHBOARD_OPS_QUESTION_RATES,
      IPC_CHANNELS.DASHBOARD_OPS_SOP_CATALOG,
      IPC_CHANNELS.DASHBOARD_OPS_SOP_IMPORT,
      IPC_CHANNELS.DASHBOARD_OPS_SOP_PATCH,
      IPC_CHANNELS.DASHBOARD_OPS_SOP_DELETE,
      IPC_CHANNELS.DASHBOARD_OPS_SCRIPT_DELETE,
      IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE,
      IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE_OPEN,
      IPC_CHANNELS.DISMISS,
      IPC_CHANNELS.REPORT_UI_PHASE,
      IPC_CHANNELS.REPORT_HANDOFF_MILESTONE,
      IPC_CHANNELS.REPORT_QUERY_LAYOUT,
      IPC_CHANNELS.RESIZE_QUERY,
      IPC_CHANNELS.MOVE_FOX_BY,
      IPC_CHANNELS.COMMIT_FOX_DRAG_SETTLE,
      IPC_CHANNELS.SET_FOX_PEEK,
      IPC_CHANNELS.OVERLAY_COMMAND,
      IPC_CHANNELS.LOGIN_WINDOW_CHOOSE_FEISHU,
      IPC_CHANNELS.LOGIN_WINDOW_SUBMIT_ACCOUNT,
      IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD,
      IPC_CHANNELS.LOGIN_WINDOW_CANCEL,
      IPC_CHANNELS.SOP_WINDOW_UNIFIED_COMMAND,
      IPC_CHANNELS.SOP_WINDOW_QUERY_COMMAND,
      IPC_CHANNELS.SOP_WINDOW_OPEN,
      IPC_CHANNELS.SOP_WINDOW_ENTRY_AVAILABLE,
      IPC_CHANNELS.SOP_WINDOW_RESUME_AVAILABLE,
      IPC_CHANNELS.SOP_WINDOW_CLOSE,
      IPC_CHANNELS.SOP_WINDOW_END_FLOW,
      IPC_CHANNELS.SOP_WINDOW_RESTART,
      IPC_CHANNELS.SOP_WINDOW_CHOOSE_EDGE,
      IPC_CHANNELS.SOP_WINDOW_NEXT_STEP,
      IPC_CHANNELS.SOP_WINDOW_MOVE_BY,
      IPC_CHANNELS.SOP_WINDOW_RESIZE,
      IPC_CHANNELS.SOP_WINDOW_BOOKMARK,
      IPC_CHANNELS.SOP_WINDOW_CHROME,
      IPC_CHANNELS.SOP_WINDOW_REPORT_LAYOUT,
      IPC_CHANNELS.SOP_WINDOW_COPY_CURRENT,
      IPC_CHANNELS.SOP_WINDOW_PROJECTION,
    ]);
    expect(new Set(IPC_CHANNEL_WHITELIST).size).toBe(IPC_CHANNEL_WHITELIST.length);
  });

  it('keeps the login preload free of shared overlay modules', () => {
    expect(loginPreload).not.toContain("from '../shared/ipc-channels'");
    expect(loginPreload).toContain(`'${IPC_CHANNELS.LOGIN_WINDOW_CHOOSE_FEISHU}'`);
    expect(loginPreload).toContain(`'${IPC_CHANNELS.LOGIN_WINDOW_SUBMIT_ACCOUNT}'`);
    expect(loginPreload).toContain(`'${IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD}'`);
    expect(overlayPreload).not.toContain(IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD);
    expect(dashboardPreload).not.toContain(IPC_CHANNELS.LOGIN_WINDOW_CHANGE_INITIAL_PASSWORD);
    expect(loginPreload).toContain(`'${IPC_CHANNELS.LOGIN_WINDOW_CANCEL}'`);
  });

  it('exposes inaccuracy report from the overlay preload', () => {
    expect(overlayPreload).toContain(`IPC_CHANNELS.PRODUCT_INACCURACY_REPORT`);
  });

  it('parses SOP open results in the overlay preload without importing sop-window', () => {
    expect(overlayPreload).not.toContain("from '../shared/sop-window'");
    expect(overlayPreload).toContain('parseSopWindowOpenResult');
    expect(overlayPreload).toContain("exactKeys(record, ['ok'])");
    expect(overlayPreload).toContain("exactKeys(record, ['ok', 'code', 'message'])");
    expect(overlayPreload).toContain('SOP_LOAD_FAILED');
    expect(overlayPreload).toContain('SOP_LAYOUT_TIMEOUT');
    expect(overlayPreload).toContain('SOP_FIXTURE_MISSING');
  });

  it('keeps the dashboard wording preload free of shared overlay modules', () => {
    // Type-only references disappear before bundling; runtime shared imports
    // would create a chunk that Electron's Windows sandbox cannot load.
    const runtime = transpileModule(dashboardPreload, { compilerOptions: { module: ModuleKind.ESNext } }).outputText;
    expect(runtime).not.toMatch(/(?:from|import)\s*['"]\.\.\/shared\//);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_WORDING_LIST}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_CONTENT_SESSION}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_LOGOUT}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_CONTENT_PARSE}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_CONTENT_PUBLISH}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_ITERATION_LIST}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_ITERATION_START}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_ITERATION_CLOSE}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_OPS_RETRIEVAL}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_OPS_QUESTION_RATES}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE}'`);
    expect(dashboardPreload).toContain(`'${IPC_CHANNELS.DASHBOARD_OPS_SOFTWARE_OPEN}'`);
    expect(dashboardPreload).toContain('dashboardOps');
    expect(dashboardPreload).toContain('dashboardContent');
    expect(dashboardPreload).toContain('dashboardIteration');
    expect(dashboardPreload).not.toContain("from '../shared/dashboard-iteration'");
    expect(dashboardPreload).not.toContain('product:search');
    expect(dashboardPreload).not.toContain('product:login');
    expect(dashboardPreload).not.toContain("from '../shared/product-session'");
    expect(dashboardPreload).not.toContain('ipcRenderer.send(');
    expect(dashboardPreload).not.toContain('dashboardAnnounce');
    expect(dashboardPreload).not.toContain('dashboard:announce-current');
    expect(dashboardPreload).not.toContain('dashboard:announce-mark-read');
    expect(dashboardPreload).toContain('ipcRenderer.on(PRODUCT_SESSION_CHANGED');
  });

  it('keeps the SOP preload free of shared overlay modules', () => {
    expect(sopPreload).not.toContain("from '../shared/ipc-channels'");
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_CLOSE}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_END_FLOW}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_RESTART}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_CHOOSE_EDGE}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_NEXT_STEP}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_MOVE_BY}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_RESIZE}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_BOOKMARK}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_CHROME}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_REPORT_LAYOUT}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_COPY_CURRENT}'`);
    expect(sopPreload).toContain(`'${IPC_CHANNELS.SOP_WINDOW_PROJECTION}'`);
  });

  it('uses 已复制 as the only success copy label', () => {
    expect(COPY_SUCCESS_MESSAGE).toBe('已复制');
    expect(COPY_SUCCESS_MESSAGE).not.toContain('已发送');
  });

  it('keeps help status off transfer-success copy', () => {
    expect(ALLOWED_HELP_STATUS).toEqual(['待核实', '已打开入口', '已复制联系方式']);
    for (const phrase of FORBIDDEN_HELP_PHRASES) {
      expect(ALLOWED_HELP_STATUS.join('\n')).not.toContain(phrase);
    }
  });
});

describe('content cancel sentinel', () => {
  it('pins the actor-in-flight batch id to the API definition and its comparison site', () => {
    // The desktop asks the API to sweep every in-flight import for this actor by
    // sending this synthetic batch id. The two copies live in different packages,
    // so nothing else catches drift: whichever side changes alone turns "cancel
    // all" into a 404 for a batch that never existed.
    const objectStore = readApiSource('../../../api/src/content-object-store.ts');
    expect(ACTOR_IN_FLIGHT_IMPORT_ID).toBe('imp_actor_in_flight_01');
    // Match the literal inside the declaration without pinning its exact quoting or
    // any type annotation, so a reformat is not reported as a value drift.
    const declared = new RegExp(
      `ACTOR_IN_FLIGHT_IMPORT_ID\\s*(?::[^=]+)?=\\s*['"]${ACTOR_IN_FLIGHT_IMPORT_ID}['"]`,
    );
    expect(objectStore).toMatch(declared);
    // The declaration only matters because the repository branches on it. Pin the
    // use site too: an inline literal there would leave the sentinel unused without
    // failing the declaration assertion above.
    const repository = readApiSource('../../../api/src/content-import-repository.ts');
    expect(repository).toMatch(/importBatchId\s*===\s*ACTOR_IN_FLIGHT_IMPORT_ID/);
    expect(repository).not.toMatch(/importBatchId\s*===\s*['"]imp_/);
  });
});
