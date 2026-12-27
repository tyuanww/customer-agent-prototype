import { createProductAuthService } from './product-auth-service.js';
import { createFeishuIdentityProvider } from './feishu-identity-provider.js';
import { projectRosterLogin, rosterCandidateFromEnv, rosterHomeFromEnv } from './project-roster-login.js';
import { createWorkforceIdentityProvider } from './workforce-identity-provider.js';
import { createSyntheticIdentityProvider } from './synthetic-identity-provider.js';
import { createContentObjectStore } from './content-object-store.js';
import { createIntakePurposePool } from './content-intake/runtime-pool.js';
import { apiPoolOptions, isStackDatabaseSocket, type StackDatabaseGeneration } from './database-pool.js';
import { createApiRuntimeDiagnostic, reportApiRuntimeDiagnostic, reportDatabaseIdleClientFailure } from './runtime-diagnostics.js';
import { createContentImportService } from './content-import-service.js';
import { createContentReviewService } from './content-review-service.js';
import { createContentReleaseServiceForPool } from './content-release-service.js';
import { createAnnounceServiceForPool } from './announce-service.js';
import { createIterationTaskRepository } from './iteration-task-repository.js';
import { createOpsLoopRepository } from './ops-loop-repository.js';
import { createNoticeServiceForPool } from './notice-service.js';
import { sharedPolicyAdminPool } from './policy-admin-repository.js';
import type { FastifyInstance } from 'fastify';
import { createApiApp } from './app.js';
import { reviewLoginPort, startReviewLoginServer } from './review-login-server.js';
import {
  ApiConfigError,
  parseApiPrivateBootstrapConfig,
  parseApiRuntimeConfig,
  type ApiDatabaseBootstrapConfig,
  type ApiPrivateBootstrapConfig,
  type ApiRuntimeConfig,
  type ApiRuntimeEnvironment,
} from './runtime-config.js';
import {
  createPolicyAdminRepository,
  type PolicyAdminRepository,
} from './policy-admin-repository.js';
import {
  createServiceRepository,
  sharedRuntimePool,
  type ServiceRepository,
} from './service-repository.js';
import {
  createApiQueryRuntime,
  createSerializedQueryObserver,
} from './integration/query-runtime.js';
import { createPostgresAccessEvaluator } from './integration/access.js';
import {
  createPostgresCurrentReleaseIdentityReader,
  createPostgresQueryReleaseLoader,
} from './integration/release.js';
import { inspectCurrentIntakeRelease } from './integration/intake-readiness.js';
import { FaqAiStartupError, verifyManagedFaqAi, type VerifiedFaqAi } from './content-intake/faq-ai/startup.js';

function intakeRoutes(bootstrap: ApiPrivateBootstrapConfig, generation?: StackDatabaseGeneration) {
  const { query } = bootstrap;
  const intake = query.intake;
  if (intake === undefined) return undefined;
  if (bootstrap.objectStoreDir === undefined) throw new Error('Intake object store is incomplete');
  const pool = (database: ApiDatabaseBootstrapConfig, purpose: 'business' | 'usage' | 'worker') => createIntakePurposePool(
    apiPoolOptions(database, generation), purpose, reportDatabaseIdleClientFailure,
  );
  return {
    business: pool(intake.business, 'business'),
    usage: pool(intake.usage, 'usage'),
    worker: pool(intake.worker, 'worker'),
    store: createContentObjectStore(bootstrap.objectStoreDir),
    ...(query.mode === 'intake-compat' && query.sopCandidates !== undefined ? { sopCandidates: query.sopCandidates } : {}),
  };
}

export type StartedApi = Readonly<{
  address: string;
  close: () => Promise<void>;
  config: ApiRuntimeConfig;
}>;

type ApiAppFactory = (
  config: ApiRuntimeConfig,
  repository: ServiceRepository,
  policyAdminRepository: PolicyAdminRepository,
  bootstrap: ApiPrivateBootstrapConfig,
) => FastifyInstance | Promise<FastifyInstance>;
type ServiceRepositoryFactory = (
  config: ApiDatabaseBootstrapConfig,
) => ServiceRepository;
type PolicyAdminRepositoryFactory = (
  config: ApiDatabaseBootstrapConfig,
) => PolicyAdminRepository;
export type StartApiOptions = Readonly<{
  environment?: ApiRuntimeEnvironment;
}>;
type ApiProcessOptions = StartApiOptions & Readonly<{ databaseGeneration?: StackDatabaseGeneration }>;

export async function startApi(
  options: StartApiOptions = {},
): Promise<StartedApi> {
  return startApiProcess({ environment: options.environment ?? process.env });
}

/** The Mac stack CLI is the sole caller; this entry is private to the package. */
export function startStackApi(databaseGeneration: StackDatabaseGeneration): Promise<StartedApi> {
  return startApiProcess({ databaseGeneration });
}

