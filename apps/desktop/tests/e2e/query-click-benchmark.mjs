// Run with Node 24. For a portable copy, place ../fixtures/intake-query-data.ts
// beside this script and pass --fixture <path>. Both builds use the same Electron.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, loadavg, release, tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({ options: {
  baseline: { type: 'string' }, candidate: { type: 'string' },
  electron: { type: 'string' }, playwright: { type: 'string' },
  fixture: { type: 'string' }, output: { type: 'string' },
  'baseline-revision': { type: 'string' }, 'candidate-revision': { type: 'string' },
  rounds: { type: 'string', default: '5' }, warm: { type: 'string', default: '24' },
  rows: { type: 'string', default: '800' },
} });
assert(options.baseline && options.output && options.electron,
  'Usage: node query-click-benchmark.mjs --electron <binary> --baseline <out/main/index.js> [--candidate <out/main/index.js>] --output <report.json>');
const rounds = Number(options.rounds), warm = Number(options.warm), rows = Number(options.rows);
assert(Number.isSafeInteger(rounds) && rounds > 0 && Number.isSafeInteger(warm) && warm >= 4);
assert(Number.isSafeInteger(rows) && rows >= 4 && rows <= 1000);

const require = createRequire(import.meta.url);
const { _electron: electron, expect } = require(options.playwright ? resolve(options.playwright) : '@playwright/test');
const fixtureUrl = options.fixture ? pathToFileURL(resolve(options.fixture)) : new URL('../fixtures/intake-query-data.ts', import.meta.url);
const { intakeQueryData } = await import(fixtureUrl.href);
const fixtureSha256 = createHash('sha256').update(readFileSync(fixtureUrl)).digest('hex');
const HIT = '如何洁面';
const EMPTY = '🧬🧩🪐';
const phases = { hit: 'hit', empty: 'empty' };
const now = () => performance.timeOrigin + performance.now();
const log = (message) => process.stderr.write(`${message}\n`);

function createWire() {
  const wire = intakeQueryData();
  const nouns = ['雾蓝露', '绒光霜', '星砂膜', '晚霞乳', '轻羽蜜', '碧溪水', '琥珀凝胶', '晴空精华'];
  const themes = ['柜台库存', '包裹退换', '停用说明', '日常存放', '周年礼盒', '订单查询', '签收照片', '配送延期'];
  for (let index = wire.entries.length; index < rows; index++) {
    const noun = nouns[index % nouns.length];
    const theme = themes[Math.floor(index / nouns.length) % themes.length];
    const title = `${noun} ${theme} ${index}`;
    wire.entries.push({
      ...wire.entries[0], businessEntryId: `entry-${index}`, title,
      answerText: `合成目录的第${index}条。\n${noun}对应的服务项目为${theme}。请先核对合成订单记录，再按项目约定处理。\n常规回复用于模拟不同长度的正文与分页响应。`,
      questions: [
        { id: `question-${index}`, version: 1, text: `${noun}的${theme}怎么办`, active: true },
        { id: `alternative-${index}`, version: 1, text: `${theme}能查到${noun}的记录吗`, active: true },
      ],
      applicabilityNote: '', riskNote: '',
    });
  }
  return {
    wire,
    expected: wire.entries.slice(0, 3).map((entry, index) => ({
      rank: index + 1, title: entry.title, answer: `shop-a ${entry.answerText}`,
    })),
  };
}

