import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { waitForFocusedWindow } from '../support/electron-focus';
import { closeOwnedElectron } from '../support/owned-electron';
import { launchIntakeElectron } from '../support/intake-electron';

/** Real Electron + production preload/Main + HTTP modules + isolated PG15.
 * Identity is an explicit synthetic transport; direct publication creates no approvals. This does not claim
 * real Feishu, manual OS focus, Stage Manager or Windows compositor evidence. */
test('native FAQ upload, revision and cancellation preserve the confirmed release consumed by an ordinary seat through real API/PG', async () => {
  test.skip(process.env.CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E !== '1', 'Explicit PG15/Electron synthetic gate');
  test.setTimeout(180_000);
  // Keep ungated test discovery independent of built API artifacts and PG.
  const { createIntakeSyntheticHost, createIntakeSyntheticWorkbook, createIntakeSyntheticCsv, INTAKE_SYNTHETIC_FAQ } = await import('../../../api/tests/support/intake-synthetic-host.ts');
  const { readIssueReport } = await import('../../../../packages/content-intake/tests/fixtures.ts');
  const profile = process.env.CUSTOMER_AGENT_INTAKE_PURPOSE_RUNTIME === '1' ? 'purpose-runtime' : 'existing';
  const inputFormat = process.env.CUSTOMER_AGENT_INTAKE_INPUT_FORMAT ?? 'xlsx';
  expect(['xlsx', 'csv']).toContain(inputFormat);
  const format = inputFormat as 'xlsx' | 'csv';
  const createInput = format === 'csv'
    ? (options?: Parameters<typeof createIntakeSyntheticCsv>[0]) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), createIntakeSyntheticCsv(options)])
    : createIntakeSyntheticWorkbook;
  const includeSopSource = format === 'xlsx';
  const host = await createIntakeSyntheticHost({
    prepareCandidate: false, profile, inputFormat: format, includeSopSource, requireSourceDeclaration: true,
  });
  const directory = mkdtempSync(path.join(tmpdir(), 'intake-real-stack-electron-'));
  const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
  const evidence = process.env.INTAKE_REAL_STACK_SCREENSHOT_DIR
    ?? path.resolve(desktopRoot, '../../.gstack/intake-synthetic', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(evidence, { recursive: true });
  let app: ElectronApplication | undefined;
  const rendererErrors: string[] = [];
  let mainStderr = '';
  try {
    console.info(JSON.stringify({ status: 'OWNED_RESOURCES', hostDirectory: host.root, desktopDirectory: directory }));
    expect(host.candidate).toBeNull(); expect(host.object).toBeNull();
    expect((await host.status()).requests.some(p => p.endsWith('/objects'))).toBe(false);
    const badFile = path.join(directory, `synthetic-missing-answer.${format}`);
    const goodFile = path.join(directory, `synthetic-corrected-faq.${format}`);
    const reportFile = path.join(directory, 'synthetic-issues.xlsx');
    const revisionFile = path.join(directory, `synthetic-revision.${format}`);
    const revisionSuffix = format === 'csv' ? '\r\n合成修订："请再次核对",适用说明。' : '\n合成修订：请再次核对适用说明。';
    writeFileSync(revisionFile, await createInput({ answerSuffix: revisionSuffix }));
    writeFileSync(badFile, await createInput({ missingAnswer: true }));
    writeFileSync(goodFile, await createInput());
    app = await launchIntakeElectron({ desktopRoot, userDataDirectory: directory,
      apiOrigin: host.apiOrigin, identityOrigin: host.identityOrigin, evidenceDirectory: evidence });
    app.process().stderr?.on('data', chunk => { mainStderr += String(chunk); });
    const observe = (page: Page) => {
      page.on('pageerror', error => rendererErrors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') rendererErrors.push(message.text()); });
    };
    app.on('window', observe); app.windows().forEach(observe);
    // Control native file and confirmation responses. Main reads actual original bytes
    // and saves the actual API response; no filesystem, parser or HTTP mocks.
    await app.evaluate(({ dialog }, files) => {
      const choices = [files.badFile, files.goodFile, files.badFile, files.revisionFile, files.goodFile];
      let sopChoicePending = files.includeSopSource;
      dialog.showOpenDialog = (async (_window, options) => {
        const openOptions = sopChoicePending
          ? { title: '选择 SOP 工作簿', filters: [{ name: 'SOP 工作簿（XLSX）', extensions: ['xlsx'] }] }
          : { title: '选择 FAQ 资料文件', filters: [{ name: 'FAQ 资料（CSV / Excel）', extensions: ['csv', 'xlsx'] }] };
        if (options.title !== openOptions.title || JSON.stringify(options.filters) !== JSON.stringify(openOptions.filters)) {
          throw new Error('Unexpected native file dialog for the selected upload source');
        }
        if (sopChoicePending) {
          sopChoicePending = false;
          return { canceled: true, filePaths: [] };
        }
        const selected = choices.shift();
        if (!selected) throw new Error('Unexpected extra native file selection');
        return { canceled: false, filePaths: [selected] };
      }) as typeof dialog.showOpenDialog;
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: files.reportFile });
      const confirmations = [0, 1];
      dialog.showMessageBox = (async (_window, options) => {
        if (options.defaultId !== 0 || options.cancelId !== 0 || !options.detail?.includes('source-a')) {
          throw new Error('Publication confirmation lost its safe default or source binding');
        }
        return { response: confirmations.shift() ?? 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, { badFile, goodFile, revisionFile, reportFile, includeSopSource });
    await expect.poll(() => app!.windows().some(w => w.url().includes('role=query'))).toBe(true);
    const query = app.windows().find(w => w.url().includes('role=query'))!;
    await query.waitForFunction(() => Boolean(window.customerAgent?.intakeQuery));
    const fox = app.windows().find(w => w.url().includes('role=fox'))!;
    await fox.waitForFunction(() => Boolean(window.customerAgent?.productAnnounce));
    // The shared Fox reads the legacy projection; FAQ must return unavailable
    // without a missing-handler error or creating a legacy announce service.
    expect(await fox.evaluate(() => window.customerAgent!.productAnnounce!.unread!())).toMatchObject({ ok: false, unread: false });
    async function openQuery() {
      // The app may launch behind another native window. Exercise the ordinary
      // open handoff only after activating this owned test app, then wait for it.
      await app!.evaluate(({ app }) => app.focus({ steal: true }));
      await query.evaluate(() => window.customerAgent!.openSearch());
      await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
      await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
      await waitForFocusedWindow(app!, 'query');
    }
    async function login() {
      await openQuery();
      await query.getByRole('button', { name: '登录', exact: true }).click();
      await expect.poll(() => app!.windows().some(w => w.url().includes('role=login'))).toBe(true);
      await app!.windows().find(w => w.url().includes('role=login'))!.getByRole('button', { name: '飞书登录' }).click();
      await expect.poll(async () => query.evaluate(async () => { const s = await window.customerAgent!.product!.sessionStatus(); return s.ok && s.signedIn; })).toBe(true);
    }
    await login();
    expect(await query.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(w => w.url().includes('role=dashboard'))).toBe(true);
    const dashboard = app.windows().find(w => w.url().includes('role=dashboard'))!;
    await dashboard.getByTestId('nav-materials').click();
    await dashboard.getByRole('button', { name: '上传资料', exact: true }).click();
    if (process.platform === 'darwin') {
      const applicationMenu = await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.items[0];
        return { label: item?.label, entries: item?.submenu?.items.map(entry => entry.label) };
      });
      expect(applicationMenu).toMatchObject({
        label: '客服话术浮窗',
        entries: expect.arrayContaining(['关于 客服话术浮窗', '隐藏 客服话术浮窗', '退出 客服话术浮窗']),
      });
      expect(applicationMenu.entries?.join(' ')).not.toMatch(/Demo|开发|测试/);
    }
    const upload = dashboard.getByRole('region', { name: '上传资料', exact: true });
    const sources = upload.getByRole('combobox', { name: '上传来源', exact: true });
    await expect(sources).toBeEnabled();
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-intake-start.png') });
    await expect(dashboard.getByTestId('dashboard-shell')).toBeVisible();
    await expect(dashboard.getByRole('tablist', { name: '工作台功能' })).toBeVisible();
    await expect(dashboard.getByTestId('nav-materials')).toHaveAttribute('aria-selected', 'true');
    async function appearance(mode: 'light' | 'dark') {
      await dashboard.getByTestId('dashboard-theme-trigger').click();
      await dashboard.getByTestId(`dashboard-theme-${mode}`).click();
      await expect.poll(() => dashboard.getByRole('combobox', { name: '上传来源' }).evaluate(el => getComputedStyle(el).colorScheme)).toBe(mode);
      // Wait for the shared feedback transition before judging rendered colors.
      await expect(dashboard.getByTestId('dashboard-shell')).toHaveAttribute('data-theme', mode);
    }
    async function captureWorkspace(name: string) {
      const layout = await dashboard.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('.dashboard-content')!;
        const input = document.querySelector<HTMLElement>('[aria-label="上传来源"]')!.closest<HTMLElement>('.ant-select')!;
        const form = document.querySelector('.intake-management')!;
        return { width: innerWidth, height: innerHeight, bodyOverflow: document.documentElement.scrollWidth > innerWidth,
          panelOverflow: panel.scrollWidth > panel.clientWidth, font: getComputedStyle(form).fontSize,
          inputFont: getComputedStyle(input).fontSize, radius: getComputedStyle(input).borderRadius,
          theme: document.documentElement.dataset.dashboardTheme, colorScheme: getComputedStyle(input).colorScheme };
      });
      expect(layout).toMatchObject({ bodyOverflow: false, panelOverflow: false, font: '14px', inputFont: '14px', radius: '6px', colorScheme: name.includes('dark') ? 'dark' : 'light' });
      writeFileSync(path.join(evidence, `${name}.json`), JSON.stringify(layout, null, 2));
      await dashboard.screenshot({ path: path.join(evidence, `${name}.png`) });
    }
    await appearance('light'); await captureWorkspace('dashboard-intake-light');
    await appearance('dark'); await captureWorkspace('dashboard-intake-dark');
    const nativeDashboard = await app.browserWindow(dashboard);
    async function resizeDashboard(width: number, height: number) {
      await nativeDashboard.evaluate((win, size) => win.setSize(size.width, size.height), { width, height });
      await expect.poll(() => nativeDashboard.evaluate(win => win.getSize())).toEqual([width, height]);
      // Windows native borders occupy part of the outer size. Compare the
      // renderer to Electron's content width while retaining the outer-size gate.
      const contentWidth = await nativeDashboard.evaluate(win => win.getContentSize()[0]);
      await expect.poll(() => dashboard.evaluate(() => innerWidth)).toBe(contentWidth);
    }
    await resizeDashboard(980, 680);
    await captureWorkspace('dashboard-intake-minimum-dark');
    await resizeDashboard(1180, 760);
    await appearance('light');
    await sources.click();
    if (includeSopSource) {
      const sop = dashboard.getByRole('option', { name: 'SOP / source-sop / shop-a', exact: true });
      await expect(sop).toBeVisible();
      await sop.click();
      await upload.getByRole('button', { name: '选择 SOP 工作簿', exact: true }).click();
      await expect(upload.getByRole('status').filter({ hasText: '等待选择文件' })).toBeVisible();
      expect((await host.status()).requests.some(p => p.endsWith('/objects'))).toBe(false);
      await sources.click();
    }
    await dashboard.getByRole('option', { name: '产品 / source-a / shop-a', exact: true }).click();
    async function selectAndSubmit(filename: string) {
      await upload.getByRole('button', { name: '选择 CSV / Excel 文件', exact: true }).click();
      await expect(upload.getByRole('status').filter({ hasText: filename })).toBeVisible();
      const confirmation = upload.getByRole('checkbox', { name: '我已核对整理责任人及全部实际改稿人', exact: true });
      await expect(confirmation).not.toBeChecked();
      await upload.getByRole('combobox', { name: '整理责任人', exact: true }).click();
      await dashboard.getByRole('option', { name: '合成整理人', exact: true }).click();
      await upload.getByRole('checkbox', { name: '实际改稿人 合成整理人', exact: true }).check();
      await expect(upload.getByRole('button', { name: '上传并校验', exact: true })).toBeDisabled();
      await confirmation.check();
      await expect(confirmation).toBeChecked();
      if (filename === path.basename(badFile)) {
        await appearance('dark'); await captureWorkspace('dashboard-intake-declaration-dark');
        await appearance('light');
      }
      await upload.getByRole('button', { name: '上传并校验', exact: true }).click();
    }
    const batchDetail = dashboard.getByRole('region', { name: '批次详情', exact: true });
    async function openValidatedBatch() {
      const review = upload.getByRole('button', { name: '审核本次资料', exact: true });
      await expect(batchDetail.or(review).first()).toBeVisible({ timeout: 60_000 });
      if (await review.isVisible()) await review.click();
      await expect(batchDetail).toBeVisible();
    }
    await selectAndSubmit(path.basename(badFile));
    await expect(upload.getByRole('status').filter({ hasText: '整批校验未通过' })).toBeVisible({ timeout: 60_000 });
    const validation = upload.getByRole('region', { name: '资料校验结果', exact: true });
    await expect(validation).toContainText('共 1 个问题');
    // The API projects a numeric column; the saved XLSX report retains the input
    // format's logical record/worksheet coordinates, even across quoted newlines.
    await expect(validation).toContainText(format === 'csv' ? '3 / 8' : '3 / 3');
    if (format === 'csv') await expect(validation).toContainText('CSV 行号按记录计算');
    await expect(dashboard.getByRole('region', { name: '批次详情', exact: true })).toHaveCount(0);
    await upload.getByRole('button', { name: '保存完整错误报告', exact: true }).click();
    await expect.poll(() => existsSync(reportFile)).toBe(true);
    expect(await readIssueReport(readFileSync(reportFile))).toEqual([
      ['工作表', '行', '列', '错误码', '修正建议'],
      [format === 'csv' ? 'CSV' : 'FAQ', '3', format === 'csv' ? 'H' : 'C', 'REQUIRED', '补齐必填内容后整批重新上传'],
    ]);
    expect((await host.status()).publications).toBe(0);
    await validation.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-upload-error-report.png') });
    await selectAndSubmit(path.basename(goodFile));
    await openValidatedBatch();
    await expect(upload.getByRole('button', { name: '刷新解析进度', exact: true })).toHaveCount(0);
    await expect(upload).not.toBeVisible();
    await dashboard.getByRole('button', { name: '返回批次列表', exact: true }).click();
    await expect(dashboard.getByRole('region', { name: '资料批次列表', exact: true }).getByRole('button', { name: /^继续查看 / })).toBeVisible();
    await dashboard.screenshot({ path: path.join(evidence, 'batch-list.png') });
    await dashboard.getByTestId('nav-overview').click();
    await expect(dashboard.getByTestId('module-overview').getByRole('table').getByRole('row')).toHaveCount(2);
    await dashboard.screenshot({ path: path.join(evidence, 'workspace-pending.png') });
    await dashboard.getByTestId('nav-materials').click();
    await dashboard.getByRole('button', { name: /^继续查看 / }).click();
    await dashboard.getByRole('button', { name: '查看材料', exact: true }).click();
    const material = dashboard.getByRole('region', { name: '当前页材料与差异' });
    await expect(material.getByRole('button', { name: /^查看原文 / })).toHaveCount(3);
    await material.getByRole('button', { name: /^查看原文 / }).first().click();
    await expect(material.getByText(INTAKE_SYNTHETIC_FAQ[0]!.answer, { exact: true })).toHaveCSS('white-space', 'pre-wrap');
    await material.getByText(INTAKE_SYNTHETIC_FAQ[0]!.answer, { exact: true }).scrollIntoViewIfNeeded();
    await expect(dashboard.getByText(/待确认来源版本/)).toBeVisible();
    await material.getByText('查看完整检查材料', { exact: true }).click();
    await expect(material.getByText('风险提示', { exact: true })).toBeVisible();
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-uploaded-material.png') });
    async function confirmSourceAndCheck(version: number) {
    await dashboard.getByRole('navigation', { name: '审核内容' }).getByRole('button', { name: '来源确认', exact: true }).click();
    await dashboard.getByRole('textbox', { name: '来源版本', exact: true }).fill(`synthetic-export-${version}`);
    await dashboard.getByRole('textbox', { name: '来源确认说明', exact: true }).fill('已人工核对本轮合成导出及三条材料');
    await expect(dashboard.getByRole('button', { name: '确认来源版本', exact: true })).toBeDisabled();
    await dashboard.getByRole('radio', { name: '受控合成导出', exact: true }).check();
    await dashboard.getByTestId('nav-overview').click();
    await expect(dashboard.getByTestId('dashboard-content')).toHaveAttribute('data-active-module', 'overview');
    await dashboard.getByTestId('nav-materials').click();
    await expect.soft(dashboard.getByRole('textbox', { name: '来源版本', exact: true })).toHaveValue(`synthetic-export-${version}`, { timeout: 1_000 });
    await expect.soft(dashboard.getByRole('textbox', { name: '来源确认说明', exact: true })).toHaveValue('已人工核对本轮合成导出及三条材料', { timeout: 1_000 });
    await dashboard.getByRole('textbox', { name: '来源版本', exact: true }).fill(`synthetic-export-${version}`);
    await dashboard.getByRole('textbox', { name: '来源确认说明', exact: true }).fill('已人工核对本轮合成导出及三条材料');
    await dashboard.getByRole('button', { name: '确认来源版本', exact: true }).click();
    await expect(dashboard.getByText('本次操作结果：来源已确认', { exact: false })).toBeVisible();
    await expect(dashboard.getByRole('button', { name: '发起组织审批', exact: true })).toHaveCount(0);
    await expect(dashboard.getByRole('button', { name: '发布整批资料', exact: true })).toHaveCount(0);
    await dashboard.getByRole('navigation', { name: '审核内容' }).getByRole('button', { name: '人工质量检查', exact: true }).click();
    await dashboard.getByRole('button', { name: '读取审核清单', exact: true }).click();
    await dashboard.getByRole('button', { name: '开始本轮审核', exact: true }).click();
    await expect(dashboard.getByRole('status').filter({ hasText: '操作回执：' })).toBeVisible();
    await dashboard.getByRole('button', { name: '读取审核清单', exact: true }).click();
    const quality = dashboard.getByRole('region', { name: '人工质量检查' });
    await expect(quality.getByRole('article')).toHaveCount(3);
    for (const faq of INTAKE_SYNTHETIC_FAQ) {
      const row = quality.getByRole('article').filter({ has: dashboard.getByRole('combobox', { name: `检查结论 ${faq.title}`, exact: true }) });
      const decision = row.getByRole('combobox');
      await decision.click();
      const listId = await decision.getAttribute('aria-controls');
      expect(listId).toBeTruthy();
      await dashboard.locator(`[id="${listId}"]`).getByRole('option', { name: '通过', exact: true }).click();
      await row.getByRole('button', { name: '暂存本条判断', exact: true }).click();
    }
    await dashboard.getByRole('button', { name: '提交本轮审核', exact: true }).click();
    await expect(dashboard.getByRole('status').filter({ hasText: '质量检查通过' }).first()).toBeVisible();
    await dashboard.getByRole('button', { name: '刷新审核状态', exact: true }).click();
    }
    await confirmSourceAndCheck(1);
    await expect.poll(async () => (
      await dashboard.evaluate(() => window.dashboardIntake!.current())
    ).view?.selected ?? null).not.toBeNull();
    const old = (await dashboard.evaluate(() => window.dashboardIntake!.current())).view!.selected!;
    await dashboard.getByRole('button', { name: '上传修订版', exact: true }).click();
    await dashboard.getByRole('dialog', { name: '请确认' }).getByRole('button', { name: '确认', exact: true }).click();
    await expect(upload.getByText(/正在准备修订/)).toContainText('原版本 1');
    await expect(sources).toBeDisabled();
    await selectAndSubmit(path.basename(badFile));
    await expect(upload.getByRole('status').filter({ hasText: '整批校验未通过' })).toBeVisible({ timeout: 60_000 });
    const oldPath = `/v1/intake/candidates/${old.key.candidateId}/versions/1`;
    const unchanged = await (await host.requestAs('enabler', oldPath)).json();
    expect(unchanged).toMatchObject({ key: old.key, state: 'ready', publicationPolicy: 'direct-v1', sourceEvidenceVersion: 1, approvalEvidenceVersion: 0 });
    await selectAndSubmit(path.basename(revisionFile));
    await openValidatedBatch();
    await expect.poll(async () => (
      await dashboard.evaluate(() => window.dashboardIntake!.current())
    ).view?.selected ?? null).toMatchObject({
      key: { candidateId: old.key.candidateId, version: 2 },
    });
    const revised = (await dashboard.evaluate(() => window.dashboardIntake!.current())).view!.selected!;
    expect(revised).toMatchObject({ key: { candidateId: old.key.candidateId, version: 2 }, sourceEvidenceVersion: 0, approvalEvidenceVersion: 0 });
    expect(revised.key.digest).not.toBe(old.key.digest);
    expect(await (await host.requestAs('enabler', oldPath)).json()).toMatchObject({ state: 'invalidated' });
    await dashboard.getByRole('button', { name: '查看材料', exact: true }).click();
    await material.getByRole('button', { name: /^查看原文 / }).first().click();
    await expect(material.getByText(INTAKE_SYNTHETIC_FAQ[0]!.answer + revisionSuffix, { exact: true })).toBeVisible();
    await material.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-revision-v2.png') });
    await confirmSourceAndCheck(2);
    await dashboard.getByRole('navigation', { name: '审核内容' }).getByRole('button', { name: '发布资料', exact: true }).click();
    await dashboard.getByRole('textbox', { name: '发布标题', exact: true }).fill('合成桌面实链发布');
    await dashboard.getByRole('textbox', { name: '发布摘要', exact: true }).fill('三条FAQ：真实API/PG、手动逐条人工质量判断、原生二次确认');
    const beforeCancel = (await host.status()).requests.filter(p => p.endsWith('/publish')).length;
    await dashboard.getByTestId('nav-sop').click();
    await expect(dashboard.getByTestId('dashboard-content')).toHaveAttribute('data-active-module', 'sop');
    await expect(dashboard.getByRole('heading', { name: 'SOP', exact: true })).toBeVisible();
    await dashboard.getByTestId('nav-materials').click();
    await expect.soft(dashboard.getByRole('textbox', { name: '发布标题', exact: true })).toHaveValue('合成桌面实链发布', { timeout: 1_000 });
    await expect.soft(dashboard.getByRole('textbox', { name: '发布摘要', exact: true })).toHaveValue('三条FAQ：真实API/PG、手动逐条人工质量判断、原生二次确认', { timeout: 1_000 });
    await dashboard.getByRole('textbox', { name: '发布标题', exact: true }).fill('合成桌面实链发布');
    await dashboard.getByRole('textbox', { name: '发布摘要', exact: true }).fill('三条FAQ：真实API/PG、手动逐条人工质量判断、原生二次确认');
    expect((await host.status()).requests.filter(p => p.endsWith('/publish'))).toHaveLength(beforeCancel);
    await dashboard.getByRole('button', { name: '发布整批资料', exact: true }).click();
    await expect(dashboard.getByRole('button', { name: '发布整批资料', exact: true })).toBeEnabled();
    expect((await host.status()).requests.filter(p => p.endsWith('/publish'))).toHaveLength(beforeCancel);
    expect((await host.status()).publications).toBe(0);
    await expect(dashboard.getByRole('textbox', { name: '发布标题', exact: true })).toHaveValue('合成桌面实链发布');
    await dashboard.getByRole('button', { name: '发布整批资料', exact: true }).click();
    await expect(dashboard.getByRole('status').filter({ hasText: '本次操作结果：已发布' })).toBeVisible();
    const result = await host.status();
    expect(result.publications).toBe(1); expect(result.currentReleaseId).not.toBe('rel_native_base'); expect(result.diagnostics).toEqual([]);
    await expect(dashboard.getByRole('status').filter({ hasText: '本次操作结果：已发布' })).toContainText(result.currentReleaseId);
    await dashboard.getByRole('status').filter({ hasText: '本次操作结果：已发布' }).scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-published.png') });
    expect(await dashboard.evaluate(() => ({ node: typeof window.require, overlay: !!window.customerAgent }))).toEqual({ node: 'undefined', overlay: false });
    const security = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('role=dashboard'))!;
      const p = (win.webContents as unknown as { getLastWebPreferences(): { sandbox: boolean; nodeIntegration: boolean; contextIsolation: boolean } }).getLastWebPreferences();
      return { sandbox: p.sandbox, nodeIntegration: p.nodeIntegration, contextIsolation: p.contextIsolation };
    });
    expect(security).toEqual({ sandbox: true, nodeIntegration: false, contextIsolation: true });
    // Explicitly discard completed local UI state before closing the window.
    await dashboard.getByRole('button', { name: '放弃输入并关闭', exact: true }).click();
    await dashboard.getByRole('dialog', { name: '请确认' }).getByRole('button', { name: '确认', exact: true }).click();
    await expect(dashboard.getByRole('region', { name: '批次详情', exact: true })).toHaveCount(0);
    // A separate unpublished candidate can be cancelled without withdrawing the live release.
    await selectAndSubmit(path.basename(goodFile));
    await openValidatedBatch();
    const cancelled = (await dashboard.evaluate(() => window.dashboardIntake!.current())).view!.selected!;
    expect(cancelled.key.candidateId).not.toBe(revised.key.candidateId);
    await dashboard.getByRole('button', { name: '取消这份资料', exact: true }).click();
    await dashboard.getByRole('dialog', { name: '请确认' }).getByRole('button', { name: '确认', exact: true }).click();
    await expect(dashboard.getByText(/已取消：此版本不再接受修改或发布/)).toBeVisible();
    expect(await (await host.requestAs('enabler', `/v1/intake/candidates/${cancelled.key.candidateId}/versions/1`)).json()).toMatchObject({ state: 'cancelled' });
    expect((await host.status()).currentReleaseId).toBe(result.currentReleaseId);
    expect((await host.status()).publications).toBe(1);
    await dashboard.screenshot({ path: path.join(evidence, 'dashboard-cancelled.png') });
    await dashboard.getByRole('button', { name: '放弃输入并关闭', exact: true }).click();
    await dashboard.getByRole('dialog', { name: '请确认' }).getByRole('button', { name: '确认', exact: true }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('role=dashboard'))!.close());
    host.selectIdentity('agent');
    await openQuery();
    await query.getByRole('button', { name: / · 退出$/ }).click();
    await expect(query.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await login();
    expect(await query.evaluate(() => window.customerAgent!.product!.sessionStatus())).toMatchObject({ role: 'agent', signedIn: true });
    await query.getByRole('button', { name: '查询范围', exact: true }).click();
    const shops = query.getByRole('combobox', { name: '当前店铺' });
    await expect(shops.locator('option')).toHaveCount(2);
    await shops.selectOption('shop-a');
    // Selecting the menu starts an IPC authorization read. Wait for its
    // confirmed context before searching; selection alone only records intent.
    await expect(shops).toBeEnabled();
    await expect(shops).toHaveValue('shop-a');
    await query.getByTestId('question-input').fill('洁面');
    await query.getByTestId('question-input').press('Enter');
    await expect(query.getByTestId('answer-text-1')).toBeVisible();
    const answers = await query.locator('[data-testid^="answer-text-"]').allTextContents();
    expect(answers.sort()).toEqual(INTAKE_SYNTHETIC_FAQ.map(f => f.answer + revisionSuffix).sort());
    await expect(query.getByTestId('answer-text-1')).toHaveCSS('white-space', 'pre-wrap');
    await expect.poll(() => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(w => w.webContents.getURL().includes('role=query'))!.getBounds().height)).toBeGreaterThan(150);
    await expect(query.getByTestId('script-card-3')).toHaveCSS('opacity', '1');
    await query.screenshot({ path: path.join(evidence, 'query-published-faq.png') });
    const firstAnswer = await query.getByTestId('answer-text-1').textContent();
    await query.getByTestId('copy-button-1').click();
    await expect(query.getByTestId('toast')).toContainText('已复制');
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(firstAnswer);
    if (profile === 'purpose-runtime') {
      // Changing the question cancels the success-dismiss timer and displays a fresh result.
      await query.getByTestId('question-input').fill('如何洁面');
      await query.getByTestId('search-button').click();
      await expect(query.getByTestId('answer-text-1')).toBeVisible();
      await app.evaluate(({ clipboard }) => clipboard.writeText('合成撤权复制检查哨兵'));
      await host.revokeSyntheticQuery();
      // Use the displayed button directly, without a search or refresh after revocation.
      await query.getByTestId('copy-button-1').click();
      await expect(query.locator('[data-testid^="answer-text-"]')).toHaveCount(0);
      await expect(query.getByTestId('error-state').getByRole('button', { name: '刷新店铺' })).toBeVisible();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('合成撤权复制检查哨兵');
      const use = (await host.status()).purposeQueries;
      expect(use.business).toBeGreaterThan(10); expect(use.usage).toBeGreaterThan(10); expect(use.worker).toBeGreaterThan(10);
    }
    expect(await query.evaluate(() => window.customerAgent!.intakeQuery!.selectShop({ shopId: 'shop-b' }))).toMatchObject({ code: 'NO_GRANT' });
    const final = await host.status();
    expect(final.currentReleaseId).toBe(result.currentReleaseId);
    expect(final.reviewBindings).toBe(0); expect(final.approvalFacts).toBe(0); expect(final.directPublications).toBe(1);
    expect(final.requests.filter(p => p.endsWith('/review') || p.endsWith('/review/refresh'))).toHaveLength(0);
    expect(final.requests.some(p => p.startsWith('/v1/announce') || p === '/v1/search')).toBe(false);
    expect(final.requests.filter(p => p === '/v1/intake/sources/source-a/objects')).toHaveLength(5);
    expect(final.requests.filter(p => p === '/v1/intake/sources/source-a/candidates')).toHaveLength(5);
    expect(final.requests.filter(p => /^\/v1\/intake\/parse-jobs\/[^/]+\/report$/.test(p))).toHaveLength(1);
    expect(rendererErrors).toEqual([]);
    expect(mainStderr).not.toContain("No handler registered for 'product:announce-unread'");
    console.info(JSON.stringify({ status: test.info().errors.length ? 'PARTIAL_WITH_ASSERTION_FAILURES' : 'PASS', profile, inputFormat: format, purposeQueries: final.purposeQueries, electron: process.platform, api: 'actual', postgres: 15,
      nativeDialog: 'controlled-path-and-confirmation-responses', upload: 'actual-multipart', issueReport: 'saved-and-read-with-exceljs',
      publicationPolicy: 'direct-v1', approvalRows: 0, revision: 'same-id-v2-fresh-evidence', cancellation: 'server-confirmed-live-release-unchanged', ordinarySeat: true, releaseId: final.currentReleaseId, screenshots: evidence }));
  } catch (error) {
    for (const page of app?.windows() ?? []) {
      const role = page.url().includes('role=dashboard') ? 'dashboard' : page.url().includes('role=query') ? 'query' : null;
      if (role) await page.screenshot({ path: path.join(evidence, `${role}-failure.png`), timeout: 5_000 })
        .catch(() => { /* Failure capture is observational; retain the original assertion. */ });
    }
    console.info(JSON.stringify({ status: 'FAILED', rendererErrors, screenshots: evidence }));
    throw error;
  } finally {
    try { if (app) await closeOwnedElectron(app); }
    finally {
      await host.close(); rmSync(directory, { recursive: true, force: true });
      expect(host.resources().poolConnections.every(n => n === 0)).toBe(true);
      expect(host.resources().identityListening).toBe(false);
      expect(existsSync(host.root)).toBe(false); expect(existsSync(directory)).toBe(false);
      console.info(JSON.stringify({ status: 'OWNED_RESOURCES_REMOVED', hostDirectory: host.root, desktopDirectory: directory }));
    }
  }
});

