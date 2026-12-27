import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { intakeQueryData } from '../fixtures/intake-query-data';
import { waitForFocusedWindow } from '../support/electron-focus';
import { closeOwnedElectron } from '../support/owned-electron';

function queryDiagnostics(app: ElectronApplication, beforeCopy: boolean) {
  return app.evaluate(({ BrowserWindow }, strict) => {
    const api: unknown = Reflect.get(globalThis, '__demoTest');
    if (strict && (!api || typeof api !== 'object')) throw new Error('Missing overlay harness');
    const overlay = api && typeof api === 'object' ? api : {};
    const snapshot = Reflect.get(overlay, 'getOverlaySnapshot');
    const layout = strict && Reflect.get(overlay, 'queryLayoutDebug');
    if (strict && (typeof snapshot !== 'function' || typeof layout !== 'function')) throw new Error('Missing overlay diagnostics');
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('role=query'));
    return { snapshot: typeof snapshot === 'function' ? snapshot() : null,
      ...(strict ? { layout: layout() } : { visible: win?.isVisible() }),
      focused: win?.isFocused(), bounds: win?.getBounds() };
  }, beforeCopy);
}

/** Actual Electron / preload / Main / HTTP / clipboard. The loopback service is
 * a contract wire double; actual PostgreSQL publication has separate evidence. */