async function listen(server) {
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function createLoopback() {
  const { wire, expected } = createWire();
  const token = 's'.repeat(43), requests = [], pageSize = 100;
  const activeSnapshots = new Map();
  let authorized = false;
  const api = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://synthetic.invalid');
    const route = url.pathname;
    const receipt = { method: request.method, route, startedAt: now() };
    requests.push(receipt);
    const reply = (value, status = 200) => {
      const payload = value === undefined ? '' : JSON.stringify(value);
      Object.assign(receipt, { status, bytes: Buffer.byteLength(payload), respondedAt: now() });
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(payload);
    };
    try {
      if (route === '/v1/auth/login-requests') return reply({
        login_id: `login_${'l'.repeat(43)}`,
        authorize_url: `${identityOrigin}/authorize?state=synthetic`,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      }, 201);
      if (route === '/v1/auth/callback') { authorized = true; return reply({ ok: true }); }
      if (route.endsWith('/exchange')) return reply(authorized
        ? { access_token: token, token_type: 'Bearer', expires_at: new Date(Date.now() + 899_000).toISOString() }
        : { status: 'pending', retry_after_seconds: 1 }, authorized ? 200 : 202);
      if (!authorized || request.headers.authorization !== `Bearer ${token}`) {
        return reply({ error: { code: 'UNAUTHORIZED' } }, 401);
      }
      if (route === '/v1/auth/me') return reply({ user_id: 'usr_synthetic_agent', role: 'agent', auth_mode: 'mock' });
      if (route === '/v1/auth/job') return reply({ title: '客服', directory: [{ name: '客服', enabled: true }],
        permission_state: 'ready', message: null, actions: { query: true, import: false, publish: false, rollback: false } });
      if (route === '/v1/auth/logout') return reply(undefined, 204);
      if (route === '/v1/access/settings') return reply({ state: 'closed', accessRevision: 1,
        expiresAt: new Date(Date.now() + 600_000).toISOString(), grants: 'closed', accounts: 'closed', denyReason: null });
      if (route === '/v1/sop/catalog') return reply({ error: { code: 'FORBIDDEN' } }, 403);
      if (route === '/v1/notices/current') return reply({ error: { code: 'GONE' } }, 410);
      if (route === '/v1/intake/shop-directory') return reply({
        items: ['shop-a', 'shop-b'].map(shopId => ({ shopId, displayName: shopId, displayVersion: 1 })),
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        nextCursor: null,
      });
      if (route.startsWith('/v1/intake/')) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        if (route.endsWith('/entitlements')) {
          const entitlement = wire.respond(request.url, body);
          Object.assign(receipt, { entitlementId: entitlement.entitlementId, releaseId: entitlement.releaseId,
            shopId: entitlement.shopId, contextGeneration: entitlement.contextGeneration, validUntil: entitlement.validUntil });
          return reply(entitlement);
        }
        if (route.endsWith('/snapshot')) {
          const entitlementId = url.searchParams.get('entitlementId');
          const cursor = url.searchParams.get('cursor');
          const limit = Math.min(pageSize, Number(url.searchParams.get('limit')));
          const offset = Number(cursor ?? '0');
          assert(Number.isInteger(limit) && limit > 0 && offset >= 0 && offset % limit === 0);
          let snapshot = activeSnapshots.get(entitlementId);
          if (!snapshot) {
            assert.equal(offset, 0);
            snapshot = wire.respond(request.url);
            activeSnapshots.set(entitlementId, snapshot);
          }
          const nextOffset = offset + limit;
          const faq = snapshot.faq.slice(offset, nextOffset);
          const nextCursor = nextOffset < snapshot.faq.length ? String(nextOffset) : null;
          Object.assign(receipt, { entitlementId, cursor, limit, nextCursor, rows: faq.length, releaseId: snapshot.releaseId });
          return reply({ ...snapshot, faq, nextCursor });
        }
        return reply(wire.respond(request.url, body));
      }
      return reply({}, 404);
    } catch (error) {
      receipt.error = error instanceof Error ? error.message : 'Synthetic fixture rejected the route';
      return reply({ error: { code: 'FORBIDDEN', details: { reason: 'PERMISSION_CHANGED' } } }, 403);
    }
  });
  const identity = createServer((request, response) => {
    if (request.url?.startsWith('/authorize')) {
      response.writeHead(302, { location: `${apiOrigin}/v1/auth/callback?state=synthetic&code=synthetic` });
    } else {
      response.writeHead(404);
    }
    response.end();
  });
  const apiOrigin = await listen(api);
  const identityOrigin = await listen(identity);
  return { apiOrigin, identityOrigin, expected, requests, close: () => Promise.all([api, identity].map(server =>
    new Promise((done) => {
      server.close(done);
      server.closeAllConnections();
    }))) };
}

