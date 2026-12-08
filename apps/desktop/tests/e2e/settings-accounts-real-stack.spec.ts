import { createServer } from 'node:net';
import { createIdentityProvider } from '../../../../scripts/synthetic-stack/identity-provider.ts';
import { createPasswordIdentityServer } from '../../../../scripts/synthetic-stack/password-identity-server.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type ElectronApplication, type Locator } from '@playwright/test';
import { closeOwnedElectron } from '../support/owned-electron';
import { launchIntakeElectron } from '../support/intake-electron';

async function openLogin(app: ElectronApplication) {
  await expect.poll(() => app.windows().some(window => window.url().includes('role=query'))).toBe(true);
  const query = app.windows().find(window => window.url().includes('role=query'))!;
  await query.waitForFunction(() => Boolean(window.customerAgent?.product));
  await app.evaluate(({ app }) => app.focus({ steal: true }));
  await query.evaluate(() => window.customerAgent!.openSearch());
  await expect(query.getByTestId('query-shell')).toHaveAttribute('data-parked', 'false');
  await query.getByRole('button', { name: '登录', exact: true }).click();
  await expect.poll(() => app.windows().some(window => window.url().includes('role=login'))).toBe(true);
  return { query, login: app.windows().find(window => window.url().includes('role=login'))! };
}

async function fillBatchAccount(dialog: Locator, index: number, displayName: string, username: string) {
  const row = dialog.getByRole('group', { name: `第 ${index} 行`, exact: true });
  await row.getByLabel('姓名', { exact: true }).fill(displayName);
  await row.getByLabel('登录名', { exact: true }).fill(username);
  await row.getByLabel('密码', { exact: true }).fill(`synthetic-password-${username}`);
}