test('overview opens the authorized pending batch and focuses its heading', async () => {
  test.skip(process.env.CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E !== '1', 'Explicit PG15/Electron synthetic gate');
  const { createIntakeSyntheticHost } = await import('../../../api/tests/support/intake-synthetic-host.ts');
  const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
  const evidence = process.env.INTAKE_REAL_STACK_SCREENSHOT_DIR
    ?? path.resolve(desktopRoot, '../../.gstack/intake-synthetic', `overview-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(evidence, { recursive: true });
  const host = await createIntakeSyntheticHost({ prepareCandidate: true });
  const directory = mkdtempSync(path.join(tmpdir(), 'intake-overview-electron-'));
  let app: ElectronApplication | undefined;
  try {
    app = await launchIntakeElectron({ desktopRoot, userDataDirectory: directory,
      apiOrigin: host.apiOrigin, identityOrigin: host.identityOrigin, evidenceDirectory: evidence });
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=query'))).toBe(true);
    const query = app.windows().find(window => window.url().includes('role=query'))!;
    await query.waitForFunction(() => Boolean(window.customerAgent?.intakeQuery));
    await app.evaluate(({ app }) => app.focus({ steal: true }));
    await query.evaluate(() => window.customerAgent!.openSearch());
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
    await waitForFocusedWindow(app, 'query');
    await query.getByRole('button', { name: '登录', exact: true }).click();
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=login'))).toBe(true);
    await app.windows().find(window => window.url().includes('role=login'))!.getByRole('button', { name: '飞书登录' }).click();
    await expect.poll(async () => query.evaluate(async () => {
      const session = await window.customerAgent!.product!.sessionStatus();
      return session.ok && session.signedIn;
    })).toBe(true);
    expect(await query.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=dashboard'))).toBe(true);
    const dashboard = app.windows().find(window => window.url().includes('role=dashboard'))!;
    await dashboard.getByTestId('nav-overview').click();
    const table = dashboard.getByTestId('module-overview').getByRole('table');
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table.getByRole('cell', { name: '核对材料', exact: true })).toBeVisible();
    const rowAction = table.getByRole('button', { name: /^查看详情 产品 \/ / });
    await rowAction.focus();
    await dashboard.screenshot({ path: path.join(evidence, 'overview-candidate-queue.png') });
    await rowAction.press('Enter');
    await expect(dashboard.getByTestId('nav-materials')).toHaveAttribute('aria-selected', 'true');
    const details = dashboard.getByRole('region', { name: '批次详情', exact: true });
    await expect(details.getByRole('heading', { name: /^产品 \/ / })).toBeFocused();
    const selected = await dashboard.evaluate(async () => (await window.dashboardIntake!.current()).view?.selected?.key);
    expect(selected).toEqual(host.candidate.key);
    expect((await host.status()).publications).toBe(0);
    await dashboard.screenshot({ path: path.join(evidence, 'overview-candidate-detail.png') });
  } finally {
    try { if (app) await closeOwnedElectron(app); }
    finally { try { await host.close(); } finally { rmSync(directory, { recursive: true, force: true }); } }
  }
});