async function startApiProcess(options: ApiProcessOptions): Promise<StartedApi> {
  const environment = Object.freeze({ ...(options.environment ?? process.env) });
  const { databaseGeneration } = options;
  return startApiWithFactory(
    { ...options, environment },
    async (config, repository, policyAdminRepository, bootstrap) => {
      let auth: Awaited<ReturnType<typeof createProductAuthService>> | undefined;
      let intake: ReturnType<typeof intakeRoutes> | undefined;
      let faqAi: VerifiedFaqAi | undefined;
      let queryRuntime: ReturnType<typeof createApiQueryRuntime> | undefined;
      let accessEvaluator: ReturnType<typeof createPostgresAccessEvaluator> | undefined;
      try {
        if (config.sessionMode === 'product') {
          if (!bootstrap.productIdentity || config.port === 0) throw new Error('Product identity bootstrap is incomplete');
          if ((config.authMode === 'feishu') !== (bootstrap.productIdentity.kind === 'feishu')) {
            throw new Error('Product identity bootstrap is incomplete');
          }
          const callback = `http://${config.host}:${config.port}/v1/auth/callback`;
          const identity = bootstrap.productIdentity;
          intake = intakeRoutes(bootstrap, databaseGeneration);
          if (bootstrap.faqAi !== undefined) {
            if (intake === undefined) throw new FaqAiStartupError('FAQ_AI_PURPOSE_UNAVAILABLE');
            faqAi = await verifyManagedFaqAi(bootstrap.faqAi, intake);
          }
          const provider = identity.kind === 'feishu'
            ? (identity.providerOrigin
              ? createWorkforceIdentityProvider({ ...identity.feishu, observeJob: true }, identity.providerOrigin, callback)
              : createFeishuIdentityProvider({ ...identity.feishu, observeJob: true }))
            : createSyntheticIdentityProvider(identity.providerOrigin, callback);
          const business = intake?.business;
          auth = await createProductAuthService(
            bootstrap.productIdentity.database,
            provider,
            config.authMode,
            async (openId) => {
              if (!business) {
                console.info('[api] roster projection skipped');
                return;
              }
              const client = await business.connect();
              try {
                const reason = await projectRosterLogin(
                  client,
                  openId,
                  rosterHomeFromEnv(environment),
                  rosterCandidateFromEnv(environment),
                );
                if (reason !== 'registered') console.info(`[api] roster projection ${reason}`);
              } finally { client.release(); }
            },
            async (bindingId) => {
              if (!business) {
                console.info('[api] seat projection skipped');
                return;
              }
              const client = await business.connect();
              try {
                const projected = await client.query<{ status: string | null }>(
                  'SELECT content_intake.project_seat_login($1) AS status', [bindingId]);
                const status = projected.rows[0]?.status ?? 'missing';
                if (status !== 'projected') console.info(`[api] seat projection ${status}`);
              } finally { client.release(); }
            },
            databaseGeneration,
          );
        }
        const contentImport = bootstrap.objectStoreDir === undefined ? undefined : {
          service: createContentImportService(
            createContentObjectStore(bootstrap.objectStoreDir),
            repository.contentImport,
            bootstrap.idempotencyHmac,
            bootstrap.logHash,
          ),
        };
        const contentReview = bootstrap.contentReview === undefined ? undefined : {
          service: createContentReviewService(bootstrap.contentReview.database, databaseGeneration),
        };
        const adminPool = sharedPolicyAdminPool(policyAdminRepository);
        const contentRelease = adminPool === undefined ? undefined : {
          service: createContentReleaseServiceForPool(
            adminPool, bootstrap.idempotencyHmac, bootstrap.logHash, false,
          ),
        };
        const runtimePool = sharedRuntimePool(repository);
        const announce = runtimePool === undefined ? undefined : {
          service: createAnnounceServiceForPool(runtimePool, bootstrap.logHash, false),
        };
        const iterationTasks = runtimePool === undefined ? undefined : {
          repository: createIterationTaskRepository(runtimePool),
          idempotencyHmac: bootstrap.idempotencyHmac,
        };
        const opsLoop = runtimePool === undefined ? undefined : {
          repository: createOpsLoopRepository(runtimePool),
          idempotencyHmac: bootstrap.idempotencyHmac,
        };
        const notice = runtimePool === undefined ? undefined : {
          service: createNoticeServiceForPool(runtimePool, false),
        };
        if (intake !== undefined) {
          accessEvaluator = createPostgresAccessEvaluator(intake.business);
        }
        if (intake !== undefined && accessEvaluator !== undefined && bootstrap.query.mode === 'unified') {
          queryRuntime = createApiQueryRuntime({
            loader: createPostgresQueryReleaseLoader(intake.usage),
            access: accessEvaluator,
            observer: createSerializedQueryObserver(),
            currentRelease: createPostgresCurrentReleaseIdentityReader(intake.usage),
            onActivationFailure: () => {
              reportApiRuntimeDiagnostic(createApiRuntimeDiagnostic('RELEASE_INDEX_FAILED'));
            },
          });
          await queryRuntime.initialize();
        }
        const intakeUsage = intake?.usage;
        const app = createApiApp({
          config,
          repository,
          authService: auth,
          policyAdminRepository,
          ...(accessEvaluator === undefined ? {} : { accessEvaluator }),
          ...(queryRuntime === undefined ? {} : { queryRuntime }),
          ...(intakeUsage !== undefined && bootstrap.query.mode === 'intake-compat'
            ? { intakeOnlyQuery: { inspect: () => inspectCurrentIntakeRelease(intakeUsage) } } : {}),
          searchDependencies: { operation: { execute: (request) => queryRuntime === undefined
            ? repository.executeSearch(request)
            : repository.executeSearch(request, () => queryRuntime!.search(request)) },
            logHash: bootstrap.logHash, idempotencyHmac: bootstrap.idempotencyHmac,
            // Reads the acceptance proof on the same runtime pool the collection write
            // uses, so a user who accepted cannot be judged differently by two paths.
            ...(notice === undefined ? {} : {
              hasAcceptedCurrentNotice: (userId: string) => runtimePool === undefined
                ? Promise.resolve(false)
                : (async () => {
                  const client = await runtimePool.connect();
                  try {
                    await client.query('SET LOCAL ROLE app_runtime');
                    return await notice.service.hasAcceptedCurrentNotice(client, userId);
                  } finally { client.release(); }
                })(),
            }) },
          eventDependencies: { repository, idempotencyHmac: bootstrap.idempotencyHmac },
          contentImportDependencies: contentImport,
          contentReviewDependencies: contentReview,
          contentReleaseDependencies: contentRelease,
          announceDependencies: announce,
          iterationTaskDependencies: iterationTasks,
          opsLoopDependencies: opsLoop,
          accessLog: { logHash: bootstrap.logHash },
          noticeDependencies: notice,
          intakeDependencies: intake === undefined ? undefined : { ...intake, ...(faqAi ? { faqAi } : {}) },
        });
        const reviewPort = reviewLoginPort(environment, config.port);
        const productAuth = auth;
        if (config.profile === 'formal-dev' && productAuth?.kind === 'product' && reviewPort !== undefined) {
          const reviewLogin = await startReviewLoginServer(
            (bindingId) => productAuth.issueBoundSession(bindingId),
            reviewPort,
          );
          app.addHook('onClose', async () => {
            await new Promise<void>((resolve, reject) => {
              reviewLogin.close((error) => error ? reject(error) : resolve());
            });
          });
        }
        return app;
      } catch (error) {
        await queryRuntime?.close().catch(() => undefined);
        await auth?.close();
        await intake?.business.end().catch(() => undefined);
        await intake?.usage.end().catch(() => undefined);
        await intake?.worker.end().catch(() => undefined);
        throw error;
      }
    },
  );
}