function buildInfo(label, entry, revision) {
  entry = resolve(entry);
  assert(existsSync(entry), `Build entry does not exist: ${entry}`);
  const root = resolve(dirname(entry), '..');
  assert.equal(basename(realpathSync(root)), 'out', 'Use a real out directory. Sender authorization requires out/renderer/index.html.');
  const hashes = Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name))
    .sort()
    .map(file => [relative(root, file).split('\\').join('/'), createHash('sha256').update(readFileSync(file)).digest('hex')]));
  assert(hashes['renderer/index.html'] && Object.keys(hashes).some(file => /^preload\//.test(file)));
  return { label, entry, revision: revision ?? null, hashes };
}

const windowState = (app) => app.evaluate(({ BrowserWindow }) => {
  const query = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('role=query'));
  if (!query) return null;
  return { visible: query.isVisible(), focused: query.isFocused(), webContentsFocused: query.webContents.isFocused(),
    bounds: query.getBounds(), nativeHandle: query.getNativeWindowHandle().toString('hex') };
});

async function startQuery(app) {
  await expect.poll(() => app.windows().some(page => page.url().includes('role=query')), { timeout: 15000 }).toBe(true);
  const query = app.windows().find(page => page.url().includes('role=query'));
  await query.waitForFunction(() => Boolean(window.customerAgent?.intakeQuery));
  await app.evaluate(({ app: native }) => native.focus({ steal: true }));
  await query.evaluate(() => window.customerAgent.openSearch());
  const shell = query.getByTestId('query-shell');
  await expect(shell).toHaveAttribute('data-parked', 'false', { timeout: 10000 });
  await expect(shell).toHaveAttribute('data-opening', 'false', { timeout: 10000 });
  await expect.poll(() => windowState(app), { timeout: 10000 }).toMatchObject({
    visible: true, focused: true, webContentsFocused: true,
  });
  // Log in and select the shop through the UI before timing the first retrieval.
  await query.getByTestId('question-input').fill(HIT);
  const opening = app.waitForEvent('window', { timeout: 10000 });
  await query.getByTestId('search-button').click({ timeout: 10000 });
  const login = await opening;
  await expect.poll(() => login.url(), { timeout: 10000 }).toContain('role=login');
  await login.getByRole('button', { name: '飞书登录' }).click({ timeout: 10000 });
  await expect(query.getByTestId('session-notice-success')).toContainText('登录成功', { timeout: 15000 });
  const shop = query.getByRole('combobox', { name: '当前店铺' });
  await query.getByRole('button', { name: '查询范围', exact: true }).click({ timeout: 10000 });
  await expect(shop.locator('option')).toHaveCount(3, { timeout: 10000 });
  await shop.selectOption('shop-a', { timeout: 10000 });
  await expect(shop).toHaveValue('shop-a', { timeout: 10000 });
  await query.getByRole('button', { name: '查询范围', exact: true }).click({ timeout: 10000 });
  await expect(query.getByTestId('search-button')).toBeEnabled({ timeout: 10000 });
  return query;
}