test('FAQ Query searches, guides manual Feishu contact, copies, expires, recovers and isolates other windows', async () => {
  const registered = (id: string, text: string) => [{ id, text, version: 1, active: true }];
  const wire = intakeQueryData(), token = 's'.repeat(43), requests: string[] = [];
  for (const [kind, displayName] of [['product','合成洁面产品'],['scenario','合成晨间场景']] as const) wire.vocabulary.push({
    id:kind,kind,displayName,displayVersion:1,meaningDigest:'a'.repeat(64),active:true,
    scope:{tenantId:'tenant',appId:'app',brandId:'brand',shopId:null,domain:'product',sourceId:null},
  });
  let authorized = false, apiOrigin = '', identityOrigin = '';
  const api = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://synthetic.invalid'); requests.push(url.pathname);
    res.setHeader('Content-Type', 'application/json');
    const send = (value: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
    if (url.pathname === '/v1/auth/login-requests') return send({ login_id: `login_${'l'.repeat(43)}`, authorize_url: `${identityOrigin}/authorize?state=synthetic`, expires_at: new Date(Date.now() + 300_000).toISOString() }, 201);
    if (url.pathname === '/v1/auth/callback') { authorized = true; return send({ ok: true }); }
    if (url.pathname.endsWith('/exchange')) return send(authorized ? { access_token: token, token_type: 'Bearer', expires_at: new Date(Date.now() + 899_000).toISOString() } : { status: 'pending', retry_after_seconds: 1 }, authorized ? 200 : 202);
    if (!authorized || req.headers.authorization !== `Bearer ${token}`) return send({ error: { code: 'UNAUTHORIZED' } }, 401);
    if (url.pathname === '/v1/auth/me') return send({ user_id: 'usr_synthetic_agent', role: 'agent', auth_mode: 'mock' });
    if (url.pathname === '/v1/auth/job') return send({
      title: '客服', directory: [{ name: '客服', enabled: true }], permission_state: 'ready', message: null,
      actions: { query: true, import: false, publish: false, rollback: false },
    });
    if (url.pathname === '/v1/auth/logout') { authorized = false; res.statusCode = 204; res.end(); return; }
    if (url.pathname === '/v1/notices/current') return send({ error: { code: 'GONE' } }, 410);
    if (url.pathname.startsWith('/v1/intake/')) {
      let text = ''; for await (const chunk of req) text += String(chunk);
      try { return send(wire.respond(req.url!, text ? JSON.parse(text) : undefined)); }
      catch { return send({ error: { code: 'FORBIDDEN', details: { reason: 'PERMISSION_CHANGED' } } }, 403); }
    }
    return send({}, 404);
  });
  const identity = createServer((req, res) => {
    if (req.url?.startsWith('/authorize')) { res.writeHead(302, { location: `${apiOrigin}/v1/auth/callback?state=synthetic&code=synthetic` }); res.end(); }
    else { res.statusCode = 404; res.end(); }
  });
  const directory = mkdtempSync(path.join(tmpdir(), 'intake-query-native-'));
  let app: ElectronApplication | undefined;
  try {
    for (let attempt = 1; ; attempt++) {
      const port = randomInt(49152, 65535);
      try {
        await once(api.listen(port, '127.0.0.1'), 'listening');
        await once(identity.listen(port + 1, '127.0.0.1'), 'listening');
        apiOrigin = `http://127.0.0.1:${port}`;
        identityOrigin = `http://127.0.0.1:${port + 1}`;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 8) throw error;
        if (api.listening) await new Promise<void>(resolve => api.close(() => resolve()));
      }
    }
    const root = fileURLToPath(new URL('../..', import.meta.url));
    app = await electron.launch({ cwd: root, args: [`--user-data-dir=${directory}`, 'out/main/index.js', '--demo-e2e'], env: {
      ...process.env, DEMO_E2E: '1', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: apiOrigin,
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: identityOrigin, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2',
    } });
    await expect.poll(() => app!.windows().some(w => w.url().includes('role=query'))).toBe(true);
    const query = app.windows().find(w => w.url().includes('role=query'))!;
    const byId = (id: string) => query.getByTestId(id);
    const question = byId('question-input');
    const search = byId('search-button');
    const queryShell = byId('query-shell');
    const answer = byId('answer-text-1');
    const secondAnswer = byId('answer-text-2');
    const copyButton = byId('copy-button-1');
    const noHit = byId('no-hit');
    const filters = byId('intake-query-filters');
    const errorState = byId('error-state');
    const firstCard = byId('script-card-1');
    const action = (name: string) => query.getByRole('button', { name, exact: true });
    const scope = action('查询范围');
    await query.waitForFunction(() => Boolean(window.customerAgent?.intakeQuery));
    await app.evaluate(({ app: electronApp }) => electronApp.focus({ steal: true }));
    await query.evaluate(() => window.customerAgent!.openSearch());
    await expect(queryShell).toHaveAttribute('data-parked', 'false');
    await expect(queryShell).toHaveAttribute('data-opening', 'false');
    await waitForFocusedWindow(app, 'query');
    const summary = (hasText: string | RegExp) => query.locator('summary').filter({ hasText });
    const contact = summary(/联系话术师$/);
    const expectContactLabel = () => expect(contact).toHaveAccessibleName('以上话术都不适用？联系话术师');
    const contactSteps = query.getByText('打开飞书，进入客服飞书群，联系值班话术师。', { exact: true });
    const reopen = async () => {
      await expect(queryShell).toHaveAttribute('data-parked', 'true');
      await query.evaluate(() => window.customerAgent!.openSearch());
      await expect(queryShell).toHaveAttribute('data-opening', 'false');
    };
    const screenshot = process.env.INTAKE_QUERY_SCREENSHOT;
    const capture = (name: string) => query.screenshot({ path: test.info().outputPath(`faq-${name}.png`) });
    const searchFor = async (text: string) => {
      await question.fill(text);
      await search.click();
    };
    const expectNoAnswer = async () => {
      await expect(noHit).toBeVisible();
      await expect(copyButton).toHaveCount(0);
    };
    const expectOnlyAnswer = async (text: string) => {
      await expect(answer).toHaveText(text);
      await expect(secondAnswer).toHaveCount(0);
    };
    const openContact = async () => {
      await contact.click();
      await expect(contactSteps).toBeInViewport({ ratio: 1 });
    };
    await expect(contact).toHaveCount(0);
    await question.fill('洁面');
    const loginWindowOpened = app.waitForEvent('window', { timeout: 8000 });
    await search.click();
    const login = await loginWindowOpened;
    await expect.poll(() => login.url()).toContain('role=login');
    await waitForFocusedWindow(app, 'login');
    await expect(queryShell).toHaveAttribute('data-parked', 'false');
    await expect(question).toHaveValue('洁面');
    await login.getByRole('button', { name: '飞书登录' }).click();
    await expect(byId('session-notice-success')).toContainText('登录成功');
    await expect(question).toHaveValue('洁面');
    await expect(question).toBeFocused();
    await expect.poll(() => requests.includes('/v1/intake/sources')).toBe(true);
    await expect(queryShell).toHaveAttribute('data-phase', 'SEARCH_INPUT');
    await expect(filters).toHaveCount(0);
    expect(requests.filter(path => path === '/v1/auth/login-requests')).toHaveLength(1);
    expect(requests).not.toContain('/v1/intake/entitlements');
    expect(requests).not.toContain('/v1/sop/catalog');
    await expect(search).toBeEnabled();
    await question.press('Enter');
    const shop = query.getByRole('combobox', { name: '当前店铺' });
    await expect.poll(async () => {
      const status = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
      return { signedIn: status.ok && status.signedIn, options: await shop.locator('option').count(), error: await query.locator('[role=alert]').allTextContents(), requests: [...requests] };
    }).toEqual({ signedIn: true, options: 3, error: [], requests: expect.any(Array) });
    wire.state.empty = true;
    await action('刷新店铺').click();
    const emptyShops = query.getByRole('alert').filter({ hasText: '请联系管理员确认可查询店铺和使用期限。' });
    await expect(emptyShops).toBeVisible();
    await scope.click();
    await expect(emptyShops).toBeVisible();
    await scope.click();
    wire.state.empty = false;
    await action('刷新店铺').click();
    await expect(emptyShops).toHaveCount(0);
    await shop.selectOption('shop-a');
    await expect(shop).toHaveValue('shop-a');
    await searchFor('洁面');
    await expect(answer).toHaveText(`shop-a ${wire.entries[0].answerText}`);
    await expect(answer).toHaveCSS('white-space', 'pre-wrap');
    await expect(byId('deep-thinking-toggle')).toHaveCount(0);
    await expect(byId('report-inaccuracy-button-1')).toHaveCount(0);
    await expect.poll(() => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(w => w.webContents.getURL().includes('role=query'))!.getBounds().height)).toBeGreaterThan(150);
    if (screenshot) await query.screenshot({ path: screenshot });
    await expect(queryShell).toHaveAttribute('data-layout-ready', 'true');
    await expect(copyButton).toBeVisible();
    const clipboardDigest = () => app!.evaluate(({ clipboard }) =>
      process.getBuiltinModule('node:crypto')!.createHash('sha256').update(clipboard.readText()).digest('hex'));
    const clipboardBeforeContact = await clipboardDigest();
    const windowsBeforeContact = app.windows().length;
    await expectContactLabel();
    await expect(contactSteps).toBeHidden();
    await action('复制话术').last().focus();
    await query.keyboard.press('Tab');
    await expect(contact).toBeFocused();
    await query.keyboard.press('Enter');
    await expect(contactSteps).toBeVisible();
    await expect(contact).toBeFocused();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    await capture('results-contact');
    expect(app.windows()).toHaveLength(windowsBeforeContact);
    expect(await clipboardDigest()).toBe(clipboardBeforeContact);
    await expect(firstCard.getByText('风险提示：单独风险说明')).toBeVisible();
    await expect(firstCard.locator('kbd')).toHaveCount(0);
    await byId('result-pane').press('1');
    await expect(byId('toast')).toHaveCount(0);
    console.info('FAQ_BEFORE_COPY_MAIN', await queryDiagnostics(app, true));
    try {
      await copyButton.click();
    } catch (error) {
      console.info('FAQ_COPY_RENDERER_FAILURE', await query.evaluate(() => {
        const shell = document.querySelector('[data-testid=query-shell]');
        const copy = document.querySelector('[data-testid=copy-button-1]');
        return { phase: shell?.getAttribute('data-phase'), layoutReady: shell?.getAttribute('data-layout-ready'),
          parked: shell?.getAttribute('data-parked'), opening: shell?.getAttribute('data-opening'),
          closing: shell?.getAttribute('data-closing'), copyPresent: Boolean(copy), focused: document.hasFocus() };
      }));
      throw error;
    }
    await expect(byId('toast')).toContainText('已复制');
    await expect(contact).toHaveCount(0);
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(`shop-a ${wire.entries[0].answerText}`);
    // Follow the completed-copy collapse before starting the next independent query.
    await reopen();
    await expect(queryShell).toHaveAttribute('data-parked', 'false');
    await waitForFocusedWindow(app, 'query');
    await scope.click();
    await expect(shop).toBeVisible();
    await question.fill('如何洁面');
    await shop.selectOption('shop-b'); await expect(shop).toHaveValue('shop-b');
    wire.state.ttl = 2000;
    await search.click();
    await expect(answer).toContainText('shop-b');
    await expect(contact).toBeVisible();
    await expect(contactSteps).toBeHidden();
    await expect(answer).toHaveCount(0, { timeout: 6000 });
    await expect(errorState).toContainText('资格已失效');
    await expect(contact).toHaveCount(0);
    wire.state.ttl = 60_000; wire.state.revoked = true;
    await search.click();
    const refreshShops = errorState.getByRole('button', { name: '刷新店铺' });
    await expect(refreshShops).toBeVisible();
    wire.state.revoked = false;
    const beforeRefresh = requests.length;
    await refreshShops.click();
    await expect.poll(() => requests.slice(beforeRefresh)).toContain('/v1/intake/authorization');
    await expect(search).toBeEnabled();
    expect(requests.slice(beforeRefresh)).not.toContain('/v1/intake/entitlements');
    await expect(question).toHaveValue('如何洁面');
    await search.click();
    await expect(answer).toContainText('shop-b');
    await searchFor('zzzz');
    await expectNoAnswer();
    await expect(contact).toHaveAccessibleName('联系话术师');
    await contact.click();
    await expect(contactSteps).toBeVisible();
    await searchFor('麒麟');
    await expectNoAnswer();
    await expect(contact).toBeVisible();
    await expect(contactSteps).toBeHidden();
    wire.state.release = 'release-filtered';
    wire.entries.push({...wire.entries[0],businessEntryId:'selected',title:'麒麟',answerText:'仅用于特选验证',
      questions: registered('selected-question', '麒麟'),
      productRefs:[{id:'product',displayVersion:1}],scenarioRefs:[{id:'scenario',displayVersion:1}]});
    const beforeFilters = (await queryShell.boundingBox())!.height;
    await summary('商品').click();
    await expect.poll(async () => (await queryShell.boundingBox())!.height).toBeGreaterThan(beforeFilters);
    await query.getByRole('checkbox', {name:'合成洁面产品'}).check();
    await summary('场景').click();
    const scenario = query.getByRole('checkbox', {name:'合成晨间场景'});
    await scenario.focus(); await scenario.press('Space');
    await expect(scenario).toBeChecked();
    await expect(errorState).toHaveCount(0);
    await expect(queryShell).toHaveAttribute('data-layout-ready','true');
    await expect(question).toHaveValue('麒麟');
    await expect(answer).toHaveCount(0);
    await search.click();
    await expect(answer).toContainText('仅用于特选验证');
    const capsule = await query.locator('.query-capsule').boundingBox();
    const filter = await filters.boundingBox();
    expect(capsule!.height).toBe(88); expect(filter!.y).toBeGreaterThanOrEqual(capsule!.y+capsule!.height);
    if (screenshot) await query.screenshot({ path: screenshot });
    await scope.click();
    await expect(scope).toHaveAttribute('aria-expanded', 'false');
    const resize = query.getByRole('separator', { name: '调整查询窗宽度', exact: true });
    for (let width = 576; width >= 360; width -= 24) {
      await resize.press('Shift+ArrowLeft');
      await expect(resize).toHaveAttribute('aria-valuenow', String(width));
    }
    const queryWindow = await app.browserWindow(query);
    const originalBounds = await queryWindow.evaluate(window => window.getBounds());
    await queryWindow.evaluate((window, bounds) => window.setBounds({ ...bounds, height: 240 }), originalBounds);
    await expect.poll(() => query.evaluate(() => [innerWidth, innerHeight])).toEqual([360, 240]);
    const labels = ['shop-b', '+2'].map(text => scope.getByText(text, { exact: true }));
    for (const label of labels) await expect(label).toBeInViewport({ ratio: 1 });
    for (const label of labels) expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await capture('scope-360x240');
    await queryWindow.evaluate((window, bounds) => window.setBounds(bounds), originalBounds);
    await scope.click();
    await expect(filters.locator('summary').getByText('合成洁面产品', { exact: true })).toBeVisible();
    await expect(filters.locator('summary').getByText('合成晨间场景', { exact: true })).toBeVisible();
    const productDetails = query.locator('details').filter({has:summary('商品')});
    if (await productDetails.getAttribute('open') === null) await productDetails.locator('summary').click();
    await query.getByRole('button',{name:'清除商品'}).click();
    await expect(answer).toHaveCount(0);
    await scope.click();
    await search.click();
    await expectOnlyAnswer('shop-b 仅用于特选验证');
    await searchFor('洁面');
    await expectNoAnswer();
    await expect(action('清除话术筛选')).toHaveCount(0);
    await openContact();
    await expect(noHit.getByRole('link')).toHaveCount(0);
    await capture('manual-feishu');
    await query.getByRole('button', { name: '修改问句' }).click();
    await expect(question).toBeFocused();
    expect(await question.evaluate(input => ({
      start: input instanceof HTMLInputElement ? input.selectionStart : null,
      end: input instanceof HTMLInputElement ? input.selectionEnd : null,
    }))).toEqual({ start: 0, end: '洁面'.length });
    await expectNoAnswer();

    wire.entries.pop();
    wire.state.release = 'release-unlinked';
    const beforeEmpty = requests.length;
    await search.click();
    const clear = action('清除话术筛选');
    await expect(clear).toBeInViewport({ ratio: 1 });
    await expect(noHit).toContainText('当前查询范围内没有可用话术');
    await expect(action('修改问句')).toHaveCount(0);
    await expect(copyButton).toHaveCount(0);
    await expect(contact).toBeVisible();
    await capture('empty-scope');
    await clear.focus();
    await clear.press('Enter');
    await expect(shop).toHaveValue('shop-b');
    await expect(shop).toBeEnabled();
    await expect(question).toHaveValue('洁面');
    await expect(noHit).toHaveCount(0);
    await expect(answer).toHaveCount(0);
    await expect(summary('场景')).toContainText('全部');
    const reads = () => requests.slice(beforeEmpty).filter(p => p === '/v1/intake/entitlements');
    expect(reads()).toHaveLength(1);
    await expect(question).toBeFocused();
    await query.keyboard.press('Enter');
    await expect(answer).toHaveText(`shop-b ${wire.entries[0].answerText}`);
    expect(reads()).toHaveLength(2);
    await scope.click();

    const ordinary = { ...wire.entries[0], title: 'V8 本体清洗', answerText: '普通款请用干布擦拭。', questions: [] };
    const waterproof = { ...ordinary, businessEntryId: 'variant', title: 'V8R 本体清洗', answerText: '增强款可用清水冲洗。' };
    wire.entries.splice(0, wire.entries.length, ordinary, waterproof);
    await searchFor('不是 V8 的防水版 V8R，我想清洗普通 V8 本体');
    await expectOnlyAnswer(`shop-b ${ordinary.answerText}`);
    await searchFor('V8 和 V8R 的清洗步骤相同吗？');
    await expectNoAnswer();

    const refund = {
      ...wire.entries[0], title: '未拆封商品退款', answerText: '请核对订单。\n本条仅适用于未拆封商品。',
      questions: registered('sealed-refund-question', '未拆封商品如何退款'),
      applicabilityNote: '仅适用于未拆封商品',
    };
    wire.entries.splice(0, wire.entries.length, refund);
    await searchFor('未拆封商品退款');
    const publishedRefund = `shop-b ${refund.answerText}`;
    await expect(answer).toHaveText(publishedRefund);

    const plain = { ...refund, applicabilityNote: '', questions: [] };
    const addressChange = {
      ...plain, businessEntryId: 'synthetic-address', title: '怎么更换收货地址',
      answerText: '请提供更改后的地址。已经发货的包裹需要联系物流更换。',
    };
    const exchange = {
      ...plain, businessEntryId: 'synthetic-exchange', title: '换货和补寄',
      answerText: '客服核对包裹的信息后安排换货。',
    };
    wire.entries.push(addressChange, exchange);
    const unrelated = '会议室投影仪的灯泡怎么更换？';
    await question.fill(unrelated);
    await expect(question).toHaveValue(unrelated);
    await search.click();
    await expect(noHit.or(answer)).toBeVisible();
    await expect(answer).toHaveCount(0);
    await expectNoAnswer();
    await openContact();
    await searchFor('收货地址怎么更换？');
    await expect(answer).toHaveText(`shop-b ${addressChange.answerText}`);

    wire.entries.splice(1);
    await searchFor('已拆封，用后不适已就医，要求退款');
    await expectNoAnswer();
    await openContact();
    await capture('opened-refund');

    for (const wording of [
      '我想要退款，医院也去了，我的脸出问题了',
      '我不确定商品是否拆封，想退款',
      '商品已拆封，可能还没打开，想退款',
    ]) {
      await searchFor(wording);
      await expectOnlyAnswer(publishedRefund);
      await expect(query.getByText('适用说明：仅适用于未拆封商品')).toBeVisible();
      await expectContactLabel();
      await openContact();
    }

    const shipping = {
      ...plain, businessEntryId: 'shipping', title: '预计发货时间', answerText: '查看预计寄出日期。',
      questions: registered('shipping-question', '何时发货'),
    };
    wire.entries.push(shipping);
    const weakMatchWording = '商品已拆封，想退货';
    await question.fill(weakMatchWording);
    await expect(firstCard).toHaveCount(0);
    await search.click();
    await expect(noHit.or(firstCard)).toBeVisible();
    const weakMatchTitles = await byId('result-list').locator('strong').allTextContents();
    expect(weakMatchTitles).toEqual([]);
    await expectNoAnswer();
    await openContact();
    const returns = {
      ...shipping, businessEntryId: 'returns', title: '退货', answerText: '请登记。\n核对编号后交售后。',
      questions: registered('returns-question', '退货'),
    };
    wire.entries.push(returns);
    await search.click();
    await expectOnlyAnswer(`shop-b ${returns.answerText}`);
    wire.entries.splice(1);

    const openedRefund = {
      ...refund, businessEntryId: 'opened-refund', title: '已拆封商品退款登记',
      answerText: '请登记退款问题后交售后核对。', applicabilityNote: '仅适用于已拆封商品',
      questions: registered('opened-refund-question', '已拆封商品退款'),
    };
    wire.entries.push(openedRefund);
    await searchFor('已拆封，用后不适已就医，要求退款');
    await expectOnlyAnswer(`shop-b ${openedRefund.answerText}`);
    await searchFor('未拆封商品退款');
    await expectOnlyAnswer(publishedRefund);
    await copyButton.click();
    await expect.poll(() => app!.evaluate(({ clipboard }, expected) => clipboard.readText() === expected, publishedRefund)).toBe(true);
    await reopen();
    const fox = app.windows().find(w => w.url().includes('role=fox'))!;
    expect(await fox.evaluate(() => window.customerAgent!.intakeQuery!.access())).toMatchObject({ code: 'FORBIDDEN' });
    expect(await query.evaluate(() => window.customerAgent!.intakeQuery!.selectShop({ shopId: 'other-shop' }))).toMatchObject({ code: 'NO_GRANT' });
    expect(await query.evaluate(() => window.customerAgent!.copyText('forged'))).toMatchObject({ ok: false });
    expect(await query.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(w => w.url().includes('role=dashboard'))).toBe(true);
    const dashboard = app.windows().find(w => w.url().includes('role=dashboard'))!;
    await expect(dashboard.getByRole('tab', { name: '本机草稿' })).toHaveCount(0);
    await expect(dashboard.getByRole('button', { name: '保存' })).toHaveCount(0);
    await expect(dashboard.getByRole('button', { name: '冻结本次抽样' })).toHaveCount(0);
    const nativeMenu = await app.evaluate(({ app: nativeApp, Menu, BrowserWindow }) => {
      nativeApp.emit('activate');
      return { labels: Menu.getApplicationMenu()?.getMenuItemById('customer-agent-menu')?.submenu?.items.map(i => i.label),
        dashboardCount: BrowserWindow.getAllWindows().filter(w => w.webContents.getURL().includes('role=dashboard')).length };
    });
    expect(nativeMenu.labels).toContain('打开运营工作台'); expect(nativeMenu.dashboardCount).toBe(1);

    expect(await query.evaluate(() => ({ node: typeof window.require, process: typeof window.process }))).toEqual({ node: 'undefined', process: 'undefined' });
    expect(requests.some(p => p.startsWith('/v1/announce') || p === '/v1/search')).toBe(false);
    await query.evaluate(() => window.customerAgent!.product!.logout());
    await expect(shop).toHaveCount(0);
    await expect(scope).toBeDisabled();
  } catch (error) {
    if (app) console.info('FAQ_FAILURE_MAIN', await queryDiagnostics(app, false));
    throw error;
  } finally {
    try { if (app) await closeOwnedElectron(app); }
    finally {
      api.closeAllConnections(); identity.closeAllConnections();
      await Promise.all([new Promise<void>(r => api.close(() => r())), new Promise<void>(r => identity.close(() => r()))]);
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
