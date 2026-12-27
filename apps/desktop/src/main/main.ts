import { SopUnifiedRuntime } from './sop-unified-runtime';
import { SopUnifiedPort } from './sop-unified-port';
import { SopQueryRuntime } from './sop-query-runtime';
import { registerContentIntakeCatalogIpc } from './content-intake-catalog-ipc';
import { registerContentIntakePermissionsIpc } from './content-intake-permissions-ipc';
import { ContentIntakePermissions } from './content-intake-permissions';
import { PageUseReader, registerPageUseIpc } from './page-use';
import { canManageAccounts } from '../shared/page-use';
import { registerSeatSelfPasswordIpc } from './seat-self-password-ipc';
import { registerSeatAccountIpc } from './seat-account-ipc';
import { registerContentIntakeManagementIpc } from './content-intake-management-ipc';
import { registerWorkbenchModeIpc } from './workbench-mode-ipc';
import { workbenchKind } from '../shared/workbench-mode';
import { registerContentIntakeQueryIpc } from './content-intake-query-ipc';
import { decodeSopImage } from './sop-image-decoder';
import { registerProductSearchIpc } from './product-search-ipc';
import { ProductHttp } from './product-http';
import { ProductSession } from './product-session';
import { createSessionStore } from './product-session-store';
import { createLoginWindow, followAllowedLoginRedirects } from './product-login-window';
import { registerProductIpc } from './product-ipc';
import { readProductClientId } from './product-client-id';
import { ProductAnnounce } from './product-announce';
import { registerProductAnnounceIpc } from './product-announce-ipc';
import { createLastSeenStore } from './product-last-seen';
import { openSyntheticHelp } from './product-help-open';
import { registerProductCatalogIpc } from './product-catalog-ipc';
import { registerDashboardWordingIpc } from './dashboard-wording-ipc';
import { registerDashboardContentIpc } from './dashboard-content-ipc';
import { registerDashboardIterationIpc } from './dashboard-iteration-ipc';
import { serverUsageRows } from '../shared/usage-feed';
import { bindRemoteUsage, bindUsageFeed, registerUsageLogIpc, setUsageMount } from './usage-log-ipc';
import { createUsageJournal } from './usage-journal';
import { registerSopWorkbookIpc } from './sop-workbook-ipc';
import { registerDashboardOpsLoopIpc } from './dashboard-ops-loop-ipc';
import { bundledOfflineProfilePath, resolveProductProfile } from './product-runtime-config';
import { runningPointFromResolvedSession } from '../shared/running-identity';
import { persistHydrateFromEnv } from './hydrate-catalog.ts';
import { applyPackagedRetrievalDefaults } from './packaged-retrieval-paths';
import { scheduleRetrievalEmbeddingsFromEnv } from './retrieval-embeddings-store.ts';
import { join } from 'node:path';
import { clipboard, app, dialog, Menu, screen, session, shell, type WebContents } from 'electron';
import {
  applyChromiumLoopbackProxyBypass,
  applySessionLoopbackProxyBypass,
  ensureNoProxyLoopback,
} from './loopback-proxy';
import { OverlayController } from './overlay-controller';
import { isTestHarnessEnabled } from './overlay-test-harness';
import { registerClipboardIpc } from './clipboard-ipc';
import { registerOverlayIpc } from './overlay-ipc';
import { SopWindowController } from './sop-window-controller';
import { SopInstanceWindows } from './sop-instance-windows';
import { registerSopWindowIpc } from './sop-window-ipc';
import { sopWorkAreaForQuery } from '../shared/sop-geometry';
import { applySessionSecurity } from './window-security';
import { installDesktopShell, installMacLoginMenu, type DesktopShell } from './desktop-shell';
import { applyApplicationIdentity } from './app-identity';
import { handleDesktopActivate, handleSecondInstance } from './desktop-lifecycle';
import { notifyDashboardOpenFailure } from './dashboard-open-failure';
import { notifyStartupFailure } from './startup-failure-notice';
import { createShutdownFence } from './shutdown-fence';
import { resolveRendererDevServerUrl } from '../shared/renderer-url';
import { IPC_CHANNELS } from '../shared/ipc-channels';
import type { OverlayCommand } from '../shared/overlay-events';
import { createDesktopComposition } from './integration/desktop-composition';
import type { DesktopComposition } from './integration/desktop-composition';