test('review-only administrator manages accounts from Settings without grant controls', async () => {
  test.skip(process.env.CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E !== '1', 'Explicit PG15/Electron synthetic gate');
  test.setTimeout(300_000);
  const directory = mkdtempSync(path.join(tmpdir(), 'settings-accounts-electron-'));
  const userData = path.join(directory, 'user');
  mkdirSync(userData);
  const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
  const evidence = test.info().outputPath('settings-accounts');
  mkdirSync(evidence, { recursive: true });
  let app: ElectronApplication | undefined;
  let closeHost: (() => Promise<void>) | undefined;
  let closeIdentity: (() => Promise<void>) | undefined;
  try {
    const { createIntakeSyntheticHost } = await import('../../../api/tests/support/intake-synthetic-host.ts');
    const host = await createIntakeSyntheticHost({ prepareCandidate: false, profile: 'purpose-runtime' });
    closeHost = () => host.close();
    host.selectIdentity('roster-review-only');
    app = await launchIntakeElectron({
      desktopRoot,
      userDataDirectory: userData,
      apiOrigin: host.apiOrigin,
      identityOrigin: host.identityOrigin,
      evidenceDirectory: evidence,
    });
    const { query, login } = await openLogin(app);
    await login.getByRole('button', { name: '飞书登录' }).click();
    await expect.poll(async () => {
      const status = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
      return status.ok && status.signedIn;
    }).toBe(true);

    expect(await query.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=dashboard'))).toBe(true);
    const dashboard = app.windows().find(window => window.url().includes('role=dashboard'))!;
    await expect(dashboard.getByTestId('nav-settings')).toBeVisible();
    await dashboard.getByTestId('nav-settings').click();
    await expect(dashboard.getByRole('tab', { name: '账号', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(dashboard.getByRole('tab', { name: '权限', exact: true })).toHaveCount(0);
    await expect(dashboard.getByRole('button', { name: '新增授权', exact: true })).toHaveCount(0);
    const table = dashboard.getByRole('table', { name: '账号', exact: true });
    await expect(table).toBeVisible();

    const accountFile = host.seatPasswordAccountsFile;
    const openBatch = dashboard.getByRole('button', { name: '批量建号', exact: true });
    const batch = dashboard.getByRole('dialog', { name: '批量建号', exact: true });
    const addRow = batch.getByRole('button', { name: '添加一行', exact: true });
    const confirmBatch = batch.getByRole('button', { name: '确认建号', exact: true });
    const batchResult = batch.getByRole('list', { name: '逐行结果' });
    await openBatch.click();
    await fillBatchAccount(batch, 1, '合成批量坐席一', 'batch-ui-one');
    await addRow.click();
    await fillBatchAccount(batch, 2, '合成批量坐席二', 'batch-ui-two');
    await confirmBatch.click();
    await expect(batchResult.getByRole('listitem')).toHaveText(['batch-ui-one · 已建号', 'batch-ui-two · 已建号']);
    await dashboard.screenshot({ path: path.join(evidence, 'batch-create.png') });
    await batch.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(batch).toHaveCount(0);
    await expect(table.getByRole('row').filter({ hasText: 'batch-ui-one' })).toContainText('已设置');
    await expect(table.getByRole('row').filter({ hasText: 'batch-ui-two' })).toContainText('已设置');

    await openBatch.click();
    await fillBatchAccount(batch, 1, '合成批量部分写入', 'batch-ui-partial');
    await addRow.click();
    await fillBatchAccount(batch, 2, '合成批量未提交', 'batch-ui-unattempted');
    const validBatchAccounts = readFileSync(accountFile);
    try {
      writeFileSync(accountFile, '{');
      await confirmBatch.click();
      await expect(batchResult.getByRole('listitem').filter({ hasText: 'batch-ui-partial' })).toContainText('密码待确认');
      await expect(batchResult.getByRole('listitem').filter({ hasText: 'batch-ui-unattempted' })).toContainText('未提交');
      await expect(batch.locator('input[type="password"]')).toHaveCount(0);
      await expect(confirmBatch).toHaveCount(0);
      await dashboard.screenshot({ path: path.join(evidence, 'batch-partial.png') });
    } finally {
      writeFileSync(accountFile, validBatchAccounts);
    }
    await batch.getByRole('button', { name: '立即重置密码', exact: true }).click();
    const batchReset = dashboard.getByRole('dialog', { name: '重置密码', exact: true });
    await expect(batchReset.getByLabel('新密码', { exact: true })).toHaveValue('');
    await expect(batchReset).toContainText('batch-ui-partial');
    await batchReset.getByLabel('新密码', { exact: true }).fill('synthetic-batch-reset-password');
    await batchReset.getByRole('button', { name: '确认重置', exact: true }).click();
    await expect(batchReset).toHaveCount(0);
    await expect(table.getByRole('row').filter({ hasText: 'batch-ui-partial' })).toContainText('已设置');
    await expect(table.getByRole('row').filter({ hasText: 'batch-ui-unattempted' })).toHaveCount(0);

    await dashboard.getByRole('button', { name: '新建账号', exact: true }).click();
    const create = dashboard.getByRole('dialog', { name: '新建账号', exact: true });
    await create.getByLabel('姓名', { exact: true }).fill('合成审核账号');
    await create.getByLabel('登录名', { exact: true }).fill('review-seat-ui');
    await create.getByLabel('密码', { exact: true }).fill('short');
    await create.getByRole('button', { name: '保存账号', exact: true }).click();
    await expect(create.getByRole('alert')).toContainText('8 至 256');
    await expect(create.getByLabel('密码', { exact: true })).toHaveValue('short');
    const passwordA = ` ${'a'.repeat(254)} `;
    const passwordB = 'synthetic-reset-password-B';
    await create.getByLabel('密码', { exact: true }).fill(passwordA);
    await create.getByRole('button', { name: '保存账号', exact: true }).click();
    const row = table.getByRole('row').filter({ hasText: 'review-seat-ui' });
    await expect(row).toContainText('使用中');
    await expect(row).toContainText('已设置');

    const recoveryUsername = 'review-seat-recovery';
    const recoveryPassword = 'synthetic-recovered-password';
    const validAccounts = readFileSync(accountFile);
    await dashboard.getByRole('button', { name: '新建账号', exact: true }).click();
    await create.getByLabel('姓名', { exact: true }).fill('合成恢复账号');
    await create.getByLabel('登录名', { exact: true }).fill(recoveryUsername);
    await create.getByLabel('密码', { exact: true }).fill('synthetic-initial-password');
    const recover = create.getByRole('button', { name: '立即重置密码', exact: true });
    try {
      writeFileSync(accountFile, '{');
      await create.getByRole('button', { name: '保存账号', exact: true }).click();
      await expect(create.getByRole('alert')).toContainText('账号已创建');
      await expect(recover).toBeVisible();
      await expect(row).toContainText('暂无法确认');
    } finally {
      writeFileSync(accountFile, validAccounts);
    }
    await recover.click();
    const recovery = dashboard.getByRole('dialog', { name: '重置密码', exact: true });
    await expect(recovery).toContainText(recoveryUsername);
    await recovery.getByLabel('新密码', { exact: true }).fill(recoveryPassword);
    await recovery.getByRole('button', { name: '确认重置', exact: true }).click();
    await expect(recovery).toHaveCount(0);
    await expect(table.getByRole('row').filter({ hasText: recoveryUsername })).toContainText('已设置');

    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('No synthetic identity port');
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const identity = createPasswordIdentityServer({ port: address.port, accountsFile: host.seatPasswordAccountsFile,
      bindingAllowed: async binding => {
        const response = await host.requestAs('roster-review-only', '/v1/intake/seats');
        const body = await response.json() as { seats: { username: string; enabled: boolean }[] };
        return response.ok && body.seats.some(seat => `synthetic_seat_${seat.username}` === binding && seat.enabled);
      } });
    closeIdentity = () => identity.close();
    const passwordOrigin = await identity.listen();
    host.useSeatPasswordIdentity(passwordOrigin);
    const recoveredLogin = await fetch(`${passwordOrigin}/password`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: recoveryUsername, password: recoveryPassword }),
    });
    expect(recoveredLogin.status).toBe(409);
    expect(await recoveredLogin.json()).toEqual({ error: 'password_change_required' });
    let attempt = 0;
    const verifyDesktopLogin = async (password: string, previous?: string, firstPassword?: string) => {
      const seatUserData = path.join(directory, `seat-${++attempt}`);
      mkdirSync(seatUserData);
      const seatApp = await launchIntakeElectron({ desktopRoot, userDataDirectory: seatUserData,
        apiOrigin: host.apiOrigin, identityOrigin: host.identityOrigin, evidenceDirectory: evidence });
      try {
        const { query: seatQuery, login } = await openLogin(seatApp);
        await seatApp.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('role=login'))!.setContentSize(520, 360);
        });
        await login.getByText('账号', { exact: true }).click();
        await login.getByRole('textbox', { name: '登录名' }).fill('review-seat-ui');
        if (previous) {
          await login.getByLabel('密码', { exact: true }).fill(previous);
          await login.getByRole('button', { name: '登录', exact: true }).click();
          await expect(login.getByRole('alert')).toContainText('账号或密码不正确');
          const button = login.getByRole('button', { name: '登录', exact: true });
          await button.scrollIntoViewIfNeeded();
          expect(await button.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= window.innerHeight;
          })).toBe(true);
          await login.screenshot({ path: path.join(evidence, `login-error-${attempt}.png`) });
        }
        await login.getByLabel('密码', { exact: true }).fill(password);
        await login.getByRole('button', { name: '登录', exact: true }).click();
        if (firstPassword) {
          const change = login.getByRole('button', { name: '修改密码并登录' });
          await expect(change).toBeVisible();
          expect(await seatQuery.evaluate(async () => {
            const status = await window.customerAgent!.product!.sessionStatus();
            return status.ok && status.signedIn;
          })).toBe(false);
          await login.getByLabel('临时密码', { exact: true }).fill(password);
          await login.getByLabel('新密码', { exact: true }).fill(firstPassword);
          await login.getByLabel('确认新密码', { exact: true }).fill(firstPassword);
          await change.click();
        }
        await expect.poll(async () => {
          const status = await seatQuery.evaluate(() => window.customerAgent!.product!.sessionStatus());
          return status.ok && status.signedIn;
        }).toBe(true);
        await seatQuery.evaluate(() => window.customerAgent!.product!.logout());
      } finally { await closeOwnedElectron(seatApp); }
    };
    const activatedPassword = 'synthetic-seat-activated';
    await verifyDesktopLogin(passwordA, undefined, activatedPassword);
    await verifyDesktopLogin(activatedPassword, passwordA);
    let previous = activatedPassword;
    for (const password of [passwordA, passwordB, passwordA]) {
      await row.getByRole('button', { name: '重置密码', exact: true }).click();
      const reset = dashboard.getByRole('dialog', { name: '重置密码', exact: true });
      await reset.getByLabel('新密码', { exact: true }).fill(password);
      await reset.getByRole('button', { name: '确认重置', exact: true }).click();
      await expect(reset).toHaveCount(0);
      await verifyDesktopLogin(password, password === previous ? undefined : previous);
      previous = password;
    }

    const resetAfterWriteFailure = 'synthetic-reset-after-write-failure';
    const accountsBeforeFailedReset = readFileSync(accountFile);
    await row.getByRole('button', { name: '重置密码', exact: true }).click();
    const failedReset = dashboard.getByRole('dialog', { name: '重置密码', exact: true });
    await failedReset.getByLabel('新密码', { exact: true }).fill(resetAfterWriteFailure);
    try {
      writeFileSync(accountFile, '{');
      await failedReset.getByRole('button', { name: '确认重置', exact: true }).click();
      await expect(failedReset.getByRole('alert')).toContainText('请重试');
      await expect(failedReset.getByRole('button', { name: '确认重置', exact: true })).toBeEnabled();
    } finally {
      writeFileSync(accountFile, accountsBeforeFailedReset);
    }
    await failedReset.getByRole('button', { name: '确认重置', exact: true }).click();
    await expect(failedReset).toHaveCount(0);
    previous = resetAfterWriteFailure;

    const passwordAfterLostReply = 'synthetic-reset-with-lost-reply';
    const resetPath = '/v1/intake/seats/review-seat-ui/password';
    const resetWrites = async () => (await host.status()).requests.filter(request => request === resetPath).length;
    const writesBeforeLostReply = await resetWrites();
    const wasReplyDropped = host.dropNextSeatResetReply('review-seat-ui');
    await row.getByRole('button', { name: '重置密码', exact: true }).click();
    const lostReset = dashboard.getByRole('dialog', { name: '重置密码', exact: true });
    await lostReset.getByLabel('新密码', { exact: true }).fill(passwordAfterLostReply);
    await lostReset.getByRole('button', { name: '确认重置', exact: true }).click();
    await expect(lostReset.getByRole('alert')).toContainText(/还未确认|暂无法确认/);
    expect(wasReplyDropped()).toBe(true);
    const checkReset = lostReset.getByRole('button', { name: '核对上次重置', exact: true });
    await expect(checkReset).toBeVisible();
    await expect(lostReset.getByLabel('新密码', { exact: true })).toHaveValue('');
    await expect(lostReset.getByRole('button', { name: '确认重置', exact: true })).toBeDisabled();
    await dashboard.screenshot({ path: path.join(evidence, 'lost-reset-reply.png') });
    await checkReset.click();
    await expect(lostReset).toHaveCount(0);
    await expect(dashboard.getByText('上次重置已确认。', { exact: true })).toBeVisible();
    expect(await resetWrites() - writesBeforeLostReply).toBe(1);
    await verifyDesktopLogin(passwordAfterLostReply, previous);

    await row.getByRole('button', { name: '停用', exact: true }).click();
    const disable = dashboard.getByRole('dialog', { name: '停用账号', exact: true });
    await disable.getByRole('button', { name: '确认停用', exact: true }).click();
    await expect(disable).toHaveCount(0);
    await expect(row).toContainText('已停用');

    const seats = await host.requestAs('roster-review-only', '/v1/intake/seats');
    expect(seats.ok).toBe(true);
    expect((await seats.json()).seats).toContainEqual({
      displayName: '合成审核账号', username: 'review-seat-ui', post: '客服', enabled: false,
    });

    const rejected = await fetch(`${passwordOrigin}/password`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'review-seat-ui', password: passwordAfterLostReply }) });
    expect(rejected.status).toBe(401);

    const grantRead = await dashboard.evaluate(() => window.dashboardPermissions!.current());
    expect(grantRead).toMatchObject({ ok: false, message: '没有权限，请找人开通。', view: null });
    const grantCommand = await dashboard.evaluate(() => window.dashboardPermissions!.command({ action: 'refresh' }));
    expect(grantCommand).toMatchObject({ ok: false, message: '没有权限，请找人开通。', view: null });
    const requests = (await host.status()).requests;
    expect(requests).toContain('/v1/access/settings');
    expect(requests).toContain('/v1/intake/seats');
    expect(requests).toContain('/v1/intake/seats/status');
    expect(requests).toContain(`${resetPath}/receipt`);
    expect(requests.some(path => path.startsWith('/v1/intake/sources?'))).toBe(false);
    expect(requests.some(path => path.startsWith('/v1/intake/principals?'))).toBe(false);
    const directoryPage = await host.requestAs('roster-director', '/v1/intake/principals?sourceId=source-a&purpose=contributor');
    expect(directoryPage.status).toBe(200);
    await dashboard.screenshot({ path: path.join(evidence, 'settings-accounts.png') });
    console.info(JSON.stringify({
      status: 'PASS',
      flow: 'review-only-settings-accounts',
      seats: ['list', 'credential-status', 'batch-create', 'batch-partial-stop-and-recovery', 'create', 'partial-create-recovery', 'reset-A-B-A', 'retry-after-failed-reset', 'lost-reset-reply-recovery', 'password-login', 'previous-password-refused', 'disable'],
      grantControls: 'absent',
      screenshots: evidence,
    }));
  } finally {
    try {
      if (app) await closeOwnedElectron(app);
    } finally {
      try {
        await closeIdentity?.();
        await closeHost?.();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
});

test('batch-created seat activates through the default identity provider and recovers a lost password change', async () => {
  test.skip(process.env.CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E !== '1', 'Explicit PG15/Electron synthetic gate');
  test.setTimeout(180_000);
  const directory = mkdtempSync(path.join(tmpdir(), 'seat-self-password-electron-'));
  const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
  const evidenceDirectory = test.info().outputDir;
  const username = 'self-password-seat';
  const temporaryPassword = `synthetic-password-${username}`;
  const oldPassword = ' synthetic-current-password ';
  const newPassword = ' synthetic-new-password ';
  let app: ElectronApplication | undefined;
  let closeHost: (() => Promise<void>) | undefined;
  let closeIdentity: (() => Promise<void>) | undefined;
  try {
    const { createIntakeSyntheticHost } = await import('../../../api/tests/support/intake-synthetic-host.ts');
    const host = await createIntakeSyntheticHost({ prepareCandidate: false, profile: 'purpose-runtime' });
    closeHost = () => host.close();
    const productSignedIn = async (query: Awaited<ReturnType<typeof openLogin>>['query']) => {
      const status = await query.evaluate(() => window.customerAgent!.product!.sessionStatus());
      return status.ok && status.signedIn;
    };
    host.selectIdentity('roster-review-only');
    const adminUserData = path.join(directory, 'admin');
    mkdirSync(adminUserData);
    app = await launchIntakeElectron({ desktopRoot, userDataDirectory: adminUserData,
      apiOrigin: host.apiOrigin, identityOrigin: host.identityOrigin, evidenceDirectory });
    const { query: adminQuery, login: adminLogin } = await openLogin(app);
    await adminLogin.getByRole('button', { name: '飞书登录' }).click();
    await expect.poll(() => productSignedIn(adminQuery)).toBe(true);
    expect(await adminQuery.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=dashboard'))).toBe(true);
    const adminDashboard = app.windows().find(window => window.url().includes('role=dashboard'))!;
    await adminDashboard.getByTestId('nav-settings').click();
    await adminDashboard.getByRole('button', { name: '批量建号', exact: true }).click();
    const batch = adminDashboard.getByRole('dialog', { name: '批量建号', exact: true });
    await fillBatchAccount(batch, 1, '合成自助改密坐席', username);
    await batch.getByRole('button', { name: '确认建号', exact: true }).click();
    await expect(batch.getByRole('listitem')).toHaveText(`${username} · 已建号`);
    await closeOwnedElectron(app);
    app = undefined;
    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('Missing synthetic identity port');
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const identity = createIdentityProvider({ port: address.port, accountsFile: host.seatPasswordAccountsFile,
      bindingAllowed: async binding => binding === `synthetic_seat_${username}` });
    closeIdentity = () => identity.close();
    const passwordOrigin = await identity.listen();
    host.useSeatPasswordIdentity(passwordOrigin);
    const userDataDirectory = path.join(directory, 'initial');
    mkdirSync(userDataDirectory);
    app = await launchIntakeElectron({ desktopRoot, userDataDirectory, apiOrigin: host.apiOrigin, identityOrigin: host.identityOrigin, evidenceDirectory });
    const { query, login } = await openLogin(app);
    await login.getByText('账号', { exact: true }).click();
    await expect(login.getByText(/管理员核验身份后会重置密码/)).toBeVisible();
    await login.getByRole('textbox', { name: '登录名' }).fill(username);
    await login.getByLabel('密码', { exact: true }).fill(temporaryPassword);
    await login.getByRole('button', { name: '登录', exact: true }).click();
    const activate = login.getByRole('button', { name: '修改密码并登录' });
    await expect(activate).toBeVisible();
    expect(await productSignedIn(query)).toBe(false);
    await login.getByLabel('临时密码', { exact: true }).fill(temporaryPassword);
    await login.getByLabel('新密码', { exact: true }).fill(oldPassword);
    await login.getByLabel('确认新密码', { exact: true }).fill(oldPassword);
    await activate.click();
    await expect.poll(() => productSignedIn(query)).toBe(true);
    expect(await query.evaluate(() => window.customerAgent!.openDashboard())).toMatchObject({ ok: true });
    await expect.poll(() => app!.windows().some(window => window.url().includes('role=dashboard'))).toBe(true);
    const dashboard = app.windows().find(window => window.url().includes('role=dashboard'))!;
    await expect(dashboard.getByTestId('nav-settings')).toHaveCount(0);
    expect(await query.evaluate(() => 'dashboardSeatSelfPassword' in window)).toBe(false);
    const openPassword = async () => {
      await expect.poll(async () => (await dashboard.evaluate(() =>
        window.dashboardSeatSelfPassword!.command({ action: 'status' }))).phase)
        .toMatch(/^(ready|busy|unknown|changed)$/);
      await dashboard.getByRole('button', { name: '账号信息' }).click();
      await dashboard.getByRole('menuitem', { name: '修改密码' }).click();
    };
    await openPassword();
    const dialog = dashboard.getByRole('dialog', { name: '修改密码' });
    const current = dialog.getByLabel('当前密码', { exact: true });
    const next = dialog.getByLabel('新密码', { exact: true });
    const confirmation = dialog.getByLabel('确认新密码');
    const save = dialog.getByRole('button', { name: '保存密码' });

    await current.fill('synthetic-wrong-password');
    await next.fill(newPassword);
    await confirmation.fill('synthetic-mismatch-password');
    await save.click();
    await expect(dialog.getByRole('alert')).toHaveText('两次输入的新密码不一致。');
    await confirmation.fill(newPassword);
    await save.click();
    await expect(dialog.getByRole('alert')).toHaveText('当前密码不正确。');
    await expect(current).toHaveValue('');
    await expect(next).toHaveValue('');
    await expect(confirmation).toHaveValue('');
    expect(await productSignedIn(query)).toBe(true);

    const wasReplyDropped = host.dropNextSeatSelfPasswordReply();
    await current.fill(oldPassword);
    await next.fill(newPassword);
    await confirmation.fill(newPassword);
    await save.click();
    await expect(dialog.getByRole('status')).toContainText('还未确认');
    expect(wasReplyDropped()).toBe(true);
    await expect(current).toHaveCount(0);
    await dialog.getByRole('button', { name: '关闭', exact: true }).filter({ hasText: '关闭' }).click();
    await openPassword();
    await expect(dialog.getByRole('status')).toContainText('还未确认');
    await dialog.getByRole('button', { name: '核对上次修改' }).click();
    await expect(dialog.getByRole('status')).toHaveText('密码已修改。下次登录请使用新密码。');
    await dialog.getByRole('button', { name: '关闭', exact: true }).filter({ hasText: '关闭' }).click();
    await openPassword();
    await expect(dialog.getByRole('status')).toHaveText('密码已修改。下次登录请使用新密码。');
    await dashboard.screenshot({ path: test.info().outputPath('seat-self-password-confirmed.png') });

    await query.evaluate(() => window.customerAgent!.product!.logout());
    await closeOwnedElectron(app);
    app = undefined;
    const reLoginDirectory = path.join(directory, 'relogin');
    mkdirSync(reLoginDirectory);
    app = await launchIntakeElectron({ desktopRoot, userDataDirectory: reLoginDirectory, apiOrigin: host.apiOrigin,
      identityOrigin: host.identityOrigin, evidenceDirectory });
    const { query: reLoginQuery, login: reLogin } = await openLogin(app);
    await reLogin.getByText('账号', { exact: true }).click();
    await reLogin.getByRole('textbox', { name: '登录名' }).fill(username);
    const passwordField = reLogin.getByLabel('密码', { exact: true });
    const signIn = reLogin.getByRole('button', { name: '登录', exact: true });
    await passwordField.fill(oldPassword);
    await signIn.click();
    await expect(reLogin.getByRole('alert')).toContainText('账号或密码不正确');
    await passwordField.fill(newPassword);
    await signIn.click();
    await expect.poll(() => productSignedIn(reLoginQuery)).toBe(true);
  } finally {
    try { if (app) await closeOwnedElectron(app); }
    finally {
      try { await closeIdentity?.(); await closeHost?.(); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    }
  }
});
