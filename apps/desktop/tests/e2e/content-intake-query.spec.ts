import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { intakeQueryData } from '../fixtures/intake-query-data';
import { waitForFocusedWindow } from '../support/electron-focus';
import { closeOwnedElectron } from '../support/owned-electron';

/** Actual Electron / preload / Main / HTTP / clipboard. The loopback service is
 * a contract wire double; actual PostgreSQL publication has separate evidence. */
test('FAQ Query searches, guides manual Feishu contact, copies, expires, recovers and isolates other windows', async () => {
  const wire = intakeQueryData(), token = 's'.repeat(43), requests: string[] = [];
  for (const [kind, displayName] of [['product','合成洁面产品'],['scenario','合成晨间场景']] as const) wire.vocabulary.push({
    id:kind,kind,displayName,displayVersion:1,meaningDigest:'a'.repeat(64),active:true,
    scope:{tenantId:'tenant',appId:'app',brandId:'brand',shopId:null,domain:'product',sourceId:null},
  });
  wire.entries.push({...wire.entries[0],businessEntryId:'selected',title:'麒麟',answerText:'仅用于特选验证',
    questions:[{id:'selected-question',version:1,text:'麒麟',active:true}],
    productRefs:[{id:'product',displayVersion:1}],scenarioRefs:[{id:'scenario',displayVersion:1}]});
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
  const listen = (server: typeof api) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  apiOrigin = await listen(api); identityOrigin = await listen(identity);
  const directory = mkdtempSync(path.join(tmpdir(), 'intake-query-native-'));
  let app: ElectronApplication | undefined;
  try {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    app = await electron.launch({ cwd: root, args: [`--user-data-dir=${directory}`, 'out/main/index.js', '--demo-e2e'], env: {
      ...process.env, DEMO_E2E: '1', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: apiOrigin,
      CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: identityOrigin, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2',
    } });
    await expect.poll(() => app!.windows().some(w => w.url().includes('role=query'))).toBe(true);
    const query = app.windows().find(w => w.url().includes('role=query'))!;
    await query.waitForFunction(() => Boolean(window.customerAgent?.intakeQuery));
    await app.evaluate(({ app: electronApp }) => electronApp.focus({ steal: true }));
    await query.evaluate(() => window.customerAgent!.openSearch());
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
    await waitForFocusedWindow(app, 'query');
    const question = query.getByTestId('question-input');
    const contact = query.locator('summary').filter({ hasText: /联系话术师$/ });
    const contactSteps = query.getByText('打开飞书，进入客服飞书群，联系值班话术师。', { exact: true });
    await expect(contact).toHaveCount(0);
    await question.fill('洁面');
    const loginWindowOpened = app.waitForEvent('window', { timeout: 8000 });
    await query.getByTestId('search-button').click();
    const login = await loginWindowOpened;
    await expect.poll(() => login.url()).toContain('role=login');
    await login.getByRole('button', { name: '飞书登录' }).click();
    await expect(query.getByTestId('session-notice-success')).toContainText('登录成功');
    await expect(question).toHaveValue('洁面');
    await expect(question).toBeFocused();
    await expect.poll(() => requests.includes('/v1/intake/sources')).toBe(true);
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-phase', 'SEARCH_INPUT');
    await expect(query.getByTestId('intake-query-filters')).toHaveCount(0);
    expect(requests.filter(path => path === '/v1/auth/login-requests')).toHaveLength(1);
    expect(requests).not.toContain('/v1/intake/entitlements');
    await expect(query.getByTestId('search-button')).toBeEnabled();
    await question.press('Enter');
    const shop = query.getByRole('combobox', { name: '当前店铺' });
    await expect.poll(async () => {
      const status = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
      return { signedIn: status.ok && status.signedIn, options: await shop.locator('option').count(), error: await query.locator('[role=alert]').allTextContents(), requests: [...requests] };
    }).toEqual({ signedIn: true, options: 3, error: [], requests: expect.any(Array) });
    wire.state.empty = true;
    await query.getByRole('button', { name: '刷新店铺', exact: true }).click();
    const emptyShops = query.getByRole('alert').filter({ hasText: '请联系管理员确认可查询店铺和使用期限。' });
    await expect(emptyShops).toBeVisible();
    await query.getByRole('button', { name: '查询范围', exact: true }).click();
    await expect(emptyShops).toBeVisible();
    await query.getByRole('button', { name: '查询范围', exact: true }).click();
    wire.state.empty = false;
    await query.getByRole('button', { name: '刷新店铺', exact: true }).click();
    await expect(emptyShops).toHaveCount(0);
    await shop.selectOption('shop-a');
    await expect(shop).toHaveValue('shop-a');
    await query.getByTestId('question-input').fill('洁面');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toHaveText(`shop-a ${wire.entries[0].answerText}`);
    await expect(query.getByTestId('answer-text-1')).toHaveCSS('white-space', 'pre-wrap');
    await expect(query.getByTestId('deep-thinking-toggle')).toHaveCount(0);
    await expect(query.getByTestId('report-inaccuracy-button-1')).toHaveCount(0);
    await expect.poll(() => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(w => w.webContents.getURL().includes('role=query'))!.getBounds().height)).toBeGreaterThan(150);
    if (process.env.INTAKE_QUERY_SCREENSHOT) await query.screenshot({ path: process.env.INTAKE_QUERY_SCREENSHOT });
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-layout-ready', 'true');
    await expect(query.getByTestId('copy-button-1')).toBeVisible();
    const clipboardDigest = () => app!.evaluate(({ clipboard }) =>
      process.getBuiltinModule('node:crypto')!.createHash('sha256').update(clipboard.readText()).digest('hex'));
    const clipboardBeforeContact = await clipboardDigest();
    const windowsBeforeContact = app.windows().length;
    await expect(contact).toHaveAccessibleName('以上话术都不适用？联系话术师');
    await expect(contactSteps).toBeHidden();
    await query.getByRole('button', { name: '复制话术', exact: true }).last().focus();
    await query.keyboard.press('Tab');
    await expect(contact).toBeFocused();
    await query.keyboard.press('Enter');
    await expect(contactSteps).toBeVisible();
    await expect(contact).toBeFocused();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    await query.screenshot({ path: test.info().outputPath('faq-results-contact.png') });
    expect(app.windows()).toHaveLength(windowsBeforeContact);
    expect(await clipboardDigest()).toBe(clipboardBeforeContact);
    const riskyFaq = query.getByTestId('script-card-1');
    await expect(riskyFaq.getByText('风险提示：单独风险说明')).toBeVisible();
    await expect(riskyFaq.locator('kbd')).toHaveCount(0);
    await query.getByTestId('result-pane').press('1');
    await expect(query.getByTestId('toast')).toHaveCount(0);
    const mainBeforeCopy = await app.evaluate(({ BrowserWindow }) => {
      const harness: unknown = Reflect.get(globalThis, '__demoTest');
      if (!harness || typeof harness !== 'object') throw new Error('Missing overlay harness');
      const snapshot = Reflect.get(harness, 'getOverlaySnapshot');
      const layout = Reflect.get(harness, 'queryLayoutDebug');
      if (typeof snapshot !== 'function' || typeof layout !== 'function') throw new Error('Missing overlay diagnostics');
      const win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('role=query'));
      return { snapshot: snapshot(), layout: layout(), focused: win?.isFocused(), bounds: win?.getBounds() };
    });
    console.info('FAQ_BEFORE_COPY_MAIN', JSON.stringify(mainBeforeCopy));
    try {
      await query.getByTestId('copy-button-1').click();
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
    await expect(query.getByTestId('toast')).toContainText('已复制');
    await expect(contact).toHaveCount(0);
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(`shop-a ${wire.entries[0].answerText}`);
    // Follow the completed-copy collapse before starting the next independent query.
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'true');
    await query.evaluate(() => window.customerAgent!.openSearch());
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
    await waitForFocusedWindow(app, 'query');
    await query.getByRole('button', { name: '查询范围', exact: true }).click();
    await expect(shop).toBeVisible();
    await query.getByTestId('question-input').fill('如何洁面');
    await shop.selectOption('shop-b'); await expect(shop).toHaveValue('shop-b');
    wire.state.ttl = 2000;
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toContainText('shop-b');
    await expect(contact).toBeVisible();
    await expect(contactSteps).toBeHidden();
    await expect(query.getByTestId('answer-text-1')).toHaveCount(0, { timeout: 6000 });
    await expect(query.getByTestId('error-state')).toContainText('资格已失效');
    await expect(contact).toHaveCount(0);
    wire.state.ttl = 60_000; wire.state.revoked = true;
    await query.getByTestId('search-button').click();
    const refreshShops = query.getByTestId('error-state').getByRole('button', { name: '刷新店铺' });
    await expect(refreshShops).toBeVisible();
    wire.state.revoked = false;
    const beforeRefresh = requests.length;
    await refreshShops.click();
    await expect.poll(() => requests.slice(beforeRefresh)).toContain('/v1/intake/authorization');
    await expect(query.getByTestId('search-button')).toBeEnabled();
    expect(requests.slice(beforeRefresh)).not.toContain('/v1/intake/entitlements');
    await expect(question).toHaveValue('如何洁面');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toContainText('shop-b');
    await query.getByTestId('question-input').fill('zzzz'); await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await expect(contact).toHaveAccessibleName('联系话术师');
    await contact.click();
    await expect(contactSteps).toBeVisible();
    await query.getByTestId('question-input').fill('麒麟');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await expect(contact).toBeVisible();
    await expect(contactSteps).toBeHidden();
    const beforeFilters = (await query.getByTestId('query-shell').boundingBox())!.height;
    await query.locator('summary').filter({hasText:'商品'}).click();
    await expect.poll(async () => (await query.getByTestId('query-shell').boundingBox())!.height).toBeGreaterThan(beforeFilters);
    await query.getByRole('checkbox', {name:'合成洁面产品'}).check();
    await query.locator('summary').filter({hasText:'场景'}).click();
    const scenario = query.getByRole('checkbox', {name:'合成晨间场景'});
    await scenario.focus(); await scenario.press('Space');
    await expect(scenario).toBeChecked();
    await expect(query.getByTestId('error-state')).toHaveCount(0);
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-layout-ready','true');
    await expect(query.getByTestId('question-input')).toHaveValue('麒麟');
    await expect(query.getByTestId('answer-text-1')).toHaveCount(0);
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toContainText('仅用于特选验证');
    const capsule = await query.locator('.query-capsule').boundingBox();
    const filter = await query.getByTestId('intake-query-filters').boundingBox();
    expect(capsule!.height).toBe(88); expect(filter!.y).toBeGreaterThanOrEqual(capsule!.y+capsule!.height);
    if (process.env.INTAKE_QUERY_SCREENSHOT) await query.screenshot({path:process.env.INTAKE_QUERY_SCREENSHOT});
    const scope = query.getByRole('button', { name: '查询范围', exact: true });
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
    const scopeShop = scope.getByText('shop-b', { exact: true });
    const scopeCount = scope.getByText('+2', { exact: true });
    await expect(scopeShop).toBeInViewport({ ratio: 1 });
    await expect(scopeCount).toBeInViewport({ ratio: 1 });
    expect(await scopeShop.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await scopeCount.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await query.screenshot({ path: test.info().outputPath('faq-scope-360x240.png') });
    await queryWindow.evaluate((window, bounds) => window.setBounds(bounds), originalBounds);
    await scope.click();
    await expect(query.getByTestId('intake-query-filters').locator('summary').getByText('合成洁面产品', { exact: true })).toBeVisible();
    await expect(query.getByTestId('intake-query-filters').locator('summary').getByText('合成晨间场景', { exact: true })).toBeVisible();
    const productDetails = query.locator('details').filter({has:query.locator('summary').filter({hasText:'商品'})});
    if (await productDetails.getAttribute('open') === null) await productDetails.locator('summary').click();
    await query.getByRole('button',{name:'清除商品'}).click();
    await expect(query.getByTestId('answer-text-1')).toHaveCount(0);
    await scope.click();
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await contact.click();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    await expect(query.getByTestId('no-hit').getByRole('link')).toHaveCount(0);
    await query.screenshot({ path: test.info().outputPath('faq-manual-feishu.png') });
    await query.getByRole('button', { name: '修改问句' }).click();
    await expect(question).toBeFocused();
    expect(await question.evaluate(input => ({
      start: input instanceof HTMLInputElement ? input.selectionStart : null,
      end: input instanceof HTMLInputElement ? input.selectionEnd : null,
    }))).toEqual({ start: 0, end: '麒麟'.length });
    await expect(query.getByTestId('no-hit')).toBeVisible();

    const refund = {
      ...wire.entries[0], title: '未拆封商品退款', answerText: '请核对订单。\n本条仅适用于未拆封商品。',
      questions: [{ id: 'sealed-refund-question', version: 1, text: '未拆封商品如何退款', active: true }],
      applicabilityNote: '仅适用于未拆封商品',
    };
    wire.entries.splice(0, wire.entries.length, refund);
    await question.fill('未拆封商品退款');
    await query.getByTestId('search-button').click();
    const publishedRefund = `shop-b ${refund.answerText}`;
    await expect(query.getByTestId('answer-text-1')).toHaveText(publishedRefund);

    const addressChange = {
      ...refund, businessEntryId: 'synthetic-address', title: '怎么更换收货地址',
      applicabilityNote: '', questions: [],
      answerText: '请提供更改后的地址。已经发货的包裹需要联系物流更换。',
    };
    const exchange = {
      ...refund, businessEntryId: 'synthetic-exchange', title: '换货和补寄',
      applicabilityNote: '', questions: [],
      answerText: '客服核对包裹的信息后安排换货。',
    };
    wire.entries.push(addressChange, exchange);
    await question.fill('会议室投影仪的灯泡怎么更换？');
    await expect(question).toHaveValue('会议室投影仪的灯泡怎么更换？');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit').or(query.getByTestId('answer-text-1'))).toBeVisible();
    await expect(query.getByTestId('answer-text-1')).toHaveCount(0);
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await expect(query.getByTestId('copy-button-1')).toHaveCount(0);
    await contact.click();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    await question.fill('收货地址怎么更换？');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toHaveText(`shop-b ${addressChange.answerText}`);

    wire.entries.splice(1);
    await question.fill('已拆封，用后不适已就医，要求退款');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await expect(query.getByTestId('copy-button-1')).toHaveCount(0);
    await contact.click();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    await query.screenshot({ path: test.info().outputPath('faq-opened-refund.png') });

    for (const wording of [
      '我想要退款，医院也去了，我的脸出问题了',
      '我不确定商品是否拆封，想退款',
      '商品已拆封，可能还没打开，想退款',
    ]) {
      await question.fill(wording);
      await query.getByTestId('search-button').click();
      await expect(query.getByTestId('answer-text-1')).toHaveText(publishedRefund);
      await expect(query.getByTestId('answer-text-2')).toHaveCount(0);
      await expect(query.getByText('适用说明：仅适用于未拆封商品')).toBeVisible();
      await expect(contact).toHaveAccessibleName('以上话术都不适用？联系话术师');
      await contact.click();
      await expect(contactSteps).toBeInViewport({ ratio: 1 });
    }

    const shipping = {
      ...refund, businessEntryId: 'shipping', title: '预计发货时间', answerText: '查看预计寄出日期。',
      applicabilityNote: '', questions: [{ id: 'shipping-question', version: 1, text: '何时发货', active: true }],
    };
    wire.entries.push(shipping);
    const weakMatchWording = '商品已拆封，想退货';
    await question.fill(weakMatchWording);
    await expect(query.getByTestId('script-card-1')).toHaveCount(0);
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('no-hit').or(query.getByTestId('script-card-1'))).toBeVisible();
    const weakMatchTitles = await query.getByTestId('result-list').locator('strong').allTextContents();
    expect(weakMatchTitles).toEqual([]);
    await expect(query.getByTestId('no-hit')).toBeVisible();
    await contact.click();
    await expect(contactSteps).toBeInViewport({ ratio: 1 });
    const returns = {
      ...shipping, businessEntryId: 'returns', title: '退货', answerText: '请登记。\n核对编号后交售后。',
      questions: [{ id: 'returns-question', version: 1, text: '退货', active: true }],
    };
    wire.entries.push(returns);
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toHaveText(`shop-b ${returns.answerText}`);
    await expect(query.getByTestId('answer-text-2')).toHaveCount(0);
    wire.entries.splice(1);

    const openedRefund = {
      ...refund, businessEntryId: 'opened-refund', title: '已拆封商品退款登记',
      answerText: '请登记退款问题后交售后核对。', applicabilityNote: '仅适用于已拆封商品',
      questions: [{ id: 'opened-refund-question', version: 1, text: '已拆封商品退款', active: true }],
    };
    wire.entries.push(openedRefund);
    await question.fill('已拆封，用后不适已就医，要求退款');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toHaveText(`shop-b ${openedRefund.answerText}`);
    await expect(query.getByTestId('answer-text-2')).toHaveCount(0);
    await question.fill('未拆封商品退款');
    await query.getByTestId('search-button').click();
    await expect(query.getByTestId('answer-text-1')).toHaveText(publishedRefund);
    await expect(query.getByTestId('answer-text-2')).toHaveCount(0);
    await query.getByTestId('copy-button-1').click();
    await expect.poll(() => app!.evaluate(({ clipboard }, expected) => clipboard.readText() === expected, publishedRefund)).toBe(true);
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'true');
    await query.evaluate(() => window.customerAgent!.openSearch());
    await expect(query.getByTestId('query-shell')).toHaveAttribute('data-opening', 'false');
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
    await expect(query.getByRole('button', { name: '查询范围', exact: true })).toBeDisabled();
  } catch (error) {
    if (app) {
      console.info('FAQ_FAILURE_MAIN', await app.evaluate(({ BrowserWindow }) => {
        const harness: unknown = Reflect.get(globalThis, '__demoTest');
        const snapshot = harness && typeof harness === 'object' ? Reflect.get(harness, 'getOverlaySnapshot') : null;
        const win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('role=query'));
        return { snapshot: typeof snapshot === 'function' ? snapshot() : null,
          visible: win?.isVisible(), focused: win?.isFocused(), bounds: win?.getBounds() };
      }));
    }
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