// Internal test seam. It is deliberately absent from the package entrypoint so
// product callers cannot replace the route owner or bypass createApiApp.
export async function startApiWithFactory(
  options: ApiProcessOptions,
  buildApp: ApiAppFactory,
  buildRepository: ServiceRepositoryFactory = (database) => createServiceRepository(database, undefined, options.databaseGeneration),
  buildPolicyAdminRepository: PolicyAdminRepositoryFactory = (database) => createPolicyAdminRepository(database, undefined, options.databaseGeneration),
): Promise<StartedApi> {
  // Configuration is resolved before constructing Fastify so rejected profiles
  // cannot register routes, bind a socket, or start background work.
  const environment = options.environment ?? process.env;
  const config = parseApiRuntimeConfig(environment);
  const bootstrap = parseApiPrivateBootstrapConfig(environment);
  if (options.databaseGeneration !== undefined) {
    if (environment.CUSTOMER_AGENT_REVIEW_LOGIN_PORT !== undefined) {
      throw new ApiConfigError([{ field: 'CUSTOMER_AGENT_REVIEW_LOGIN_PORT', reason: 'invalid' }]);
    }
    if (!(config.profile === 'formal-dev' || config.profile === 'test') || config.sessionMode !== 'product'
      || config.authMode !== 'mock' || bootstrap.productIdentity?.kind !== 'synthetic'
      || !isStackDatabaseSocket(bootstrap.runtimeDatabase, options.databaseGeneration)) {
      throw new ApiConfigError([{ field: 'stack_database_target', reason: 'invalid' }]);
    }
  }
  let repository: ServiceRepository | undefined;
  let policyAdminRepository: PolicyAdminRepository | undefined;
  let app: FastifyInstance | undefined;
  try {
    repository = buildRepository(bootstrap.runtimeDatabase);
    policyAdminRepository = buildPolicyAdminRepository(bootstrap.policyAdminDatabase);
    const builtApp = await buildApp(config, repository, policyAdminRepository, bootstrap);
    app = builtApp;
    const address = await builtApp.listen({ host: config.host, port: config.port });
    return Object.freeze({
      address,
      close: () => builtApp.close(),
      config,
    });
  } catch (error: unknown) {
    // Preserve the original startup error; close is only best-effort cleanup of
    // a partially initialized local host and must not replace the root cause.
    await app?.close().catch(() => undefined);
    // A custom test/build seam may not have registered createApiApp's onClose.
    // close() is idempotent, so this also safely covers partial construction.
    await repository?.close().catch(() => undefined);
    await policyAdminRepository?.close().catch(() => undefined);
    throw error;
  }
}