// This probe only observes the real renderer. A second requestAnimationFrame
// confirms a rendering opportunity after the frame on which the UI was ready.
async function armQueryProbe(query, expected) {
  await query.evaluate((expectedRows) => {
    const byId = (id) => document.querySelector(`[data-testid="${id}"]`);
    const shell = byId('query-shell');
    const time = () => performance.timeOrigin + performance.now();
    const visible = (node) => Boolean(node?.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0);
    const operableAtCenter = (node) => {
      if (!visible(node) || node.disabled) return false;
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    };
    const snapshot = () => Array.from(document.querySelectorAll('[data-testid^="script-card-"]'), (card, index) => ({
      rank: Number(card.getAttribute('data-testid').split('-').at(-1)),
      title: card.querySelector('strong')?.textContent,
      answer: byId(`answer-text-${index + 1}`)?.textContent,
    }));
    const click = (event) => {
      if (!event.target.closest('[data-testid="search-button"]')) return;
      document.removeEventListener('click', click, true);
      const previousOutcome = byId(expectedRows.length ? 'copy-button-1' : 'no-hit');
      const result = {
        trustedClick: event.isTrusted, clickedAt: time(), eventAt: performance.timeOrigin + event.timeStamp,
        feedbackDomAt: null, feedbackFrameAt: null, feedbackFrameConfirmedAt: null,
        outcomeDomAt: null, outcomeFrameAt: null, outcomeFrameConfirmedAt: null,
        rendererAtClick: { visibilityState: document.visibilityState, focused: document.hasFocus() },
      };
      const currentOutcome = () => {
        const node = byId(expectedRows.length ? 'copy-button-1' : 'no-hit');
        return node !== previousOutcome ? node : null;
      };
      const markDom = () => {
        if (result.feedbackDomAt === null && byId('searching-indicator')) result.feedbackDomAt = time();
        if (result.outcomeDomAt === null && result.feedbackDomAt !== null
            && currentOutcome()) result.outcomeDomAt = time();
      };
      const observer = new MutationObserver(markDom);
      observer.observe(shell, { childList: true, subtree: true });
      const finish = (details) => {
        observer.disconnect();
        window.__faqBenchResult = { ...result, ...details };
      };
      const frame = () => {
        const stamp = time();
        markDom();
        if (result.feedbackFrameAt !== null && result.feedbackFrameConfirmedAt === null) {
          result.feedbackFrameConfirmedAt = stamp;
        }
        if (result.feedbackFrameAt === null && visible(byId('searching-indicator'))) result.feedbackFrameAt = stamp;
        const actualRows = snapshot();
        const layoutReady = shell.dataset.layoutReady === 'true';
        const ready = layoutReady && result.feedbackDomAt !== null && currentOutcome() && (expectedRows.length
          ? JSON.stringify(actualRows) === JSON.stringify(expectedRows)
              && expectedRows.every(({ rank }) => {
                const button = byId(`copy-button-${rank}`);
                return button && !button.disabled;
              })
              && operableAtCenter(currentOutcome())
          : actualRows.length === 0 && visible(currentOutcome()));
        if (ready && result.outcomeFrameAt !== null) {
          result.outcomeFrameConfirmedAt = stamp;
          return finish({ actualRows, layoutReady, rendererAtOutcome: {
            visibilityState: document.visibilityState, focused: document.hasFocus(),
          } });
        }
        result.outcomeFrameAt = ready ? stamp : null;
        if (stamp - result.clickedAt > 7500 || visible(byId('error-state'))) {
          return finish({ actualRows, layoutReady, failed: byId('error-state')?.textContent ?? 'Timed out on visible, hit-testable outcome',
            phase: shell.dataset.phase });
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    };
    window.__faqBenchResult = null;
    document.addEventListener('click', click, true);
  }, expected);
}

function verifyRead(requests, entitlementIds, expectedRows) {
  const entitlements = requests.filter(request => request.route.endsWith('/entitlements'));
  const snapshots = requests.filter(request => request.route.endsWith('/snapshot'));
  assert.equal(entitlements.length, 1, 'Every Query click must obtain one fresh entitlement');
  const [entitlement] = entitlements;
  assert.equal(entitlement.status, 200);
  assert.equal(entitlement.shopId, 'shop-a');
  assert(!entitlementIds.has(entitlement.entitlementId), 'An entitlement was reused');
  entitlementIds.add(entitlement.entitlementId);
  assert.equal(snapshots.length, Math.ceil(expectedRows / 100));
  for (const [index, page] of snapshots.entries()) {
    assert.equal(page.cursor, index ? String(index * page.limit) : null);
    assert.equal(page.nextCursor, index === snapshots.length - 1 ? null : String((index + 1) * page.limit));
    assert.equal(page.entitlementId, entitlement.entitlementId);
    assert.equal(page.releaseId, entitlement.releaseId);
    assert.equal(page.status, 200);
  }
  assert.equal(snapshots.reduce((sum, page) => sum + page.rows, 0), expectedRows);
  return { entitlement, snapshots };
}

async function measure({ app, query, host, entitlementIds, kind, temperature, iteration, trials }) {
  const input = query.getByTestId('question-input');
  const search = query.getByTestId('search-button');
  const question = kind === phases.hit ? HIT : EMPTY;
  const expected = kind === phases.hit ? host.expected : [];
  await input.fill(question, { timeout: 10000 });
  await expect(search).toBeEnabled({ timeout: 10000 });
  const start = host.requests.length;
  const trial = { kind, temperature, iteration, question, windowBefore: await windowState(app) };
  trials.push(trial);
  try {
    await armQueryProbe(query, expected);
    await search.click({ timeout: 10000 });
    const probe = await query.waitForFunction(() => window.__faqBenchResult, undefined, { timeout: 12000 });
    trial.renderer = await probe.jsonValue();
    assert(!trial.renderer.failed, JSON.stringify(trial.renderer));
    assert(trial.renderer.trustedClick);
    assert(trial.renderer.feedbackDomAt !== null);
    assert.deepEqual(trial.renderer.actualRows, expected);
    assert.deepEqual(trial.renderer.rendererAtClick, { visibilityState: 'visible', focused: true });
    assert.deepEqual(trial.renderer.rendererAtOutcome, { visibilityState: 'visible', focused: true });
    trial.windowAfter = await windowState(app);
    assert(trial.windowBefore?.visible && trial.windowBefore.focused && trial.windowBefore.webContentsFocused);
    assert(trial.windowAfter?.visible && trial.windowAfter.focused && trial.windowAfter.webContentsFocused);
    const http = verifyRead(host.requests.slice(start), entitlementIds, rows);
    const elapsed = (stamp) => stamp === null ? null : Number((stamp - trial.renderer.clickedAt).toFixed(3));
    trial.ms = {
      clickToFeedbackDom: elapsed(trial.renderer.feedbackDomAt),
      clickToFeedbackFrame: elapsed(trial.renderer.feedbackFrameAt),
      clickToFeedbackFrameConfirmed: elapsed(trial.renderer.feedbackFrameConfirmedAt),
      clickToOutcomeDom: elapsed(trial.renderer.outcomeDomAt),
      clickToOutcomeFrame: elapsed(trial.renderer.outcomeFrameAt),
      clickToOutcomeFrameConfirmed: elapsed(trial.renderer.outcomeFrameConfirmedAt),
      clickToEntitlement: elapsed(http.entitlement.respondedAt),
      clickToLastSnapshot: elapsed(http.snapshots.at(-1).respondedAt),
      lastSnapshotToOutcomeFrame: Number((trial.renderer.outcomeFrameAt - http.snapshots.at(-1).respondedAt).toFixed(3)),
    };
    assert(trial.ms.clickToLastSnapshot >= 0);
    assert(trial.ms.lastSnapshotToOutcomeFrame >= 0);
    trial.status = 'PASS';
  } catch (error) {
    trial.status = 'FAIL';
    trial.error = String(error);
    throw error;
  } finally {
    trial.requests = host.requests.slice(start);
  }
}

async function verifyCopy(app, query, host, entitlementId) {
  // Replace the waiting Main process's clipboard methods before clicking. This
  // preserves the host clipboard, including any concurrent non-test changes.
  const marker = `synthetic-query-benchmark-${randomUUID()}`;
  await app.evaluate(({ clipboard }, initial) => {
    let value = initial;
    const writes = [];
    const readText = () => value;
    const writeText = (text) => { value = text; writes.push(text); };
    Object.defineProperty(clipboard, 'readText', { value: readText, configurable: true, writable: true });
    Object.defineProperty(clipboard, 'writeText', { value: writeText, configurable: true, writable: true });
    // ESM Main and Playwright's Electron module must expose the same clipboard.
    const builtinClipboard = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('electron').clipboard;
    if (builtinClipboard.readText !== readText || builtinClipboard.writeText !== writeText) throw new Error('Clipboard boundary could not be isolated');
    globalThis.__faqBenchClipboard = () => ({ text: value, writes });
  }, marker);
  const read = () => app.evaluate(() => globalThis.__faqBenchClipboard());
  const fox = app.windows().find(page => page.url().includes('role=fox'));
  const foxCopy = await fox.evaluate(() => window.customerAgent.intakeQuery.copy({ key: 'synthetic-foreign-handle' }));
  const queryCopy = await query.evaluate(() => window.customerAgent.copyText('synthetic-arbitrary-copy'));
  assert.equal(foxCopy.code, 'FORBIDDEN');
  assert.equal(queryCopy.ok, false);
  assert.deepEqual(await read(), { text: marker, writes: [] });
  const start = host.requests.length;
  await query.getByTestId('copy-button-1').click({ timeout: 10000 });
  await expect(query.getByTestId('toast')).toContainText('已复制', { timeout: 10000 });
  const copied = await read();
  assert.deepEqual(copied, { text: host.expected[0].answer, writes: [host.expected[0].answer] });
  const requests = host.requests.slice(start);
  const entitlements = requests.filter(request => request.route.endsWith('/entitlements'));
  const snapshots = requests.filter(request => request.route.endsWith('/snapshot'));
  assert.equal(entitlements.length, 0);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, 200);
  assert.equal(snapshots[0].entitlementId, entitlementId);
  assert.equal(snapshots[0].cursor, null);
  return { status: 'PASS', clipboard: 'isolated Main-process Electron clipboard methods', ...copied,
    foxCopy: foxCopy.code, legacyQueryCopyAllowed: queryCopy.ok, toast: '已复制', requests };
}

async function runApp(build, round, record) {
  const host = await createLoopback();
  const profile = mkdtempSync(join(tmpdir(), 'faq-click-'));
  let app;
  try {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(CUSTOMER_AGENT_|ELECTRON_|DEMO_E2E|NODE_OPTIONS)/i.test(key)));
    app = await electron.launch({ cwd: resolve(dirname(build.entry), '../..'), executablePath: resolve(options.electron),
      args: [`--user-data-dir=${profile}`, build.entry, '--demo-e2e'],
      env: { ...env, DEMO_E2E: '1', CUSTOMER_AGENT_DESKTOP_API_ORIGIN: host.apiOrigin,
        CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN: host.identityOrigin, CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE: 'faq-v2' },
      timeout: 20000 });
    record.app = await app.evaluate(({ app: native, screen }) => ({
      userData: native.getPath('userData'), packaged: native.isPackaged, versions: process.versions,
      displays: screen.getAllDisplays().map(({ bounds, workArea, scaleFactor }) => ({ bounds, workArea, scaleFactor })),
    }));
    assert.equal(realpathSync(record.app.userData), realpathSync(profile));
    const query = await startQuery(app);
    const entitlementIds = new Set();
    assert(!host.requests.some(request => request.route.endsWith('/entitlements')), 'Cold search is not the first retrieval');
    await measure({ app, query, host, entitlementIds, kind: phases.hit, temperature: 'cold', iteration: 0, trials: record.trials });
    for (let i = 1; i <= warm; i++) {
      const kind = i % 4 === 2 || i % 4 === 3 ? phases.empty : phases.hit;
      await measure({ app, query, host, entitlementIds, kind, temperature: 'warm', iteration: i, trials: record.trials });
    }
    if (record.trials.at(-1).kind !== phases.hit) {
      await measure({ app, query, host, entitlementIds, kind: phases.hit, temperature: 'copy-setup', iteration: warm + 1, trials: record.trials });
    }
    const lastEntitlement = record.trials.at(-1).requests.find(request => request.route.endsWith('/entitlements'));
    record.copy = await verifyCopy(app, query, host, lastEntitlement.entitlementId);
    assert(!host.requests.some(({ route }) => route === '/v1/search' || route.startsWith('/v1/announce')));
    record.requests = host.requests;
    record.status = 'PASS';
    log(`${build.label} round ${round}: ${record.trials.length} queries and one isolated copy passed`);
  } catch (error) {
    record.status = 'FAIL';
    record.error = error.stack ?? String(error);
    record.requests = host.requests;
    throw error;
  } finally {
    try {
      if (app) {
        await app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; });
        await app.close();
      }
    } finally {
      await host.close();
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

function stats(numbers) {
  const values = numbers.filter(value => value !== null).sort((a, b) => a - b);
  const nth = (p) => values[Math.ceil(values.length * p) - 1] ?? null;
  return { n: values.length, missing: numbers.length - values.length, min: values[0] ?? null,
    median: values.length % 2 ? values[Math.floor(values.length / 2)]
      : values.length ? Number(((values[values.length / 2 - 1] + values[values.length / 2]) / 2).toFixed(3)) : null,
    p95: nth(0.95), p99: nth(0.99), max: values.at(-1) ?? null };
}

function summarize(records) {
  const groups = Map.groupBy(records.flatMap(record => record.trials
    .filter(trial => trial.status === 'PASS' && trial.temperature !== 'copy-setup')
    .map(trial => ({ ...trial, build: record.build }))), trial => `${trial.build}/${trial.temperature}/${trial.kind}`);
  return Object.fromEntries([...groups].map(([group, trials]) => [group,
    Object.fromEntries(Object.keys(trials[0].ms).map(metric => [metric, stats(trials.map(trial => trial.ms[metric]))]))]));
}

const builds = [buildInfo('baseline', options.baseline, options['baseline-revision'])];
if (options.candidate) builds.push(buildInfo('candidate', options.candidate, options['candidate-revision']));
const report = {
  status: 'RUNNING', startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, osRelease: release(), node: process.version,
    cpuModel: cpus()[0]?.model, logicalCpus: cpus().length, startLoad: loadavg(), executable: resolve(options.electron) },
  workload: { rows, rounds, warmQueriesPerRound: warm, pageLimit: 100, hit: HIT, empty: EMPTY, fixtureSha256,
    server: 'loopback contract wire double', input: 'Playwright trusted pointer click in the production-built Query renderer',
    frame: 'requestAnimationFrame pass with visible DOM and confirmation at the following pass; no physical monitor timestamp',
    cold: 'first qualified retrieval in a new app profile and Main process; login and scope selection are untimed',
    warm: 'subsequent qualified retrieval in the same Main process; every click fetches a fresh entitlement and all snapshot pages',
    p95p99: 'nearest rank; observable frame misses remain null and are counted' },
  builds, records: [],
};
try {
  for (let round = 1; round <= rounds; round++) {
    for (const build of builds) {
      const record = { round, build: build.label, trials: [] };
      report.records.push(record);
      log(`${build.label} round ${round}: launching ${build.entry}`);
      await runApp(build, round, record);
    }
  }
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = error.stack ?? String(error);
  log(report.error);
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  report.environment.endLoad = loadavg();
  report.summary = summarize(report.records);
  writeFileSync(resolve(options.output), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
}
