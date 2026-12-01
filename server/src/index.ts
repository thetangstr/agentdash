/// <reference path="./types/express.augment.ts" />
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { Request as ExpressRequest, RequestHandler } from "express";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  ensurePostgresDatabase,
  formatEmbeddedPostgresError,
  getPostgresDataDirectory,
  inspectMigrations,
  applyPendingMigrations,
  createEmbeddedPostgresLogBuffer,
  reconcilePendingMigrationHistory,
  formatDatabaseBackupResult,
  runDatabaseBackup,
  authUsers,
  companies,
  companyMemberships,
  instanceUserRoles,
} from "@paperclipai/db";
import detectPort from "detect-port";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { assertHostedBoxConfig } from "./hosted-box-guard.js";
import { initializeDefaultAdapterCommands } from "./services/adapter-command-resolution.js";
import { logger } from "./middleware/logger.js";
import { setupLiveEventsWebSocketServer } from "./realtime/live-events-ws.js";
import {
  feedbackService,
  heartbeatService,
  instanceSettingsService,
  reconcilePersistedRuntimeServicesOnStartup,
  routineService,
} from "./services/index.js";
import { runHealerService } from "./services/run-healer/service.js";
import { evaluationIngest } from "./services/evaluation/ingest.js";
import { applyAgentSandboxSettings } from "./services/agent-sandbox-config.js";
import { createFeedbackTraceShareClientFromConfig } from "./services/feedback-share-client.js";
import { buildRuntimeApiCandidateUrls, choosePrimaryRuntimeApiUrl } from "./runtime-api.js";
import { createPluginWorkerManager } from "./services/plugin-worker-manager.js";
import { createStorageServiceFromConfig } from "./storage/index.js";
import { printStartupBanner } from "./startup-banner.js";
import { startHermesProviderReconcile } from "./services/hermes-provider-reconcile.js";
import { getBoardClaimWarningUrl, initializeBoardClaimChallenge } from "./board-claim.js";
import { maybePersistWorktreeRuntimePorts } from "./worktree-config.js";
import { initTelemetry, getTelemetryClient } from "./telemetry.js";
import { initErrorSink, recordServerError } from "./observability/error-sink.js";
import { startAlerter } from "./observability/alerter.js";
import { emitSignal } from "./observability/signals.js";
import { computeHealthChecks } from "./observability/health-checks.js";
import { conflict } from "./errors.js";
import type {
  InstanceDatabaseBackupRunResult,
  InstanceDatabaseBackupTrigger,
} from "./routes/instance-database-backups.js";
import { CLAIM_ATTEMPT_HEADER } from "./lib/claim-code.js";
import { createBackupExportService } from "./routes/agentdash-backup-export-service.js";
import { configuredPublicBaseUrl, registerBootOriginState } from "./lib/public-base-url.js";
import { originBootReport } from "./lib/declared-origins.js";

type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

type EmbeddedPostgresInstance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;


export interface StartedServer {
  server: ReturnType<typeof createServer>;
  host: string;
  listenPort: number;
  apiUrl: string;
  databaseUrl: string;
}