const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*",
].join('; ');

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
].join('; ');

function applyContentSecurityPolicy(devServerUrl?: string): void {
  const policy = devServerUrl ? DEV_CSP : PROD_CSP;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy],
      },
    });
  });
}

// Keep the legacy Electron name before the single-instance lock. Existing
// profiles use it for userData, and macOS safeStorage uses it for Keychain.
// The OS-visible name comes from the package's productName.
app.setName('客服话术浮窗 Demo');
ensureNoProxyLoopback();
applyChromiumLoopbackProxyBypass(app.commandLine);
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  const shuttingDown = createShutdownFence();
  let controller: OverlayController | null = null;
  let sopController: SopWindowController | null = null;
  let sopInstances: SopInstanceWindows | null = null;
  let sopQuery: SopQueryRuntime | null = null;
  let desktopShell: DesktopShell | null = null;
  let controllerReady = false;
  let productSession: ProductSession | null = null;
  let productAnnounce: ProductAnnounce | null = null;
  let intakeManagement: ReturnType<typeof registerContentIntakeManagementIpc> | null = null;
  let intakePermissions: ReturnType<typeof registerContentIntakePermissionsIpc> | null = null;
  let pageUseReader: PageUseReader | null = null;
  let disposePageUse: (() => void) | null = null;
  let disposeSeatSelfPassword: (() => void) | null = null;
  let seatAccounts: ReturnType<typeof registerSeatAccountIpc> | null = null;
  let disposeIntakeCatalog: (() => void) | null = null;
  let intakeQuery: ReturnType<typeof registerContentIntakeQueryIpc> | null = null;
  let desktopComposition: DesktopComposition | null = null;
  let pendingSecondInstance = false;
  let startupLogin: ReturnType<typeof createLoginWindow> | null = null;

  const focusStartupLogin = (): void => {
    if (!shuttingDown.isShuttingDown()) startupLogin?.focus();
  };

  const sendQueryCommand = (command: OverlayCommand): void => {
    const current = controller;
    if (!current) return;
    const query = current.getWindows().find((window) => current.overlayRoleOf(window.webContents) === 'query');
    if (!query || query.isDestroyed()) return;
    query.webContents.send(IPC_CHANNELS.OVERLAY_COMMAND, command);
  };

  const handleActivate = (): void => {
    // The Dock icon represents the full application surface. Keep the global
    // shortcut and fox click dedicated to quick query, and use Dock activation
    // for the manager-facing Dashboard as macOS users expect from a normal app.
    // `activate` is the one user-initiated path where stealing focus is
    // appropriate: a synthetic event in Electron tests does not itself make the
    // process active, while a real Dock click normally does.
    handleDesktopActivate(
      {
        isShuttingDown: () => shuttingDown.isShuttingDown(),
        isControllerReady: () => controllerReady,
        getController: () => controller,
      },
      {
        focusApp: process.platform === 'darwin'
          ? () => {
              app.focus({ steal: true });
            }
          : undefined,
        onFailure: (reason) => {
          if (!shuttingDown.isShuttingDown()) {
            void notifyDashboardOpenFailure(reason);
          }
        },
      },
    );
  };

  const beginShutdown = (): void => {
    intakeManagement?.dispose(); intakeManagement = null;
    disposePageUse?.(); disposePageUse = null;
    pageUseReader?.dispose(); pageUseReader = null;
    intakePermissions?.dispose(); intakePermissions = null;
    seatAccounts?.dispose(); seatAccounts = null;
    disposeSeatSelfPassword?.(); disposeSeatSelfPassword = null;
    disposeIntakeCatalog?.(); disposeIntakeCatalog = null;
    intakeQuery?.dispose(); intakeQuery = null;
    desktopComposition?.dispose(); desktopComposition = null;
    void productSession?.shutdown();
    shuttingDown.begin();
    controllerReady = false;
    app.removeListener('activate', handleActivate);
    app.removeListener('activate', focusStartupLogin);
    const outgoing = controller;
    controller = null;
    desktopShell?.destroy();
    desktopShell = null;
    outgoing?.dispose();
    sopController = null;
    sopInstances = null;
  };

  app.on('second-instance', () => {
    if (startupLogin) {
      focusStartupLogin();
      return;
    }
    handleSecondInstance(
      {
        isShuttingDown: () => shuttingDown.isShuttingDown(),
        isControllerReady: () => controllerReady,
        getController: () => controller,
      },
      {
        setPending: (pending) => {
          pendingSecondInstance = pending;
        },
      },
    );
  });

  void app.whenReady().then(async () => {
    const identity = await applyApplicationIdentity(shuttingDown);
    if (shuttingDown.isShuttingDown()) {
      return;
    }
    const rendererDevServerUrl = resolveRendererDevServerUrl(
      app.isPackaged,
      process.env.ELECTRON_RENDERER_URL,
    );
    applyContentSecurityPolicy(rendererDevServerUrl);
    applySessionSecurity(session.defaultSession);
    try {
      await applySessionLoopbackProxyBypass(session.defaultSession);
    } catch {
      // Tests and hosts without session.setProxy still reach loopback via Node fetch.
    }

    const userDataDirectory = app.getPath('userData');
    const productProfile = resolveProductProfile(
      app.isPackaged,
      userDataDirectory,
      process.env,
      app.isPackaged ? bundledOfflineProfilePath(process.resourcesPath) : undefined,
    );
    const testAccelerator = isTestHarnessEnabled()
      ? process.env.DEMO_E2E_ACCELERATOR
      : undefined;
    const instanceProfile = productProfile?.sopQuery === 'menokin-sop-unified-v12';
    const candidateProfile = instanceProfile && productProfile.mode === 'synthetic-local'
      && productProfile.sopCandidateContractSet !== undefined;
    const sopWindowOptions: ConstructorParameters<typeof SopWindowController>[0] = {
      legacyEnabled: productProfile === undefined,
      rendererDevServerUrl: () => controller?.rendererDevServerUrl,
      queryBounds: () => controller?.queryWindowBounds() ?? null,
      workArea: reference => sopWorkAreaForQuery(
        reference ?? controller?.queryWindowBounds() ?? null,
        screen.getPrimaryDisplay().workArea,
        (query) => screen.getDisplayMatching(query).workArea,
      ),
      sessionRole: () => {
        const view = productSession?.view();
        return view?.ok && view.signedIn ? view.role : null;
      },
    };
    if (!instanceProfile) sopController = new SopWindowController(sopWindowOptions);
    const next = new OverlayController({
      dashboardEnabled: true,
      fence: shuttingDown,
      rendererDevServerUrl,
      runningPoint: runningPointFromResolvedSession(productProfile, app.isPackaged),
      ...(testAccelerator ? { accelerator: testAccelerator } : {}),
      onDispose: () => {
        sopInstances?.destroy();
        sopController?.destroy();
      },
      onDashboardShown: () => {
        sopInstances?.hide();
        sopController?.hideRememberingProgress();
      },
    });
    controller = next;
    registerClipboardIpc(
      () => controller?.trustedContents() ?? [],
      (contents) => controller?.overlayRoleOf(contents) ?? null,
      () => controller?.rendererDevServerUrl,
      () => productSession !== null,
    );
    registerOverlayIpc(() => controller);
    const getSop = () => sopInstances ?? sopController;
    registerSopWindowIpc({
      getOverlay: () => controller,
      getSop,
      getSopForContents: (contents) => sopInstances?.fromContents(contents)
        ?? (sopController?.isSopContents(contents) ? sopController : null),
    });
    const identityOrigin = productProfile?.identityOrigin;
    if (productProfile) {
      applyPackagedRetrievalDefaults(process.env, { apiOrigin: productProfile.apiOrigin });
      const loginWindow = createLoginWindow(
        productProfile.identityOrigin,
        productProfile.apiOrigin,
        () => controller?.rendererDevServerUrl,
        {
          loginMode: productProfile.loginMode,
          beforeShow: previous => controller?.prepareLoginFocus(previous),
          openExternal: isTestHarnessEnabled()
            ? followAllowedLoginRedirects(productProfile.identityOrigin, productProfile.apiOrigin)
            : (url) => shell.openExternal(url),
        },
      );
      productSession = new ProductSession(
        new ProductHttp(productProfile.apiOrigin),
        createSessionStore(userDataDirectory, productProfile.apiOrigin),
        loginWindow,
      );
      productSession.enableRemoteJobObservation();
      productAnnounce = new ProductAnnounce(
        productSession,
        readProductClientId(userDataDirectory),
        Date.now,
        persistHydrateFromEnv,
        (_releaseId, items) => { scheduleRetrievalEmbeddingsFromEnv(items); },
        createLastSeenStore(userDataDirectory, productProfile.apiOrigin),
      );
      await productSession.restore();
      if (shuttingDown.isShuttingDown()) return;
      const loginFirst = productProfile.mode === 'product-remote'
        || (isTestHarnessEnabled() && process.argv.includes('--demo-e2e-login-first'));
      if (loginFirst && !productSession.view().signedIn) {
        installMacLoginMenu();
        startupLogin = loginWindow;
        pendingSecondInstance = false;
        app.on('activate', focusStartupLogin);
        while (!productSession.view().signedIn) {
          const result = await productSession.login();
          if (shuttingDown.isShuttingDown()) return;
          if (result.ok && result.signedIn) break;
          if (!result.ok && result.code === 'CANCELLED') {
            app.quit();
            return;
          }
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            title: '登录',
            message: '暂时无法完成登录',
            buttons: ['重试', '退出'],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
          });
          if (shuttingDown.isShuttingDown()) return;
          if (response !== 0) {
            app.quit();
            return;
          }
        }
        app.removeListener('activate', focusStartupLogin);
      }
      if (productProfile.sopQuery && (instanceProfile || productProfile.mode === 'synthetic-local')) {
        const writeClipboard = (text: string) => clipboard.writeText(text);
        if (instanceProfile) {
          const port = new SopUnifiedPort(productSession, decodeSopImage, 'v12');
          sopInstances = new SopInstanceWindows(productSession, (instance, candidate) => {
            const window = new SopWindowController({ ...sopWindowOptions, instance });
            window.setQueryRuntime(new SopUnifiedRuntime(port, writeClipboard, signal => {
              const contents = controller?.trustedContents().find(value => controller?.overlayRoleOf(value) === 'query');
              if (!intakeQuery || !contents) throw new Error('SOP_SELECTION_REQUIRED');
              return intakeQuery.qualifySop(contents, signal);
            }, candidate));
            return window;
          });
        } else if (productProfile.sopQuery === 'menokin-sop-query-v1') {
          sopQuery = new SopQueryRuntime(productSession, writeClipboard);
          sopController?.setQueryRuntime(sopQuery);
        } else {
          sopController?.setQueryRuntime(new SopUnifiedRuntime(new SopUnifiedPort(productSession, decodeSopImage), writeClipboard));
        }
      }
    }
    if (productSession) {
      desktopComposition = createDesktopComposition({
        session: productSession,
        userDataDirectory,
        getOverlaySnapshot: () => controller?.getOverlaySnapshot() ?? null,
        work: {
          cancelQuery: (identity) => sendQueryCommand({ type: 'cancel-query', ...identity }),
          cancelCopy: (identity) => sendQueryCommand({ type: 'cancel-copy', ...identity }),
          clearContent: () => sendQueryCommand({ type: 'clear-content' }),
        },
      });
    }
    registerProductIpc(productSession, () => controller?.trustedContents() ?? [],
      contents => controller?.overlayRoleOf(contents) ?? null, () => controller?.rendererDevServerUrl,
      () => [controller?.dashboardWebContents() ?? null]);
    const intakeWorkbench = workbenchKind(productProfile) !== 'legacy';
    const workbenchSession = intakeWorkbench ? productSession : null;
    const pagePermissions = workbenchSession ? new ContentIntakePermissions(workbenchSession) : null;
    pageUseReader = workbenchSession && pagePermissions ? new PageUseReader(workbenchSession, pagePermissions) : null;
    disposePageUse = registerPageUseIpc(pageUseReader,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl);
    disposeIntakeCatalog = registerContentIntakeCatalogIpc(workbenchSession,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl);
    intakePermissions = registerContentIntakePermissionsIpc(workbenchSession,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl,
      pageUseReader && pagePermissions ? { pageUse: pageUseReader, permissions: pagePermissions } : null);
    seatAccounts = registerSeatAccountIpc(workbenchSession,
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
      () => intakeWorkbench,
      () => pageUseReader ? canManageAccounts(pageUseReader.current()) : false,
      (epoch) => pageUseReader ? pageUseReader.listSeats(epoch) : Promise.resolve({ state: 'closed' as const }));
    disposeSeatSelfPassword = registerSeatSelfPasswordIpc(workbenchSession,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl);
    intakeManagement = registerContentIntakeManagementIpc(workbenchSession,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl, productProfile ?? null);
    registerWorkbenchModeIpc(productProfile ?? null,
      () => controller?.dashboardWebContents() ?? null, () => controller?.rendererDevServerUrl,
      workbenchSession !== null && getSop()?.entryAvailable() === true);
    intakeQuery = registerContentIntakeQueryIpc(workbenchSession,
      () => controller?.trustedContents() ?? [], contents => controller?.overlayRoleOf(contents) ?? null,
      () => controller?.rendererDevServerUrl, () => {
        // Legacy Query context changes do not own the independent v11 continuation.
        sopQuery?.invalidate();
      }, instanceProfile, candidateProfile ? async candidate =>
        await sopInstances?.openCandidate(candidate) ?? 'retry' : undefined);
    const legacyOverlayRole = (contents: WebContents) => {
      const role = controller?.overlayRoleOf(contents) ?? null;
      return intakeWorkbench && role === 'query' ? null : role;
    };
    registerProductAnnounceIpc(productAnnounce, () => controller?.trustedContents() ?? [],
      legacyOverlayRole, () => controller?.rendererDevServerUrl);
    const usageJournal = createUsageJournal(join(userDataDirectory, 'usage-journal.json'));
    bindUsageFeed((actorId) => usageJournal.read(actorId));
    if (productSession) {
      const session = productSession;
      bindRemoteUsage(async () => {
        const view = session.view();
        if (!view.signedIn) throw Object.assign(new Error('signed out'), { code: 'UNAUTHORIZED' });
        const result = await session.request(view.sessionEpoch, '/v1/events/usage');
        return serverUsageRows(result.value);
      });
      const applyUsage = () => {
        const view = session.view();
        setUsageMount(view.signedIn && view.userId
          ? { kind: 'signed-in', actorId: view.userId }
          : { kind: 'signed-out' });
      };
      session.subscribe(applyUsage);
      applyUsage();
    }
    registerUsageLogIpc(
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
    );
    registerSopWorkbookIpc(
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
    );
    const legacyQuerySession = intakeWorkbench ? null : desktopComposition?.querySession ?? productSession;
    registerProductSearchIpc(legacyQuerySession, productAnnounce, () => controller?.trustedContents() ?? [],
      legacyOverlayRole, () => controller?.rendererDevServerUrl,
      identityOrigin ? { openEntry: () => openSyntheticHelp(identityOrigin) } : undefined,
      usageJournal);
    registerProductCatalogIpc(() => controller?.trustedContents() ?? [],
      legacyOverlayRole, () => controller?.rendererDevServerUrl);
    registerDashboardWordingIpc(
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
      () => productAnnounce?.snapshotCatalog() ?? null,
    );
    registerDashboardContentIpc(
      productSession,
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
      async (sessionEpoch) => {
        const announce = productAnnounce;
        if (!announce) return null;
        await announce.refresh({ sessionEpoch, generation: 0 });
        return announce.currentDomainCounts();
      },
    );
    registerDashboardIterationIpc(
      productSession,
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
    );
    registerDashboardOpsLoopIpc(
      productSession,
      () => controller?.dashboardWebContents() ?? null,
      () => controller?.rendererDevServerUrl,
      undefined,
      pageUseReader,
    );
    await next.start();
    if (shuttingDown.isShuttingDown() || next.isDisposed()) {
      if (controller === next) {
        controller = null;
      }
      next.dispose();
      return;
    }
    desktopShell = installDesktopShell({
      controller: next,
      sopResume: sopInstances ?? undefined,
      quit: () => {
        app.quit();
      },
    });
    if (isTestHarnessEnabled()) {
      Object.defineProperty(globalThis, '__demoDesktopShellTest', {
        value: {
          trayAvailable: () => desktopShell?.trayAvailable ?? false,
          applicationMenuLabels: () =>
            Menu.getApplicationMenu()?.getMenuItemById('customer-agent-menu')?.submenu?.items.map(
              (item) => item.label,
            ) ?? [],
          applicationMenuRoles: () =>
            Menu.getApplicationMenu()?.items.map((item) => item.role ?? item.label) ?? [],
          identity: () => identity,
          dockVisible: () => (process.platform === 'darwin' ? app.dock?.isVisible() ?? false : null),
          dockIconEmpty: () => identity.dockIconEmpty,
        },
        configurable: true,
        enumerable: false,
        writable: false,
      });
    }
    controllerReady = true;
    startupLogin = null;
    // Register only after both overlay renderers and the desktop shell are
    // ready. macOS can emit an initial `activate` while the app is launching;
    // not listening during that interval avoids mistaking startup for a Dock
    // click without swallowing a legitimate click immediately after ready.
    app.on('activate', handleActivate);
    if (pendingSecondInstance) {
      pendingSecondInstance = false;
      next.activateExisting();
    }
  }).catch((error: unknown) => {
    console.error('[bootstrap] 主进程启动失败，已安全退出。', error);
    if (!shuttingDown.isShuttingDown()) {
      // A packaged build that fails before any window exists has no other
      // visible surface, so the operator would only see the window flash and
      // disappear. The notice uses a native message box, which works without a
      // window and before ready, and offers 重试 where the operator can act.
      // The notice text depends only on the failure class; it never includes
      // the error message, the userData path or any configuration value. This
      // runs before beginShutdown() so it is not skipped by the fence, and the
      // fail-closed quit below is unchanged.
      void notifyStartupFailure(error);
      beginShutdown();
      app.quit();
    }
  });

  app.on('before-quit', event => {
    if (intakePermissions && !intakePermissions.allowClose()) { event.preventDefault(); return; }
    if (intakeManagement && !intakeManagement.allowClose()) { event.preventDefault(); return; }
    beginShutdown();
  });
  app.on('will-quit', beginShutdown);

  app.on('window-all-closed', () => {
    // The startup chooser can close before any overlay window exists.
    if (process.platform !== 'darwin' && !startupLogin && !shuttingDown.isShuttingDown()) {
      app.quit();
    }
  });
}