export async function startServer(): Promise<StartedServer> {
  let config = loadConfig();
  // AgentDash (#726): a hosted box refuses unsafe configuration before it
  // opens a database, binds a port or starts an agent. No-op unless
  // AGENTDASH_DEPLOYMENT_KIND=hosted.
  assertHostedBoxConfig(config);
  // AgentDash (#735): pin the default Hermes command to an absolute path from
  // the server's own PATH, before any agent can run.
  {
    const hermes = initializeDefaultAdapterCommands();
    if (hermes.resolved) {
      logger.info(hermes, "Resolved the default Hermes command to an absolute path");
    } else {
      logger.warn(hermes, "Default Hermes command not found on the server PATH at boot; it will be spawned by name");
    }
  }
  initTelemetry({ enabled: config.telemetryEnabled });
  if (process.env.PAPERCLIP_SECRETS_PROVIDER === undefined) {
    process.env.PAPERCLIP_SECRETS_PROVIDER = config.secretsProvider;
  }
  if (process.env.PAPERCLIP_SECRETS_STRICT_MODE === undefined) {
    process.env.PAPERCLIP_SECRETS_STRICT_MODE = config.secretsStrictMode ? "true" : "false";
  }
  if (process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE === undefined) {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = config.secretsMasterKeyFilePath;
  }

  /**
   * Agent confinement, before anything can run an agent.
   *
   * Logged unconditionally, including when it is off. An operator reading a
   * startup log should be able to tell which posture they are in without
   * inferring it from the absence of a line — "no news" is how a security
   * control ends up believed-on and actually-off.
   */
  const agentSandbox = applyAgentSandboxSettings();
  logger.info({ agentSandbox: agentSandbox.summary }, "agent subprocess sandbox");
  
  type MigrationSummary =
    | "skipped"
    | "already applied"
    | "applied (empty database)"
    | "applied (pending migrations)";
  
  function formatPendingMigrationSummary(migrations: string[]): string {
    if (migrations.length === 0) return "none";
    return migrations.length > 3
      ? `${migrations.slice(0, 3).join(", ")} (+${migrations.length - 3} more)`
      : migrations.join(", ");
  }
  
  async function promptApplyMigrations(migrations: string[]): Promise<boolean> {
    if (process.env.PAPERCLIP_MIGRATION_AUTO_APPLY === "true") return true;
    if (process.env.PAPERCLIP_MIGRATION_PROMPT === "never") return false;
    if (!stdin.isTTY || !stdout.isTTY) return true;
  
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await prompt.question(
        `Apply pending migrations (${formatPendingMigrationSummary(migrations)}) now? (y/N): `,
      )).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } finally {
      prompt.close();
    }
  }
  
  type EnsureMigrationsOptions = {
    autoApply?: boolean;
  };
  
  async function ensureMigrations(
    connectionString: string,
    label: string,
    opts?: EnsureMigrationsOptions,
  ): Promise<MigrationSummary> {
    const autoApply = opts?.autoApply === true;
    let state = await inspectMigrations(connectionString);
    if (state.status === "needsMigrations" && state.reason === "pending-migrations") {
      const repair = await reconcilePendingMigrationHistory(connectionString);
      if (repair.repairedMigrations.length > 0) {
        logger.warn(
          { repairedMigrations: repair.repairedMigrations },
          `${label} had drifted migration history; repaired migration journal entries from existing schema state.`,
        );
        state = await inspectMigrations(connectionString);
        if (state.status === "upToDate") return "already applied";
      }
    }
    if (state.status === "upToDate") return "already applied";
    if (state.status === "needsMigrations" && state.reason === "no-migration-journal-non-empty-db") {
      logger.warn(
        { tableCount: state.tableCount },
        `${label} has existing tables but no migration journal. Run migrations manually to sync schema.`,
      );
      const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
      if (!apply) {
        throw new Error(
          `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
            "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
        );
      }
  
      logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
      await applyPendingMigrations(connectionString);
      return "applied (pending migrations)";
    }
  
    const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
    if (!apply) {
      throw new Error(
        `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
          "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
      );
    }
  
    logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
    await applyPendingMigrations(connectionString);
    return "applied (pending migrations)";
  }
  
  function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase();
    return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
  }

  const LOCAL_BOARD_USER_ID = "local-board";
  const LOCAL_BOARD_USER_EMAIL = "local@agentdash.local";
  const LOCAL_BOARD_USER_NAME = "Board";
  
  async function ensureLocalTrustedBoardPrincipal(db: any): Promise<void> {
    const now = new Date();
    const existingUser = await db
      .select({ id: authUsers.id })
      .from(authUsers)
      .where(eq(authUsers.id, LOCAL_BOARD_USER_ID))
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  
    if (!existingUser) {
      await db.insert(authUsers).values({
        id: LOCAL_BOARD_USER_ID,
        name: LOCAL_BOARD_USER_NAME,
        email: LOCAL_BOARD_USER_EMAIL,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  
    const role = await db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, LOCAL_BOARD_USER_ID), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (!role) {
      await db.insert(instanceUserRoles).values({
        userId: LOCAL_BOARD_USER_ID,
        role: "instance_admin",
      });
    }
  
    const companyRows = await db.select({ id: companies.id }).from(companies);
    for (const company of companyRows) {
      const membership = await db
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, company.id),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, LOCAL_BOARD_USER_ID),
          ),
        )
        .then((rows: Array<{ id: string }>) => rows[0] ?? null);
      if (membership) continue;
      await db.insert(companyMemberships).values({
        companyId: company.id,
        principalType: "user",
        principalId: LOCAL_BOARD_USER_ID,
        status: "active",
        membershipRole: "admin",
      });
    }
  }
  
  let db;
  let pluginMigrationDb;
  let embeddedPostgres: EmbeddedPostgresInstance | null = null;
  let embeddedPostgresStartedByThisProcess = false;
  let migrationSummary: MigrationSummary = "skipped";
  let activeDatabaseConnectionString: string;
  let resolvedEmbeddedPostgresPort: number | null = null;
  let startupDbInfo:
    | { mode: "external-postgres"; connectionString: string }
    | { mode: "embedded-postgres"; dataDir: string; port: number };
  if (config.databaseUrl) {
    const migrationUrl = config.databaseMigrationUrl ?? config.databaseUrl;
    migrationSummary = await ensureMigrations(migrationUrl, "PostgreSQL");
  
    db = createDb(config.databaseUrl);
    pluginMigrationDb = config.databaseMigrationUrl ? createDb(config.databaseMigrationUrl) : db;
    logger.info("Using external PostgreSQL via DATABASE_URL/config");
    activeDatabaseConnectionString = config.databaseUrl;
    startupDbInfo = { mode: "external-postgres", connectionString: config.databaseUrl };
  } else {
    const moduleName = "embedded-postgres";
    let EmbeddedPostgres: EmbeddedPostgresCtor;
    try {
      const mod = await import(moduleName);
      EmbeddedPostgres = mod.default as EmbeddedPostgresCtor;
    } catch {
      throw new Error(
        "Embedded PostgreSQL mode requires dependency `embedded-postgres`. Reinstall dependencies (without omitting required packages), or set DATABASE_URL for external Postgres.",
      );
    }
  
    const dataDir = resolve(config.embeddedPostgresDataDir);
    const configuredPort = config.embeddedPostgresPort;
    let port = configuredPort;
    const logBuffer = createEmbeddedPostgresLogBuffer(120);
    const verboseEmbeddedPostgresLogs = process.env.PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE === "true";
    const appendEmbeddedPostgresLog = (message: unknown) => {
      logBuffer.append(message);
      if (!verboseEmbeddedPostgresLogs) {
        return;
      }
      const lines = typeof message === "string"
        ? message.split(/\r?\n/)
        : message instanceof Error
          ? [message.message]
          : [String(message ?? "")];
      for (const lineRaw of lines) {
        const line = lineRaw.trim();
        if (!line) continue;
        logger.info({ embeddedPostgresLog: line }, "embedded-postgres");
      }
    };
    const logEmbeddedPostgresFailure = (phase: "initialise" | "start", err: unknown) => {
      const recentLogs = logBuffer.getRecentLogs();
      if (recentLogs.length > 0) {
        logger.error(
          {
            phase,
            recentLogs,
            err,
          },
          "Embedded PostgreSQL failed; showing buffered startup logs",
        );
      }
    };
  
    if (config.databaseMode === "postgres") {
      logger.warn("Database mode is postgres but no connection string was set; falling back to embedded PostgreSQL");
    }
  
    const clusterVersionFile = resolve(dataDir, "PG_VERSION");
    const clusterAlreadyInitialized = existsSync(clusterVersionFile);
    const postmasterPidFile = resolve(dataDir, "postmaster.pid");
    const isPidRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  
    const getRunningPid = (): number | null => {
      if (!existsSync(postmasterPidFile)) return null;
      try {
        const pidLine = readFileSync(postmasterPidFile, "utf8").split("\n")[0]?.trim();
        const pid = Number(pidLine);
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (!isPidRunning(pid)) return null;
        return pid;
      } catch {
        return null;
      }
    };
  
    const runningPid = getRunningPid();
    if (runningPid) {
      logger.warn(`Embedded PostgreSQL already running; reusing existing process (pid=${runningPid}, port=${port})`);
    } else {
      const configuredAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${configuredPort}/postgres`;
      try {
        const actualDataDir = await getPostgresDataDirectory(configuredAdminConnectionString);
        if (
          typeof actualDataDir !== "string" ||
          resolve(actualDataDir) !== resolve(dataDir)
        ) {
          throw new Error("reachable postgres does not use the expected embedded data directory");
        }
        await ensurePostgresDatabase(configuredAdminConnectionString, "paperclip");
        logger.warn(
          `Embedded PostgreSQL appears to already be reachable without a pid file; reusing existing server on configured port ${configuredPort}`,
        );
      } catch {
        const detectedPort = await detectPort(configuredPort);
        if (detectedPort !== configuredPort) {
          logger.warn(`Embedded PostgreSQL port is in use; using next free port (requestedPort=${configuredPort}, selectedPort=${detectedPort})`);
        }
        port = detectedPort;
        logger.info(`Using embedded PostgreSQL because no DATABASE_URL set (dataDir=${dataDir}, port=${port})`);
        embeddedPostgres = new EmbeddedPostgres({
          databaseDir: dataDir,
          user: "paperclip",
          password: "paperclip",
          port,
          persistent: true,
          initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
          onLog: appendEmbeddedPostgresLog,
          onError: appendEmbeddedPostgresLog,
        });

        if (!clusterAlreadyInitialized) {
          try {
            await embeddedPostgres.initialise();
          } catch (err) {
            logEmbeddedPostgresFailure("initialise", err);
            throw formatEmbeddedPostgresError(err, {
              fallbackMessage: `Failed to initialize embedded PostgreSQL cluster in ${dataDir} on port ${port}`,
              recentLogs: logBuffer.getRecentLogs(),
            });
          }
        } else {
          logger.info(`Embedded PostgreSQL cluster already exists (${clusterVersionFile}); skipping init`);
        }

        if (existsSync(postmasterPidFile)) {
          logger.warn("Removing stale embedded PostgreSQL lock file");
          rmSync(postmasterPidFile, { force: true });
        }
        try {
          await embeddedPostgres.start();
        } catch (err) {
          logEmbeddedPostgresFailure("start", err);
          throw formatEmbeddedPostgresError(err, {
            fallbackMessage: `Failed to start embedded PostgreSQL on port ${port}`,
            recentLogs: logBuffer.getRecentLogs(),
          });
        }
        embeddedPostgresStartedByThisProcess = true;
      }
    }
  
    const embeddedAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
    const dbStatus = await ensurePostgresDatabase(embeddedAdminConnectionString, "paperclip");
    if (dbStatus === "created") {
      logger.info("Created embedded PostgreSQL database: paperclip");
    }
  
    const embeddedConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
    const shouldAutoApplyFirstRunMigrations = !clusterAlreadyInitialized || dbStatus === "created";
    if (shouldAutoApplyFirstRunMigrations) {
      logger.info("Detected first-run embedded PostgreSQL setup; applying pending migrations automatically");
    }
    migrationSummary = await ensureMigrations(embeddedConnectionString, "Embedded PostgreSQL", {
      autoApply: shouldAutoApplyFirstRunMigrations,
    });
  
    db = createDb(embeddedConnectionString);
    pluginMigrationDb = db;
    logger.info("Embedded PostgreSQL ready");
    activeDatabaseConnectionString = embeddedConnectionString;
    resolvedEmbeddedPostgresPort = port;
    startupDbInfo = { mode: "embedded-postgres", dataDir, port };
  }
  
  // O1/O3 (2026-08-16): both database branches have run — the sink can
  // persist and the alerter can subscribe. Order matters: the sink first, so
  // an alerter failure during startup has somewhere to be recorded.
  initErrorSink(db);
  startAlerter();

  if (config.deploymentMode === "local_trusted" && !isLoopbackHost(config.host)) {
    throw new Error(
      `local_trusted mode requires loopback host binding (received: ${config.host}). ` +
        "Use authenticated mode for non-loopback deployments.",
    );
  }
  
  if (config.deploymentMode === "local_trusted" && config.deploymentExposure !== "private") {
    throw new Error("local_trusted mode only supports private exposure");
  }
  
  if (config.deploymentMode === "authenticated") {
    if (config.authBaseUrlMode === "explicit" && !config.authPublicBaseUrl) {
      throw new Error("auth.baseUrlMode=explicit requires auth.publicBaseUrl");
    }
    if (config.deploymentExposure === "public") {
      if (config.authBaseUrlMode !== "explicit") {
        throw new Error("authenticated public exposure requires auth.baseUrlMode=explicit");
      }
      if (!config.authPublicBaseUrl) {
        throw new Error("authenticated public exposure requires auth.publicBaseUrl");
      }
    }
  }

  const requestedListenPort = config.port;
  const listenPort = await detectPort(requestedListenPort);
  if (config.authBaseUrlMode === "explicit" && config.authPublicBaseUrl) {
    const { rewritePublicBaseUrlPort } = await import("./auth/public-base-url.js");
    config.authPublicBaseUrl = rewritePublicBaseUrlPort(config.authPublicBaseUrl, {
      requestedPort: requestedListenPort,
      listenPort,
    });
  }
  // AgentDash (#954): let link minting see the config-resolved public URL —
  // including one that lives only in the config file's auth.publicBaseUrl,
  // which the env vars below never name. In declared mode the registered URL
  // is the canonical origin, so PAPERCLIP_ORIGINS keeps priority over a
  // deprecated alias or the config file. Authenticated mode re-registers
  // below once the trusted set is resolved.
  registerBootOriginState({ config });
  
  let authReady = config.deploymentMode === "local_trusted";
  let betterAuthHandler: RequestHandler | undefined;
  let resolveSession:
    | ((req: ExpressRequest) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  let resolveSessionFromHeaders:
    | ((headers: Headers) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  // AgentDash: MCP-native signup — server-side user creation for
  // POST /api/onboarding/mcp-signup. Only wired in authenticated mode where
  // a Better Auth instance exists; without it the route answers 503.
  let mcpSignupCreateUser:
    | ((input: { name: string; email: string; password: string; claimAttempt?: string }) => Promise<{ userId: string | null }>)
    | undefined;
  // AgentDash: MCP-native first login — captures the one-time password-reset
  // URL for the founding user so the MCP journey can return a browser-login
  // link. Only wired in authenticated mode (needs the Better Auth instance).
  let mcpSignupCaptureResetUrl:
    | ((email: string) => Promise<string | null>)
    | undefined;
  if (config.deploymentMode === "local_trusted") {
    await ensureLocalTrustedBoardPrincipal(db as any);
  }
  if (config.deploymentMode === "authenticated") {
    const {
      createSchemeAwareBetterAuth,
      createSchemeAwareBetterAuthHandler,
      requestSchemeFromExpress,
      requestSchemeFromHeaders,
      resolveAuthTrustedOrigins,
      resolveBetterAuthSession,
      resolveBetterAuthSessionFromHeaders,
      capturePasswordResetUrl,
    } = await import("./auth/better-auth.js");
    // AgentDash (#547): declared origins when PAPERCLIP_CANONICAL_ORIGIN /
    // PAPERCLIP_ORIGINS are set, the previous hostname derivation otherwise.
    const trusted = resolveAuthTrustedOrigins(config, { listenPort });
    const effectiveTrustedOrigins = trusted.origins;
    // AgentDash (launch lane D): legacy mode no longer mints from the
    // allowed-hostnames cross-product; the shared helper registers both the
    // minting set and the configured public URL, same as the early call above
    // but with the real trusted-origin resolution. See `mintingOriginsForBoot`.
    registerBootOriginState({ config, trusted });
    logger.info(
      {
        authBaseUrlMode: config.authBaseUrlMode,
        authPublicBaseUrl: config.authPublicBaseUrl ?? null,
        originsMode: trusted.mode,
        canonicalOrigin: configuredPublicBaseUrl() ?? null,
        trustedOrigins: effectiveTrustedOrigins,
        trustedOriginsSource: trusted.source,
        secureCookies: trusted.mode === "declared" ? "per-request-scheme" : "fixed",
      },
      "Authenticated mode auth origin configuration",
    );
    // AgentDash (#547): say at boot when the address links are minted from
    // cannot reach its readers — a warning, never a refusal, since a
    // genuinely LAN-only deployment is legitimate.
    const originReport = originBootReport({
      canonical: configuredPublicBaseUrl(),
      declaredOrigins: config.declaredOrigins,
      allowedHostnames: config.allowedHostnames,
      authPublicBaseUrl: config.authPublicBaseUrl,
      env: process.env,
      ssoProviders: Object.keys((await import("./auth/social-providers.js")).buildSocialProviders()),
    });
    for (const warning of originReport.warnings) logger.warn({ originsMode: trusted.mode }, `[origins] ${warning}`);
    for (const note of originReport.info) logger.info({ originsMode: trusted.mode }, `[origins] ${note}`);
    // AgentDash (Phase E): the auto-bootstrap auth hook is dropped in v2.
    // Fresh signups now flow through /company-create → /assess?onboarding=1
    // → /cos in the SPA (see ui/src/pages/Auth.tsx onSuccess and
    // ui/src/pages/CompanyCreate.tsx). The hook only runs in `authenticated`
    // deployment mode — server/src/index.ts:486-488 short-circuits
    // local_trusted before createBetterAuthInstance is ever called, so
    // local_trusted bootstrap (ensureLocalTrustedBoardPrincipal) is OUT OF
    // SCOPE for this change and follows a different code path.
    //
    // Behind a one-release-window rollback flag: setting
    // AGENTDASH_LEGACY_AUTH_AUTOBOOTSTRAP=true re-arms the legacy hook so
    // operators can fall back if the SPA-driven flow regresses. Default off.
    // Removal calendar reminder: 2026-05-24 (two stable weeks after Phase E).
    const legacyAutoBootstrap =
      process.env.AGENTDASH_LEGACY_AUTH_AUTOBOOTSTRAP === "true";
    const onUserCreated = legacyAutoBootstrap
      ? async (user: { id: string; email: string; name: string | null }) => {
          const services = await import("./services/index.js");
          const tierPolicy = await import("./services/tier-policy.js");
          const { authUsers } = await import("@paperclipai/db");
          const { eq } = await import("drizzle-orm");
          const orchestratorServices = (dbOrTx: any) => ({
            access: services.accessService(dbOrTx),
            companies: services.companyService(dbOrTx),
            agents: services.agentService(dbOrTx),
            instructions: services.agentInstructionsService(),
            conversations: services.conversationService(dbOrTx),
            users: {
              getById: async (id: string) => {
                const rows = await dbOrTx
                  .select()
                  .from(authUsers)
                  .where(eq(authUsers.id, id));
                return rows[0] ?? null;
              },
            },
          });
          const orch = services.onboardingOrchestrator({
            ...orchestratorServices(db as any),
            tierCapacity: {
              withCompanyLock: (companyId, work) =>
                tierPolicy.withCompanyTierCapacityLock(db as any, companyId, (tx) =>
                  work(orchestratorServices(tx)),
                ),
              capacityDepsFor: (scoped) => ({
                getCompany: async (id) => {
                  const company = await scoped.companies.getById(id);
                  return { planTier: company?.planTier ?? "free" };
                },
                counts: {
                  humans: async (companyId) =>
                    (await scoped.access.listActiveUserMemberships(companyId)).length,
                  agents: async (companyId) =>
                    scoped.agents.countBillable(companyId),
                },
              }),
            },
          });
          const result = await orch.bootstrap(user.id);
          logger.info(
            { userId: user.id, companyId: result.companyId, cosAgentId: result.cosAgentId },
            "[auth] bootstrapped workspace for new sign-up (legacy autoboot flag enabled)",
          );
        }
      : undefined;
    if (!legacyAutoBootstrap) {
      logger.info(
        { deploymentMode: "authenticated" },
        "[auth] auto-bootstrap on signup is disabled (v2 flow); set AGENTDASH_LEGACY_AUTH_AUTOBOOTSTRAP=true to re-enable",
      );
    }
    const authPair = createSchemeAwareBetterAuth(
      db as any,
      config,
      effectiveTrustedOrigins,
      onUserCreated ? { onUserCreated } : undefined,
    );
    const auth = authPair.primary;
    betterAuthHandler = createSchemeAwareBetterAuthHandler(authPair);
    resolveSession = (req) => resolveBetterAuthSession(authPair.forScheme(requestSchemeFromExpress(req)), req);
    // AgentDash: MCP-native signup — expose Better Auth's server-side
    // sign-up so the founding user can be created without a browser form.
    // The password never leaves the route handler that generated it.
    mcpSignupCreateUser = async (input) => {
      const result = (await auth.api.signUpEmail({
        body: { name: input.name, email: input.email, password: input.password },
        // AgentDash (#767 review): the claim attempt the route took, for the user.create.before hook.
        ...(input.claimAttempt ? { headers: new Headers({ [CLAIM_ATTEMPT_HEADER]: input.claimAttempt }) } : {}),
      })) as { user?: { id?: string } } | null | undefined;
      return { userId: result?.user?.id ?? null };
    };
    // AgentDash: MCP-native first login — wire the reset-URL capture so the
    // MCP signup response carries a browser-login link (no email dependency).
    mcpSignupCaptureResetUrl = (email) => capturePasswordResetUrl(auth, email);
    resolveSessionFromHeaders = (headers) =>
      resolveBetterAuthSessionFromHeaders(authPair.forScheme(requestSchemeFromHeaders(headers)), headers);
    await initializeBoardClaimChallenge(db as any, { deploymentMode: config.deploymentMode });
    authReady = true;
  }

  if (resolvedEmbeddedPostgresPort !== null && resolvedEmbeddedPostgresPort !== config.embeddedPostgresPort) {
    config.embeddedPostgresPort = resolvedEmbeddedPostgresPort;
  }
  maybePersistWorktreeRuntimePorts({
    serverPort: listenPort,
    databasePort: resolvedEmbeddedPostgresPort,
  });
  const uiMode = config.uiDevMiddleware ? "vite-dev" : config.serveUi ? "static" : "none";
  const storageService = createStorageServiceFromConfig(config);
  const feedback = feedbackService(db as any, {
    shareClient: createFeedbackTraceShareClientFromConfig(config),
  });
  const backupSettingsSvc = instanceSettingsService(db);
  let databaseBackupInFlight = false;
  const runServerDatabaseBackup = async (
    trigger: InstanceDatabaseBackupTrigger,
  ): Promise<InstanceDatabaseBackupRunResult | null> => {
    if (databaseBackupInFlight) {
      const message = "Database backup already in progress";
      if (trigger === "scheduled") {
        logger.warn("Skipping scheduled database backup because a previous backup is still running");
        return null;
      }
      throw conflict(message);
    }

    databaseBackupInFlight = true;
    const startedAt = new Date();
    const startedAtMs = Date.now();
    const label = trigger === "scheduled" ? "Automatic" : "Manual";
    try {
      logger.info({ backupDir: config.databaseBackupDir, trigger }, `${label} database backup starting`);
      // Read retention from Instance Settings (DB) so changes take effect without restart.
      const generalSettings = await backupSettingsSvc.getGeneral();
      const retention = generalSettings.backupRetention;

      const result = await runDatabaseBackup({
        connectionString: activeDatabaseConnectionString,
        backupDir: config.databaseBackupDir,
        retention,
        filenamePrefix: "paperclip",
      });
      const finishedAt = new Date();
      const response: InstanceDatabaseBackupRunResult = {
        ...result,
        trigger,
        backupDir: config.databaseBackupDir,
        retention,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: Date.now() - startedAtMs,
      };
      logger.info(
        {
          backupFile: result.backupFile,
          sizeBytes: result.sizeBytes,
          prunedCount: result.prunedCount,
          backupDir: config.databaseBackupDir,
          retention,
          trigger,
          durationMs: response.durationMs,
        },
        `${label} database backup complete: ${formatDatabaseBackupResult(result)}`,
      );
      return response;
    } catch (err) {
      logger.error({ err, backupDir: config.databaseBackupDir, trigger }, `${label} database backup failed`);
      throw err;
    } finally {
      databaseBackupInFlight = false;
    }
  };
  const pluginWorkerManager = createPluginWorkerManager();
  const app = await createApp(db as any, {
    uiMode,
    serverPort: listenPort,
    storageService,
    feedbackExportService: feedback,
    // AgentDash (GH #733): the control plane's off-box backup export (needs AGENTDASH_BACKUP_TOKEN).
    backupExportService: createBackupExportService({ db: db as any, connectionString: () => activeDatabaseConnectionString }),
    databaseBackupService: {
      runManualBackup: async () => {
        const result = await runServerDatabaseBackup("manual");
        if (!result) {
          throw conflict("Database backup already in progress");
        }
        return result;
      },
    },
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    allowedHostnames: config.allowedHostnames,
    bindHost: config.host,
    authReady,
    companyDeletionEnabled: config.companyDeletionEnabled,
    pluginUiPublicBaseUrl: config.authPublicBaseUrl,
    pluginMigrationDb: pluginMigrationDb as any,
    betterAuthHandler,
    resolveSession,
    // AgentDash: MCP-native signup (POST /api/onboarding/mcp-signup)
    mcpSignupCreateUser,
    mcpSignupCaptureResetUrl,
    pluginWorkerManager,
    // AgentDash: corp-email requirement removed at user request
    // (2026-05-03) — applies to both Free and Pro tiers, so gmail/yahoo/
    // outlook etc. can sign up freely. Originally introduced in AGE-60
    // to gate Pro deployments behind a "work email" check.
    //
    // The toggle is preserved as an env-var escape hatch for self-hosters
    // who want the old behavior back without a code change. Set
    // AGENTDASH_REQUIRE_CORP_EMAIL=true on the server to re-enforce.
    requireCorpEmail: process.env.AGENTDASH_REQUIRE_CORP_EMAIL === "true",
    // AgentDash (#743 review): hosted boxes set this — the invite guard then
    // runs invite-only (Better Auth's own disableSignUp stays off).
    authDisableSignUp: config.authDisableSignUp,
  });
  const server = createServer(app as unknown as Parameters<typeof createServer>[0]);

  // Increase keep-alive timeouts to safely outlive default idle timeouts
  // of common reverse proxies and load balancers (like AWS ALB, Nginx, or Traefik).
  // This prevents intermittent 502/ECONNRESET errors caused by Node's 5s default.
  server.keepAliveTimeout = 185000;
  server.headersTimeout = 186000;
  
  if (listenPort !== requestedListenPort) {
    logger.warn(`Requested port is busy; using next free port (requestedPort=${requestedListenPort}, selectedPort=${listenPort})`);
  }
  
  const runtimeListenHost = config.host;
  const runtimeApiUrl = choosePrimaryRuntimeApiUrl({
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  const configuredApiUrl = process.env.PAPERCLIP_API_URL?.trim() || runtimeApiUrl;
  const runtimeApiCandidates = buildRuntimeApiCandidateUrls({
    preferredApiUrl: configuredApiUrl,
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  process.env.PAPERCLIP_LISTEN_HOST = runtimeListenHost;
  process.env.PAPERCLIP_LISTEN_PORT = String(listenPort);
  process.env.PAPERCLIP_RUNTIME_API_URL = runtimeApiUrl;
  process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = JSON.stringify(runtimeApiCandidates);
  process.env.PAPERCLIP_API_URL = configuredApiUrl;
  
  setupLiveEventsWebSocketServer(server, db as any, {
    deploymentMode: config.deploymentMode,
    resolveSessionFromHeaders,
  });

  // AgentDash (#725): the Hermes provider key follows the company secret.
  startHermesProviderReconcile(db as any);

  void reconcilePersistedRuntimeServicesOnStartup(db as any)
    .then((result) => {
      if (result.reconciled > 0) {
        logger.warn(
          { reconciled: result.reconciled },
          "reconciled persisted runtime services from a previous server process",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of persisted runtime services failed");
    });
  
  if (config.heartbeatSchedulerEnabled) {
    const heartbeat = heartbeatService(db as any, { pluginWorkerManager });
    const routines = routineService(db as any, { pluginWorkerManager });
  
    // Reap orphaned running runs at startup while in-memory execution state is empty,
    // then resume any persisted queued runs that were waiting on the previous process.
    void heartbeat
      .reapOrphanedRuns()
      .then(() => heartbeat.promoteDueScheduledRetries())
      .then(async (promotion) => {
        await heartbeat.resumeQueuedRuns();
        const reconciled = await heartbeat.reconcileStrandedAssignedIssues();
        if (
          promotion.promoted > 0 ||
          reconciled.assignmentDispatched > 0 ||
          reconciled.dispatchRequeued > 0 ||
          reconciled.continuationRequeued > 0 ||
          reconciled.escalated > 0 ||
          reconciled.recoveryBudgetReblocked > 0
        ) {
          logger.warn(
            { promotedScheduledRetries: promotion.promoted, promotedScheduledRetryRunIds: promotion.runIds, ...reconciled },
            "startup heartbeat recovery changed assigned issue state",
          );
        }
      })
      .then(async () => {
        const reconciled = await heartbeat.reconcileIssueGraphLiveness();
        if (reconciled.escalationsCreated > 0) {
          logger.warn({ ...reconciled }, "startup issue-graph liveness reconciliation created escalations");
        }
      })
      .then(async () => {
        const scanned = await heartbeat.scanSilentActiveRuns();
        if (scanned.created > 0 || scanned.escalated > 0) {
          logger.warn({ ...scanned }, "startup active-run output watchdog created review work");
        }
      })
      .then(async () => {
        const reviewed = await heartbeat.reconcileProductivityReviews();
        if (reviewed.created > 0 || reviewed.updated > 0 || reviewed.failed > 0) {
          logger.warn({ ...reviewed }, "startup productivity reconciliation created or updated review work");
        }
      })
      .catch((err) => {
        logger.error({ err }, "startup heartbeat recovery failed");
      });
    setInterval(() => {
      void heartbeat
        .tickTimers(new Date())
        .then((result) => {
          if (result.enqueued > 0) {
            logger.info({ ...result }, "heartbeat timer tick enqueued runs");
          }
        })
        .catch((err) => {
          logger.error({ err }, "heartbeat timer tick failed");
        });

      void routines
        .tickScheduledTriggers(new Date())
        .then((result) => {
          if (result.triggered > 0) {
            logger.info({ ...result }, "routine scheduler tick enqueued runs");
          }
        })
        .catch((err) => {
          logger.error({ err }, "routine scheduler tick failed");
        });
  
      // Periodically reap orphaned runs (5-min staleness threshold) and make sure
      // persisted queued work is still being driven forward.
      void heartbeat
        .reapOrphanedRuns({ staleThresholdMs: 5 * 60 * 1000 })
        .then(() => heartbeat.promoteDueScheduledRetries())
        .then(async (promotion) => {
          await heartbeat.resumeQueuedRuns();
          const reconciled = await heartbeat.reconcileStrandedAssignedIssues();
          if (
            promotion.promoted > 0 ||
            reconciled.assignmentDispatched > 0 ||
            reconciled.dispatchRequeued > 0 ||
            reconciled.continuationRequeued > 0 ||
            reconciled.escalated > 0 ||
            reconciled.recoveryBudgetReblocked > 0
          ) {
            logger.warn(
              { promotedScheduledRetries: promotion.promoted, promotedScheduledRetryRunIds: promotion.runIds, ...reconciled },
              "periodic heartbeat recovery changed assigned issue state",
            );
          }
        })
        .then(async () => {
          const reconciled = await heartbeat.reconcileIssueGraphLiveness();
          if (reconciled.escalationsCreated > 0) {
            logger.warn({ ...reconciled }, "periodic issue-graph liveness reconciliation created escalations");
          }
        })
        .then(async () => {
          const scanned = await heartbeat.scanSilentActiveRuns();
          if (scanned.created > 0 || scanned.escalated > 0) {
            logger.warn({ ...scanned }, "periodic active-run output watchdog created review work");
          }
        })
        // AgentDash (OBS-5, #698): first-output deadline (shadow by default).
        // Isolated so a failure here never skips the rest of the tick.
        .then(async () => {
          try {
            await heartbeat.enforceFirstOutputDeadlines();
          } catch (err) {
            logger.error({ err }, "first-output deadline check failed");
          }
        })
        .then(async () => {
          const reviewed = await heartbeat.reconcileProductivityReviews();
          if (reviewed.created > 0 || reviewed.updated > 0 || reviewed.failed > 0) {
            logger.warn({ ...reviewed }, "periodic productivity reconciliation created or updated review work");
          }
        })
        .catch((err) => {
          logger.error({ err }, "periodic heartbeat recovery failed");
        });
    }, config.heartbeatSchedulerIntervalMs);
  }

  const runHealerEnabled = process.env.RUN_HEALER_ENABLED !== "false";
  const runHealerScanIntervalMs = (() => {
    const raw = process.env.RUN_HEALER_SCAN_INTERVAL_MS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 5 * 60 * 1000;
  })();
  let runHealerHandle: ReturnType<typeof setInterval> | null = null;
  if (!runHealerEnabled) {
    logger.info({ reason: "RUN_HEALER_ENABLED=false" }, "run_healer: schedule skipped");
  } else {
    const healer = runHealerService(db as any, {
      enabled: true,
      scanIntervalMs: runHealerScanIntervalMs,
    });
    logger.info({ intervalMs: runHealerScanIntervalMs }, "run_healer: schedule enabled");
    runHealerHandle = setInterval(() => {
      void healer.scan().catch((err) => {
        logger.error({ err }, "run_healer: scheduled scan failed");
      });
    }, runHealerScanIntervalMs);
    runHealerHandle.unref?.();
  }
  
  // AgentDash: Company Evaluator — ingest on its own interval, on unless
  // AGENTDASH_EVALUATION_INGEST_ENABLED=false. Reads control-plane rows into the
  // append-only ledger that agent and milestone cards are computed from; never
  // on the heartbeat scheduler tick and never on the request path (spec §11).
  // A company whose ledger was never filled gets its history on the first
  // scheduled pass (bounded; see `scheduledPass` in services/evaluation/ingest.ts).
  const evaluationIngestEnabled = process.env.AGENTDASH_EVALUATION_INGEST_ENABLED !== "false";
  const evaluationIngestIntervalMs = (() => {
    const parsed = Number(process.env.AGENTDASH_EVALUATION_INGEST_INTERVAL_MS);
    const floor = 60 * 1000;
    return Number.isFinite(parsed) && parsed >= floor ? parsed : 5 * 60 * 1000;
  })();
  let evaluationIngestHandle: ReturnType<typeof setInterval> | null = null;
  // AgentDash (Company Evaluator, Milestone 3): the shadow-mode snapshot cadence — store a card for every
  // open project and bring review items up to date. Off unless AGENTDASH_EVALUATION_SNAPSHOT_ENABLED=true;
  // interval floor one hour, default one day. Deterministic; no model call.
  const evaluationSnapshotEnabled = process.env.AGENTDASH_EVALUATION_SNAPSHOT_ENABLED === "true";
  const evaluationSnapshotIntervalMs = (() => {
    const parsed = Number(process.env.AGENTDASH_EVALUATION_SNAPSHOT_INTERVAL_MS);
    const floor = 60 * 60 * 1000;
    return Number.isFinite(parsed) && parsed >= floor ? parsed : 24 * 60 * 60 * 1000;
  })();
  let evaluationSnapshotHandle: ReturnType<typeof setInterval> | null = null;
  if (evaluationSnapshotEnabled) {
    // Loaded only when enabled: the cadence pulls in the issue and project services, which nothing else on the
    // startup path needs, and partial database mocks in startup tests never see them.
    const { evaluationSnapshotCadence } = await import("./services/evaluation/schedule.js");
    const cadence = evaluationSnapshotCadence(db);
    logger.info({ intervalMs: evaluationSnapshotIntervalMs }, "evaluation_snapshot: schedule enabled");
    evaluationSnapshotHandle = setInterval(() => {
      void cadence
        .run()
        .then((r) => logger.info({ companies: r.companies, milestones: r.milestones, cards: r.cards, reviewItemsCreated: r.reviewItemsCreated, reviewItemsUpdated: r.reviewItemsUpdated, failures: r.failures.length }, "evaluation_snapshot: pass"))
        .catch((err) => logger.error({ err }, "evaluation_snapshot: pass failed"));
    }, evaluationSnapshotIntervalMs);
    evaluationSnapshotHandle.unref?.();
  }
  if (!evaluationIngestEnabled) {
    logger.info({ reason: "AGENTDASH_EVALUATION_INGEST_ENABLED=false" }, "evaluation_ingest: schedule skipped");
  } else {
    const ingest = evaluationIngest(db);
    logger.info({ intervalMs: evaluationIngestIntervalMs }, "evaluation_ingest: schedule enabled");
    evaluationIngestHandle = setInterval(() => {
      void ingest
        .tickAll()
        .then((stats) => {
          const inserted = stats.reduce((n, s) => n + s.inserted, 0);
          const scanned = stats.reduce((n, s) => n + s.scanned, 0);
          // A company's pass may be several ticks: the pass total, and the longest single tick (the lock hold the statement timeout bounds).
          const maxMs = stats.reduce((m, s) => Math.max(m, s.durationMs), 0);
          const maxTickMs = stats.reduce((m, s) => Math.max(m, s.maxTickMs), 0);
          const maxPasses = stats.reduce((m, s) => Math.max(m, s.passes), 0);
          // Companies whose history is still being read: the next pass goes on from the cursor.
          const catchingUp = stats.filter((s) => !s.caughtUp).length;
          // Ingest lag (now minus the oldest event time inserted this tick) is the shadow run's health gauge.
          const maxLagMs = stats.reduce<number | null>((m, s) => (s.maxLagMs == null ? m : Math.max(m ?? 0, s.maxLagMs)), null);
          logger.info({ companies: stats.length, scanned, inserted, maxDurationMs: maxMs, maxTickMs, maxPasses, catchingUp, maxLagMs }, "evaluation_ingest: tick");
        })
        .catch((err) => {
          logger.error({ err }, "evaluation_ingest: scheduled tick failed");
        });
    }, evaluationIngestIntervalMs);
    evaluationIngestHandle.unref?.();
  }

  // O4/O6 (2026-08-16): the health checks run on a clock, not only when
  // polled — a stale backup or a filling disk emits a signal within the half
  // hour instead of waiting for someone to look.
  {
    const healthSignalHandle = setInterval(() => {
      void computeHealthChecks(db)
        .then((checks) => {
          if (checks.backup && !checks.backup.ok) {
            emitSignal({
              kind: "backup_stale",
              summary: checks.backup.latestAt
                ? `newest backup is ${checks.backup.ageHours}h old`
                : "no backups found in the backup directory",
              detail: { latestAt: checks.backup.latestAt, ageHours: checks.backup.ageHours },
            });
          }
          if (!checks.disk.ok) {
            emitSignal({
              kind: "disk_low",
              summary: `disk free below threshold: ${(checks.disk.freeBytes / 1e9).toFixed(1)} GB left`,
              detail: { freeBytes: checks.disk.freeBytes },
            });
          }
          if (!checks.runs.ok) {
            emitSignal({
              kind: "run_stuck",
              summary: `${checks.runs.stuck} run(s) stuck in a live state for over 2h`,
              detail: { stuck: checks.runs.stuck },
            });
          }
        })
        .catch((err) => {
          logger.warn({ err }, "periodic health check failed");
        });
    }, 30 * 60 * 1000);
    healthSignalHandle.unref?.();
  }

  /**
   * Steward webhook delivery: push the inbox digest to each registered
   * webhook when that person's durable log advances. Every minute, and cheap
   * when quiet — one max(seq) comparison per live webhook, and a sweep with
   * zero webhooks touches one small table. Runs unconditionally because the
   * webhooks table is the on/off switch: no registrations, no work.
   */
  {
    const { stewardWebhooksService } = await import("./services/steward-webhooks.js");
    const webhookSweep = stewardWebhooksService(db);
    // AgentDash (#547): a Teams card is read away from any request — canonical.
    const approvalsBaseUrl =
      (config.declaredOrigins ? configuredPublicBaseUrl() : undefined)
      ?? process.env.PAPERCLIP_PUBLIC_URL
      ?? config.authPublicBaseUrl
      ?? null;
    const webhookHandle = setInterval(() => {
      void webhookSweep.sweep({ approvalsBaseUrl }).catch((err) => {
        logger.warn({ err }, "steward webhook sweep failed");
      });
    }, 60 * 1000);
    webhookHandle.unref?.();
  }

  /**
   * External job waits (YARA-19): read Launch Studio job receipts for waited-on
   * projects and hand finished jobs back to the waiting assignee. Runs once at
   * start (recovering a read or a wake a restart interrupted) and every
   * `intervalSec`. Off unless AGENTDASH_LAUNCH_STUDIO_RECEIPTS is configured;
   * pending wakes are still finished either way.
   */
  if (config.heartbeatSchedulerEnabled) {
    const { parseLaunchStudioReceiptsConfig, pollLaunchStudioReceipts } = await import("./services/launch-studio-receipts.js");
    const { externalJobWaitService } = await import("./services/external-job-waits.js");
    const launchStudio = parseLaunchStudioReceiptsConfig(process.env.AGENTDASH_LAUNCH_STUDIO_RECEIPTS);
    const externalJobWaits = externalJobWaitService(db as any, { heartbeat: heartbeatService(db as any, { pluginWorkerManager }) });
    let polling = false;
    const pollExternalJobs = () => {
      if (polling) return;
      polling = true;
      const pass = launchStudio
        ? pollLaunchStudioReceipts({ config: launchStudio, waits: externalJobWaits })
        : externalJobWaits.dispatchPendingWakes();
      void pass
        .catch((err) => logger.warn({ err }, "external job wait poll failed"))
        .finally(() => { polling = false; });
    };
    pollExternalJobs();
    const externalJobHandle = setInterval(pollExternalJobs, (launchStudio?.intervalSec ?? 60) * 1000);
    externalJobHandle.unref?.();
  }

  /**
   * Inbox email: a pointer-only email to a person when an agent's question or
   * an approval starts waiting on them, at most one per person per 15 minutes.
   * Every minute; the sweep is a no-op (logged once) unless
   * AGENTDASH_INBOX_EMAIL=true and RESEND_API_KEY are both set, and its
   * batching state lives in steward_email_notices.
   */
  {
    const { stewardInboxEmailService } = await import("./services/steward-inbox-email.js");
    const inboxEmail = stewardInboxEmailService(db as any, {
      publicBaseUrl:
        (config.declaredOrigins ? configuredPublicBaseUrl() : undefined)
        ?? process.env.PAPERCLIP_PUBLIC_URL
        ?? config.authPublicBaseUrl
        ?? null,
    });
    const inboxEmailHandle = setInterval(() => {
      void inboxEmail.sweep().catch((err) => {
        logger.warn({ err }, "inbox email sweep failed");
      });
    }, 60 * 1000);
    inboxEmailHandle.unref?.();
  }

  // AgentDash admin powers (part 2): the batch sweeper. A running batch whose
  // runner stopped (restart, crash) becomes interrupted — items being sent
  // become unknown and are never resent — and expired previews are marked.
  // Conditional updates, so more than one replica is safe.
  {
    const { sweepBatches } = await import("./services/batch/sweeper.js");
    const { BATCH_SWEEP_INTERVAL_MS } = await import("@paperclipai/shared");
    const sweep = () => {
      void sweepBatches(db as any).catch((err) => {
        logger.warn({ err }, "batch sweep failed");
      });
    };
    sweep();
    setInterval(sweep, BATCH_SWEEP_INTERVAL_MS).unref?.();
  }

  // AgentDash (human control plane, review P2 #859): retention sweep for
  // human action handles, which carry answer text in payload/result.
  {
    const { humanActionHandleService } = await import("./services/human-action-handles.js");
    const handles = humanActionHandleService(db as any);
    const sweepHandles = () => {
      void handles.sweep().catch((err) => {
        logger.warn({ err }, "human action handle sweep failed");
      });
    };
    sweepHandles();
    setInterval(sweepHandles, 60 * 60 * 1000).unref?.();
  }

  // AgentDash (co-worker slice 5): files a person's session uploaded for a
  // send-back or a request that was never confirmed are deleted after the
  // handle expires. Every ten minutes; a quiet instance has no rows to read.
  {
    const { startBridgeStagedFileSweep } = await import("./services/bridge-staged-files.js");
    startBridgeStagedFileSweep(db as any, storageService);
  }

  // AgentDash (document access, slice 6b): run events and run-log files of
  // agents in companies with document_access_enabled are purged after
  // AGENTDASH_DOCUMENT_RUN_RETENTION_DAYS (default 30). Hourly, like the
  // retention sweep above; a company without the flag is never touched.
  {
    const { startDocumentRunRetention } = await import("./services/document-run-retention.js");
    startDocumentRunRetention(db as any);
  }

  if (config.databaseBackupEnabled) {
    const backupIntervalMs = config.databaseBackupIntervalMinutes * 60 * 1000;

    logger.info(
      {
        intervalMinutes: config.databaseBackupIntervalMinutes,
        retentionSource: "instance-settings-db",
        backupDir: config.databaseBackupDir,
      },
      "Automatic database backups enabled",
    );
    setInterval(() => {
      void runServerDatabaseBackup("scheduled").catch(() => {
        // runServerDatabaseBackup already logs the failure with context.
      });
    }, backupIntervalMs);
  }
  
  // Wait for external adapters to finish loading before accepting requests.
  // Without this, adapter type validation (assertKnownAdapterType) would
  // reject valid external adapter types during the startup loading window.
  const { waitForExternalAdapters } = await import("./adapters/registry.js");
  await waitForExternalAdapters();

  // AgentDash: goals-eval-hitl
  // Start the verdict ↔ approval bridge watcher (caller-only listener on the
  // existing LiveEvents bus; never edits server/src/services/approvals.ts).
  const { verdictsService, verdictApprovalBridge } = await import("./services/index.js");
  const verdictApprovalBridgeSvc = verdictApprovalBridge(db as any, {
    verdicts: verdictsService(db as any),
  });
  const stopVerdictApprovalBridge = verdictApprovalBridgeSvc.startWatcher();

  // AgentDash: goals-eval-hitl — the review-cycle sweep. `enqueueForReview`,
  // reviewer activation/resume, and `terminate`/`remove` all distribute or
  // free queue items at the moment they happen; this tick is the backstop:
  // it assigns anything still unassigned to a runnable reviewer and escalates
  // items past their verdict SLA (AGENTDASH_VERDICT_ESCALATE_AFTER_MS,
  // default 24h). Default cadence 60s; override with
  // AGENTDASH_REVIEW_CYCLE_INTERVAL_MS (floor 15s) for tests/manual exercise.
  const reviewCycleIntervalMs = (() => {
    const parsed = Number(process.env.AGENTDASH_REVIEW_CYCLE_INTERVAL_MS);
    const floor = 15 * 1000;
    return Number.isFinite(parsed) && parsed >= floor ? parsed : 60 * 1000;
  })();
  // GH #701: declared at startup scope so the shutdown handler below can
  // clear the interval (mirrors the runHealerHandle pattern).
  let reviewCycleHandle: ReturnType<typeof setInterval> | null = null;
  {
    const {
      companyService,
      cosReviewerAutoHire,
      cosVerdictOrchestrator,
      featureFlagsService,
    } = await import("./services/index.js");
    const reviewCycleCompanies = companyService(db as any);
    const reviewCycleOrchestrator = cosVerdictOrchestrator(db as any, {
      verdicts: verdictsService(db as any),
      featureFlags: featureFlagsService(db as any),
      autoHire: cosReviewerAutoHire(db as any),
    });
    logger.info({ intervalMs: reviewCycleIntervalMs }, "cos_review_cycle: schedule enabled");
    // GH #701: one company's failed tick is caught per company below, so a
    // single broken tenant no longer skips the rest of the sweep.
    reviewCycleHandle = setInterval(() => {
      void reviewCycleCompanies
        .list()
        .then(async (companies) => {
          for (const company of companies) {
            try {
              await reviewCycleOrchestrator.runReviewCycle(company.id);
            } catch (err) {
              // Per-company isolation: log and continue with the next
              // company instead of aborting the whole sweep.
              logger.error(
                { err, companyId: company.id },
                "cos_review_cycle: per-company tick failed",
              );
            }
          }
        })
        .catch((err) => logger.error({ err }, "cos_review_cycle: scheduled tick failed"));
    }, reviewCycleIntervalMs);
    reviewCycleHandle.unref?.();
  }

  // AgentDash: billing-trio (#152) — schedule periodic reconcile of expired
  // pro_trial companies. Bypassed when billing is disabled or no Stripe key
  // is configured (matches require-tier middleware semantics).
  const billingReconcileDisabled =
    process.env.AGENTDASH_BILLING_DISABLED === "true" || !process.env.STRIPE_SECRET_KEY;
  let billingReconcileHandle: ReturnType<typeof setInterval> | null = null;
  if (billingReconcileDisabled) {
    logger.info(
      { reason: process.env.STRIPE_SECRET_KEY ? "AGENTDASH_BILLING_DISABLED" : "no STRIPE_SECRET_KEY" },
      "[billing] billingReconcile schedule skipped",
    );
  } else {
    const reconcileIntervalMs = (() => {
      const raw = process.env.AGENTDASH_BILLING_RECONCILE_INTERVAL_MS;
      if (!raw) return 3_600_000;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 3_600_000;
    })();
    const {
      billingReconcile,
      companyService,
      entitlementSync,
      stripeWebhookLedger,
    } = await import("./services/index.js");
    const { default: Stripe } = await import("stripe");
    const stripeSdk = new Stripe(process.env.STRIPE_SECRET_KEY as string);
    const reconcileCompanies = companyService(db as any);
    const reconcileSync = entitlementSync({
      companies: {
        findByStripeSubscriptionId: (id) => reconcileCompanies.findByStripeSubscriptionId(id),
        findByStripeCustomerId: (id) => reconcileCompanies.findByStripeCustomerId(id),
        update: (id, patch) => reconcileCompanies.update(id, patch),
      },
      ledger: stripeWebhookLedger(db as any),
    });
    const reconciler = billingReconcile({
      companies: { listExpiredTrials: () => reconcileCompanies.listExpiredTrials() },
      stripe: stripeSdk,
      sync: { onSubscriptionUpdated: reconcileSync.onSubscriptionUpdated },
    });
    logger.info({ intervalMs: reconcileIntervalMs }, "[billing] billingReconcile schedule enabled");
    billingReconcileHandle = setInterval(() => {
      void reconciler.run().catch((err) => {
        logger.error({ err }, "[billing] billingReconcile.run failed");
      });
    }, reconcileIntervalMs);
  }

  // AgentDash (#207): heartbeatDigest scheduler — daily re-engagement email
  // per onboarding spec §5. Mirrors the billingReconcile pattern above:
  // - Disabled by default in dev (opt-in via AGENTDASH_DIGEST_ENABLED=true)
  // - Skipped if RESEND_API_KEY is unset (sendEmail no-ops anyway, but
  //   skipping avoids the daily log spam from each user iteration)
  // - Default cadence: 24h. Override with AGENTDASH_DIGEST_INTERVAL_MS for
  //   tests / manual exercise.
  // - Per-user timezone targeting is a follow-up; v1 ticks once per UTC day.
  let heartbeatDigestHandle: ReturnType<typeof setInterval> | null = null;
  const digestEnabled =
    process.env.AGENTDASH_DIGEST_ENABLED === "true" && !!process.env.RESEND_API_KEY?.trim();
  if (!digestEnabled) {
    logger.info(
      {
        reason: !process.env.RESEND_API_KEY?.trim()
          ? "no RESEND_API_KEY"
          : "AGENTDASH_DIGEST_ENABLED not set",
      },
      "[digest] heartbeatDigest schedule skipped",
    );
  } else {
    const digestIntervalMs = (() => {
      const raw = process.env.AGENTDASH_DIGEST_INTERVAL_MS;
      if (!raw) return 86_400_000; // 24h
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 86_400_000;
    })();
    const { heartbeatDigest, coldSignupReengagement } = await import("./services/index.js");
    const {
      digestUserAdapter,
      digestActivityAdapter,
      digestEmailAdapter,
    } = await import("./services/heartbeat-digest-adapters.js");
    const digester = heartbeatDigest({
      email: digestEmailAdapter(),
      activity: digestActivityAdapter(db as any),
      users: digestUserAdapter(db as any),
      // Closes #225: publicBaseUrl threads into the "Open in AgentDash"
      // CTA. Falls back to "" when unset (CTA renders /cos as a
      // relative path; mail clients typically resolve against the
      // sender domain, but absolute is preferred).
      publicBaseUrl: config.authPublicBaseUrl,
    });
    logger.info({ intervalMs: digestIntervalMs }, "[digest] heartbeatDigest schedule enabled");
    heartbeatDigestHandle = setInterval(() => {
      void digester.run().catch((err) => {
        logger.error({ err }, "[digest] heartbeatDigest.run failed");
      });
    }, digestIntervalMs);
  }

  // Cold-signup re-engagement email: per onboarding spec §7, sends a
  // one-time "your CoS is waiting" email to users who signed up ≥7 days
  // ago and never opened the chat panel. Runs on the same daily tick as
  // the heartbeat digest.
  const coldSignupIntervalMs = 24 * 60 * 60 * 1000; // daily
  if (process.env.AGENTDASH_DIGEST_ENABLED === "true") {
    const { coldSignupReengagement } = await import("./services/cold-signup-reengagement.js");
    const {
      reengagementUserAdapter,
      reengagementSentAdapter,
      reengagementEmailAdapter,
    } = await import("./services/cold-signup-reengagement-adapters.js");
    const reengagement = coldSignupReengagement({
      users: reengagementUserAdapter(db as any),
      sent: reengagementSentAdapter(db as any),
      email: reengagementEmailAdapter(),
    });
    logger.info({ intervalMs: coldSignupIntervalMs }, "[reengagement] cold-signup schedule enabled");
    setInterval(() => {
      void reengagement.run().catch((err: unknown) => {
        logger.error({ err }, "[reengagement] coldSignupReengagement.run failed");
      });
    }, coldSignupIntervalMs);
  }

  // AgentDash-MK: expire stalled work.
  //
  // Two leases, one tick. A bridge task whose endpoint went quiet, and a fact
  // request whose escalation nobody answered. Both were written with expiry
  // semantics and neither had a caller — `sweepLapsedLeases` shipped with none
  // at all — which meant a lapsed lease was a comment rather than a behaviour:
  // a claimed task stayed claimed forever and a stalled fact stayed `escalated`
  // forever. Nothing about that is visible from the outside, which is exactly
  // why it survived.
  //
  // Both sweeps are conditional updates keyed on the row still being in the
  // state that was read, so two processes ticking together cannot both reap the
  // same row.
  const leaseSweepIntervalMs = 60 * 1000;
  {
    const { bridgeService } = await import("./services/bridge.js");
    const { agentFactRequestService } = await import("./services/agent-fact-requests.js");
    const bridgeLeases = bridgeService(db as any);
    const factLeases = agentFactRequestService(db as any);
    setInterval(() => {
      void bridgeLeases
        .sweepLapsedLeases()
        .catch((err: unknown) => logger.error({ err }, "[leases] bridge lease sweep failed"));
      void factLeases
        .sweepExpiredFactLeases()
        .catch((err: unknown) => logger.error({ err }, "[leases] fact lease sweep failed"));
    }, leaseSweepIntervalMs).unref?.();
  }

  // AgentDash-MK: carry every open cycle forward.
  //
  // A separate, slower tick than the lease sweep because each pass does real
  // work — it fetches every `system` fact through a connector and files an ask
  // for every `human` one. Every stage is idempotent (one run per period by
  // unique index; settled figures are not re-read; a checked run is not
  // re-checked), so the interval is a latency choice rather than a correctness
  // one: a person's answer moves the cycle on within two minutes of arriving.
  //
  // Two minutes rather than five deliberately. The run-healer's default scan is
  // five, and two periodic jobs that both do database and network work should
  // not share a tick.
  const deliverableSweepIntervalMs = 2 * 60 * 1000;
  {
    const { deliverableRunService } = await import("./services/deliverable-runs.js");
    const { deliverableCheckService } = await import("./services/deliverable-checks.js");
    const { deliverableReviewService } = await import("./services/deliverable-review.js");
    const deliverableRuns = deliverableRunService(db as any);
    const deliverableChecks = deliverableCheckService(db as any);
    const deliverableReview = deliverableReviewService(db as any);
    // Sequenced rather than fired together: each stage's input is the previous
    // stage's output, so running them concurrently would mean a cycle needed
    // four ticks — twenty minutes — to travel from open to an approver's inbox
    // for no reason. Every stage is individually idempotent, so a tick that
    // overlaps the previous one is harmless.
    const tickDeliverables = async () => {
      await deliverableRuns.sweepDueDeliverableRuns();
      // Push open cycles forward. A run that stalled waiting on one person
      // would otherwise stay `collecting` forever after they answered, because
      // nothing else would ever look at it again.
      await deliverableRuns.sweepCollectingRuns();
      // The check is fired by the sweep, never by the assembling agent. It is a
      // separate call on a separate service with no import edge to assembly —
      // the party being checked does not operate the checker.
      await deliverableChecks.sweepAssembledRuns();
      // And the last link: a checked run reaches its first approver without an
      // agent having to remember to send it.
      await deliverableReview.sweepCheckedRuns();
    };
    setInterval(() => {
      void tickDeliverables().catch((err: unknown) =>
        logger.error({ err }, "[deliverables] sweep tick failed"),
      );
    }, deliverableSweepIntervalMs).unref?.();
  }

  // AgentDash-MK Slice H: the review agent's recommendation half.
  //
  // Hourly, not two-minutely. It reads a window of accumulated cycles per
  // pipeline and raises nothing below three of them, so nothing it produces is
  // urgent — a recommendation is a suggestion about a pattern that has been
  // true for weeks, and putting it in front of somebody twenty minutes sooner
  // buys nothing. It is idempotent, so the interval is a cost choice.
  //
  // It observes and suggests. There is no branch in it that acts.
  const recommendationSweepIntervalMs = 60 * 60 * 1000;
  {
    const { workflowRecommendationService } = await import(
      "./services/workflow-recommendations.js"
    );
    const recommendations = workflowRecommendationService(db as any);
    setInterval(() => {
      void recommendations
        .sweepRecommendations()
        .catch((err: unknown) => logger.error({ err }, "[recommendations] sweep tick failed"));
    }, recommendationSweepIntervalMs).unref?.();
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    // An all-interfaces bind is `::`, which serves IPv4 and IPv6 on one socket
    // and is what makes a Bonjour `.local` name reachable. Where IPv6 is
    // disabled entirely, that bind fails outright -- fall back to IPv4 rather
    // than refuse to start, and say so, because it silently narrows who can
    // reach the instance.
    let listenHost = config.host;
    let triedIpv4Fallback = false;

    const onError = (err: Error) => {
      const code = (err as NodeJS.ErrnoException).code;
      const ipv6Unsupported = code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL" || code === "EINVAL";
      if (!triedIpv4Fallback && ipv6Unsupported && listenHost === "::") {
        triedIpv4Fallback = true;
        listenHost = "0.0.0.0";
        logger.warn(
          { err, code },
          "IPv6 bind unavailable on this host; falling back to 0.0.0.0. Clients resolving this host to an IPv6 address will not be able to reach it.",
        );
        // `once` has already removed this handler; re-arm it so a failing
        // fallback rejects the promise instead of throwing unhandled.
        // `triedIpv4Fallback` stops that turning into a loop.
        server.once("error", onError);
        server.listen(listenPort, listenHost, onListening);
        return;
      }
      server.off("error", onError);
      rejectListen(err);
    };

    function onListening() {
      server.off("error", onError);
      logger.info(`Server listening on ${listenHost}:${listenPort}`);
      if (process.env.PAPERCLIP_OPEN_ON_LISTEN === "true") {
        const openHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
        const url = `http://${openHost}:${listenPort}`;
        void import("open")
          .then((mod) => mod.default(url))
          .then(() => {
            logger.info(`Opened browser at ${url}`);
          })
          .catch((err) => {
            logger.warn({ err, url }, "Failed to open browser on startup");
          });
      }
        printStartupBanner({
          bind: config.bind,
          host: config.host,
          deploymentMode: config.deploymentMode,
        deploymentExposure: config.deploymentExposure,
        authReady,
        requestedPort: requestedListenPort,
        listenPort,
        uiMode,
        db: startupDbInfo,
        migrationSummary,
        heartbeatSchedulerEnabled: config.heartbeatSchedulerEnabled,
        heartbeatSchedulerIntervalMs: config.heartbeatSchedulerIntervalMs,
        databaseBackupEnabled: config.databaseBackupEnabled,
        databaseBackupIntervalMinutes: config.databaseBackupIntervalMinutes,
        databaseBackupRetentionDays: config.databaseBackupRetentionDays,
        databaseBackupDir: config.databaseBackupDir,
      });

      const boardClaimUrl = getBoardClaimWarningUrl(config.host, listenPort);
      if (boardClaimUrl) {
        // Closes #173: switched from console.log to logger.info so the
        // notice flows through the same redaction + level pipeline as
        // the rest of the startup output (see startup-banner.ts:177 for
        // the matching pattern). ANSI color codes are kept in the
        // message; they survive pino's JSON serializer as escaped
        // string content for interactive TTY runs.
        const red = "\x1b[41m\x1b[30m";
        const yellow = "\x1b[33m";
        const reset = "\x1b[0m";
        logger.info(
          [
            `${red}  BOARD CLAIM REQUIRED  ${reset}`,
            `${yellow}This instance was previously local_trusted and still has local-board as the only admin.${reset}`,
            `${yellow}Sign in with a real user and open this one-time URL to claim ownership:${reset}`,
            `${yellow}${boardClaimUrl}${reset}`,
            `${yellow}If you are connecting over Tailscale, replace the host in this URL with your Tailscale IP/MagicDNS name.${reset}`,
          ].join("\n"),
        );
      }

      resolveListen();
    }

    server.once("error", onError);
    server.listen(listenPort, listenHost, onListening);
  });

  {
    const shutdown = async (signal: "SIGINT" | "SIGTERM") => {
      // AgentDash: goals-eval-hitl
      try {
        stopVerdictApprovalBridge();
      } catch (err) {
        logger.error({ err }, "failed to stop verdict approval bridge cleanly");
      }

      // AgentDash: billing-trio (#152)
      if (billingReconcileHandle) {
        try {
          clearInterval(billingReconcileHandle);
        } catch (err) {
          logger.error({ err }, "failed to clear billingReconcile interval");
        }
      }

      // AgentDash (#207): heartbeat digest scheduler
      if (heartbeatDigestHandle) {
        try {
          clearInterval(heartbeatDigestHandle);
        } catch (err) {
          logger.error({ err }, "failed to clear heartbeatDigest interval");
        }
      }

      // AgentDash: Company Evaluator — stop the ingest interval on shutdown.

      if (evaluationIngestHandle) clearInterval(evaluationIngestHandle);
      if (evaluationSnapshotHandle) clearInterval(evaluationSnapshotHandle);

      if (runHealerHandle) {
        try {
          clearInterval(runHealerHandle);
        } catch (err) {
          logger.error({ err }, "failed to clear runHealer interval");
        }
      }

      // AgentDash: GH #701 — stop the review-cycle sweep on shutdown.
      if (reviewCycleHandle) {
        try {
          clearInterval(reviewCycleHandle);
        } catch (err) {
          logger.error({ err }, "failed to clear reviewCycle interval");
        }
      }

      const telemetryClient = getTelemetryClient();
      if (telemetryClient) {
        telemetryClient.stop();
        await telemetryClient.flush();
      }

      if (embeddedPostgres && embeddedPostgresStartedByThisProcess) {
        logger.info({ signal }, "Stopping embedded PostgreSQL");
        try {
          await embeddedPostgres?.stop();
        } catch (err) {
          logger.error({ err }, "Failed to stop embedded PostgreSQL cleanly");
        }
      }

      process.exit(0);
    };

    process.once("SIGINT", () => {
      void shutdown("SIGINT");
    });
    process.once("SIGTERM", () => {
      void shutdown("SIGTERM");
    });
  }

  return {
    server,
    host: config.host,
    listenPort,
    apiUrl: configuredApiUrl,
    databaseUrl: activeDatabaseConnectionString,
  };
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href === metaUrl;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  // Capture otherwise-unhandled crashes into the LOCAL error sink (2026-08-16:
  // the remote Sentry transport is gone — it was measured to drop every event
  // because nothing ever configured it, and error payloads must not leave a
  // client box). Before the sink is initialised in startServer(), the record
  // call degrades to stderr — which is where a pre-database crash belongs
  // anyway. These guards only run when the server is launched as the main
  // process; process lifecycle is unchanged.
  process.on("uncaughtException", (err) => {
    recordServerError(err, { kind: "uncaughtException" });
    logger.error({ err }, "uncaught exception");
  });
  process.on("unhandledRejection", (reason) => {
    recordServerError(reason, { kind: "unhandledRejection" });
    logger.error({ err: reason }, "unhandled promise rejection");
  });
  void startServer().catch((err) => {
    logger.error({ err }, "Paperclip server failed to start");
    process.exit(1);
  });
}
