import { humanControlRoutes } from "./routes/human-control.js";
import { workforceRoutes } from "./routes/workforce.js";
import { fredRoutes } from "./routes/fred.js";
import express, { Router, type Request as ExpressRequest } from "express";
import { setAuthzRefusalDb } from "./routes/authz.js";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import type { StorageService } from "./storage/types.js";
import { httpLogger, errorHandler } from "./middleware/index.js";
import { configuredEdgeSecret, configuredEdgeSecrets, edgeGate } from "./middleware/edge-gate.js";
import { applySecurityHeaders } from "./middleware/security-headers.js";
import { backupExportRoutes, configuredBackupToken, type BackupExportService } from "./routes/agentdash-backup-export.js";
import { actorMiddleware } from "./middleware/auth.js";
import { agentAccessScopeMiddleware } from "./routes/visibility.js";
import { requestActorSourceMiddleware } from "./lib/request-actor-source.js";
import { boardMutationGuard } from "./middleware/board-mutation-guard.js";
import { requireLicense } from "./middleware/require-license.js";
import { mcpRoutes } from "./routes/mcp.js";
import { oauthRoutes } from "./routes/oauth.js";
import { connectCodeRoutes } from "./routes/connect-codes.js";
import { meCapabilityRoutes } from "./routes/me-capabilities.js";
import { privateHostnameGuard, resolvePrivateHostnameAllowSet } from "./middleware/private-hostname-guard.js";
import { apiFallthrough } from "./middleware/method-not-allowed.js";
import { corpEmailSignupGuard } from "./middleware/corp-email-signup-guard.js";
import { inviteCodeSignupGuard } from "./middleware/invite-code-signup-guard.js";
import { signupInviteCodeRequired } from "./lib/signup-gate.js";
// AgentDash (#160): tiered API rate limiting — auth/billing tighter than default.
import {
  createAuthRateLimiter,
  createBillingRateLimiter,
  createDefaultApiRateLimiter,
  createInviteRateLimiter,
  createIssueReportRateLimiter,
  createTrialRateLimiter,
} from "./middleware/rate-limit.js";
import { healthRoutes } from "./routes/health.js";
import { companyRoutes } from "./routes/companies.js";
import { companySkillRoutes } from "./routes/company-skills.js";
import { agentRoutes } from "./routes/agents.js";
import { agentStewardshipRoutes } from "./routes/agent-stewardships.js";
import { agentGovernanceRoutes } from "./routes/agent-governance.js";
import { agentAccessRoutes } from "./routes/agent-access.js";
import { agentAccessEnforcementRoutes } from "./routes/agent-access-enforcement.js";
import { agentPerformanceRoutes } from "./routes/agent-performance.js";
import { agentProfileRoutes } from "./routes/agent-profiles.js";
import { agentBriefRoutes } from "./routes/agent-briefs.js";
import { issueResponsibilityRoutes } from "./routes/issue-responsibilities.js";
import { agentDirectivesRoutes } from "./routes/agent-directives.js";
import { agentMemoryRoutes } from "./routes/agent-memory.js";
import { workflowMetricsRoutes } from "./routes/workflow-metrics.js";
import { workflowRecommendationRoutes } from "./routes/workflow-recommendations.js";
import { agentFactRequestRoutes } from "./routes/agent-fact-requests.js";
import { deliverableRoutes } from "./routes/deliverables.js";
import { agentdashMkInboxRoutes } from "./routes/agentdash-mk-inbox.js";
import { connectorSendExecutionRoutes } from "./routes/connector-send-executions.js";
import { humanChannelRoutes } from "./routes/human-channels.js";
import { telegramConnectorRoutes } from "./routes/telegram-connector.js";
import { whatsappConnectorRoutes } from "./routes/whatsapp-connector.js";
import { hubspotConnectorRoutes } from "./routes/hubspot-connector.js";
// AgentDash-MK: SharePoint read through the acting person's Entra identity.
import { sharepointConnectorRoutes } from "./routes/sharepoint-connector.js";
import { bridgeRoutes } from "./routes/bridge.js";
import { externalJobWaitRoutes } from "./routes/external-job-waits.js";
import { parseLaunchStudioReceiptsConfig } from "./services/launch-studio-receipts.js";
import { stewardWebhookRoutes } from "./routes/steward-webhooks.js";
import { teamsConnectorRoutes } from "./routes/teams-connector.js";
import { projectRoutes } from "./routes/projects.js";
import { issueRoutes } from "./routes/issues.js";
import { issueTreeControlRoutes } from "./routes/issue-tree-control.js";
import { routineRoutes } from "./routes/routines.js";
import { environmentRoutes } from "./routes/environments.js";
import { executionWorkspaceRoutes } from "./routes/execution-workspaces.js";
import { goalRoutes } from "./routes/goals.js";
import { approvalRoutes } from "./routes/approvals.js";
import { mandatedActionRoutes } from "./routes/mandated-actions.js";
import { mandateRoutes } from "./routes/mandates.js";
import { mandateAttestationRoutes } from "./routes/mandate-attestations.js";
import { zkPermissionProofRoutes } from "./routes/zk-permission-proofs.js";
import { handshakeDemoRoutes } from "./routes/handshake-demo.js";
import { secretRoutes } from "./routes/secrets.js";
import { costRoutes } from "./routes/costs.js";
import { activityRoutes } from "./routes/activity.js";
import { assistantRoutes } from "./routes/assistant.js";
import { batchRoutes } from "./routes/batches.js";
import { ceilingTemplateRoutes } from "./routes/ceiling-templates.js";
import { companyAuditRoutes } from "./routes/company-audit.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { mspRoutes } from "./routes/msp.js";
import { userProfileRoutes } from "./routes/user-profiles.js";
import { sidebarBadgeRoutes } from "./routes/sidebar-badges.js";
import { sidebarPreferenceRoutes } from "./routes/sidebar-preferences.js";
import { notificationPreferenceRoutes } from "./routes/notification-preferences.js";
import { inboxDismissalRoutes } from "./routes/inbox-dismissals.js";
import { issueReportRoutes } from "./routes/issue-reports.js";
import { instanceSettingsRoutes } from "./routes/instance-settings.js";
import { otaRoutes } from "./routes/ota.js";
import { serverErrorRoutes } from "./routes/server-errors.js";
import {
  instanceDatabaseBackupRoutes,
  type InstanceDatabaseBackupService,
} from "./routes/instance-database-backups.js";
import { llmRoutes } from "./routes/llms.js";
import { authRoutes } from "./routes/auth.js";
import { assetRoutes } from "./routes/assets.js";
import { accessRoutes } from "./routes/access.js";
import { pluginRoutes } from "./routes/plugins.js";
import { adapterRoutes } from "./routes/adapters.js";
import { pluginUiStaticRoutes, parsePluginUiAllowedOrigins } from "./routes/plugin-ui-static.js";
import { conversationRoutes } from "./routes/conversations.js";
import { onboardingV2Routes } from "./routes/onboarding-v2.js";
// AgentDash (GH #782): GitHub repo connections + agent git credential helper endpoint
import { githubConnectionRoutes } from "./routes/github-connection.js";
// AgentDash (GH #786): hosted first run
import { firstRunRoutes } from "./routes/first-run.js";
// AgentDash: MCP-native signup — founding-user signup over the MCP journey,
// no browser form. Unauthenticated but hard-gated (see the route file).
import {
  onboardingMcpSignupRoutes,
  type McpSignupCreateUser,
  type McpSignupCaptureResetUrl,
} from "./routes/onboarding-mcp-signup.js";
// AgentDash: invite-code validation — cloud side of the fresh-install funnel
// gate (POST /api/invites/validate). Unauthenticated, rate-limited.
import { inviteCodeRoutes } from "./routes/invite-codes.js";
import { billingRoutes } from "./routes/billing.js";
import { assessRoutes } from "./routes/assess.js";
import { agentResearchRoutes } from "./routes/agent-research.js";
// AgentDash: Agent-run quota (AGE-120)
import { quotaRoutes } from "./routes/quota.js";
// AgentDash: Test Drive — no-signup anonymous trial (public, token-based)
import { trialRoutes } from "./routes/trial.js";
// AgentDash: Connectors (AGE-106)
import { connectorRoutes } from "./routes/connectors.js";
// AgentDash: Slack Connector (AGE-108)
import { slackConnectorRoutes } from "./routes/slack-connector.js";
// AgentDash: Gmail Connector (AGE-109)
import { gmailRoutes } from "./routes/gmail.js";
// AgentDash: goals-eval-hitl
import { verdictRoutes } from "./routes/verdicts.js";
import { evaluationRoutes } from "./routes/evaluation.js";
import { evaluationAgentRoutes } from "./routes/evaluation-agents.js";
import { performanceManagerRoutes } from "./routes/performance-manager.js";
import { featureFlagRoutes } from "./routes/feature-flags.js";
import { HttpError } from "./errors.js";
import { applyUiBranding } from "./ui-branding.js";
import { logger } from "./middleware/logger.js";
import { DEFAULT_LOCAL_PLUGIN_DIR, pluginLoader } from "./services/plugin-loader.js";
import { createPluginWorkerManager, type PluginWorkerManager } from "./services/plugin-worker-manager.js";
import { createPluginJobScheduler } from "./services/plugin-job-scheduler.js";
import { pluginJobStore } from "./services/plugin-job-store.js";
import { createPluginToolDispatcher } from "./services/plugin-tool-dispatcher.js";
import { pluginLifecycleManager } from "./services/plugin-lifecycle.js";
import { createPluginJobCoordinator } from "./services/plugin-job-coordinator.js";
import { buildHostServices, flushPluginLogBuffer } from "./services/plugin-host-services.js";
import { createPluginEventBus } from "./services/plugin-event-bus.js";
import { setPluginEventBus } from "./services/activity-log.js";
import { createPluginDevWatcher } from "./services/plugin-dev-watcher.js";
import { createPluginHostServiceCleanup } from "./services/plugin-host-service-cleanup.js";
import { pluginRegistryService } from "./services/plugin-registry.js";
import { createHostClientHandlers } from "@paperclipai/plugin-sdk";
import type { BetterAuthSessionResult } from "./auth/better-auth.js";
import { createCachedViteHtmlRenderer } from "./vite-html-renderer.js";
import { publicBaseUrlOr } from "./lib/public-base-url.js";

type UiMode = "none" | "static" | "vite-dev";
const FEEDBACK_EXPORT_FLUSH_INTERVAL_MS = 5_000;
const VITE_DEV_ASSET_PREFIXES = [
  "/@fs/",
  "/@id/",
  "/@react-refresh",
  "/@vite/",
  "/assets/",
  "/node_modules/",
  "/src/",
];
const VITE_DEV_STATIC_PATHS = new Set([
  "/apple-touch-icon.png",
  "/favicon-16x16.png",
  "/favicon-32x32.png",
  "/favicon.ico",
  "/favicon.svg",
  "/site.webmanifest",
  "/sw.js",
]);

export function resolveViteHmrPort(serverPort: number): number {
  if (serverPort <= 55_535) {
    return serverPort + 10_000;
  }
  return Math.max(1_024, serverPort - 10_000);
}

export function shouldServeViteDevHtml(req: ExpressRequest): boolean {
  const pathname = req.path;
  if (VITE_DEV_STATIC_PATHS.has(pathname)) return false;
  if (VITE_DEV_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return false;
  return req.accepts(["html"]) === "html";
}

export function shouldEnablePrivateHostnameGuard(opts: {
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
}): boolean {
  return (
    opts.deploymentExposure === "private" &&
    (opts.deploymentMode === "local_trusted" || opts.deploymentMode === "authenticated")
  );
}


/**
 * Serve the SPA shell as it is on disk, not as it was at startup.
 *
 * `index.html` used to be read ONCE into a variable and served from memory by
 * the SPA fallback, while `/` was served from disk by express.static. After any
 * UI rebuild the asset hashes change, so every deep link (/auth, /agents,
 * /issues) handed the browser a shell pointing at a bundle that no longer
 * existed: the page rendered zero characters, with no error, while `/` kept
 * working — which made it look like a routing bug. Observed repeatedly,
 * including on the sign-in page, and rediscovered by a navigation sweep.
 *
 * The `no-cache` header on that response was always honest; the bytes behind it
 * were not. Cached on mtime, so this costs a stat() per navigation rather than
 * a read, and a rebuild is picked up without restarting the server.
 *
 * Returns the last good shell if the file is briefly unreadable — a rebuild
 * replaces it non-atomically, and serving the previous shell beats serving
 * nothing.
 */
export function createStaticShellReader(
  indexHtmlPath: string,
  transform: (html: string) => string,
): () => string {
  let cache: { mtimeMs: number; html: string } | null = null;
  return () => {
    try {
      const { mtimeMs } = fs.statSync(indexHtmlPath);
      if (!cache || cache.mtimeMs !== mtimeMs) {
        cache = { mtimeMs, html: transform(fs.readFileSync(indexHtmlPath, "utf-8")) };
      }
    } catch {
      // Keep the last good shell.
    }
    return cache?.html ?? "";
  };
}

/**
 * `/<prefix>/company/batches/<id>` (and the unprefixed form), the batch review
 * SPA route. Matched the way the router matches it (review of c5941141b): any
 * letter case, repeated or trailing slashes, and percent-encoded characters.
 */
export const BATCH_REVIEW_PAGE_PATH = /^\/(?:[^/]+\/)?company\/batches\/[^/]+(?:\/)*$/i;

export function batchReviewPagePath(rawPath: string): boolean {
  let path = rawPath;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    // An undecodable path is matched as it is.
  }
  return BATCH_REVIEW_PAGE_PATH.test(path.replace(/\/{2,}/g, "/"));
}

export function batchReviewFramingGuard(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (batchReviewPagePath(req.path)) {
    res.set("Content-Security-Policy", "frame-ancestors 'none'");
    res.set("X-Frame-Options", "DENY");
  }
  next();
}

export async function createApp(
  db: Db,
  opts: {
    uiMode: UiMode;
    serverPort: number;
    storageService: StorageService;
    feedbackExportService?: {
      flushPendingFeedbackTraces(input?: {
        companyId?: string;
        traceId?: string;
        limit?: number;
        now?: Date;
      }): Promise<unknown>;
    };
    databaseBackupService?: InstanceDatabaseBackupService;
    // AgentDash (GH #733): the off-box backup export for the cloud control plane.
    backupExportService?: BackupExportService;
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    allowedHostnames: string[];
    bindHost: string;
    authReady: boolean;
    companyDeletionEnabled: boolean;
    instanceId?: string;
    hostVersion?: string;
    localPluginDir?: string;
    // AgentDash: instance public base URL used to derive the same-origin
    // default for plugin-UI CORS in authenticated mode.
    pluginUiPublicBaseUrl?: string;
    pluginMigrationDb?: Db;
    pluginWorkerManager?: PluginWorkerManager;
    betterAuthHandler?: express.RequestHandler;
    resolveSession?: (req: ExpressRequest) => Promise<BetterAuthSessionResult | null>;
    // AgentDash: MCP-native signup — server-side user creation backed by the
    // Better Auth instance (auth.api.signUpEmail), threaded from index.ts.
    // Optional so buildApp stays backward-compatible for tests and
    // local_trusted deployments; without it the route answers 503.
    mcpSignupCreateUser?: McpSignupCreateUser;
    // AgentDash: MCP-native first login — captures the one-time password-reset
    // URL for the just-created founding user so the MCP journey can return a
    // browser-login link. Optional; without it the route returns the text hint.
    mcpSignupCaptureResetUrl?: McpSignupCaptureResetUrl;
    // AgentDash (AGE-60): when true, reject free-mail signups at the auth endpoint.
    requireCorpEmail?: boolean;
    // AgentDash (#743 review): PAPERCLIP_AUTH_DISABLE_SIGN_UP — the invite
    // guard runs in invite-only mode (company-invite tokens open sign-up,
    // shared codes do not).
    authDisableSignUp?: boolean;
  },
) {
  const app = express();

  // AgentDash (trial-abuse-hardening): trust the single upstream proxy when the
  // deployment is internet-facing (Railway/Fly/etc. terminate TLS and forward
  // X-Forwarded-For). Without this, req.ip is the proxy's address for everyone,
  // collapsing the per-IP API rate limiter into one bucket and making the trial's
  // ipHash identical for all visitors. We set the hop count to 1 (the single
  // known proxy) rather than `true` — `true` trusts the whole XFF chain, lets
  // clients spoof their IP, AND trips express-rate-limit's permissive-trust-proxy
  // validation (ERR_ERL_PERMISSIVE_TRUST_PROXY). local_trusted (private dev /
  // loopback) keeps Express's default (off) so local tests are unaffected.
  const internetFacing =
    opts.deploymentMode === "authenticated" || opts.deploymentExposure === "public";
  if (internetFacing) {
    app.set("trust proxy", 1);
  }

  // AgentDash (UltraQA QAD-6): standard security headers + no X-Powered-By on
  // every response, including refusals from the gates below. Mounted first so
  // nothing — edge-gate 403s, body-parser 400s, static 404s — answers bare.
  applySecurityHeaders(app);

  // AgentDash (#766, SC-5): behind the edge router, only the router may reach
  // the box (health excepted), and the client IP comes from the router. Runs
  // before logging and every rate limiter. No-op without AGENTDASH_EDGE_SECRET.
  app.use(edgeGate({ secret: configuredEdgeSecret(), previous: configuredEdgeSecrets()[1] ?? null }));
  // AgentDash (GH #733): POST /api/agentdash/backup-export for the control
  // plane's nightly off-box backup. Inert without AGENTDASH_BACKUP_TOKEN.
  app.use(backupExportRoutes({ token: configuredBackupToken(), service: opts.backupExportService, release: process.env.AGENTDASH_RELEASE_TAG ?? null, log: logger }));

  // AgentDash: capture the raw request body so downstream webhook/connector
  // routes (Stripe, Slack) can verify HMAC signatures. Shared by both the JSON
  // and urlencoded parsers so the captured bytes are identical regardless of
  // content-type. Each parser only handles its own content-type, so registering
  // both is safe and non-overlapping.
  const captureRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
    (req as unknown as { rawBody: Buffer }).rawBody = buf;
  };
  app.use(express.json({
    // Company import/export payloads can inline full portable packages.
    limit: "10mb",
    verify: captureRawBody,
  }));
  // AgentDash: Slack sends interactive-component callbacks as
  // application/x-www-form-urlencoded with a `payload` JSON field. Without this
  // parser req.body.payload and rawBody are undefined and every interaction 401s.
  app.use(express.urlencoded({
    extended: true,
    limit: "10mb",
    verify: captureRawBody,
  }));
  app.use(httpLogger);
  const privateHostnameGateEnabled = shouldEnablePrivateHostnameGuard({
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
  });
  const privateHostnameAllowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames,
    bindHost: opts.bindHost,
  });
  app.use(
    privateHostnameGuard({
      enabled: privateHostnameGateEnabled,
      allowedHostnames: opts.allowedHostnames,
      bindHost: opts.bindHost,
    }),
  );
  app.use(
    actorMiddleware(db, {
      deploymentMode: opts.deploymentMode,
      resolveSession: opts.resolveSession,
    }),
  );
  // AgentDash (#848 follow-up): lets wake requests record whether an assistant
  // grant queued them, so an exhausted recovery budget treats them as automatic.
  app.use(requestActorSourceMiddleware());
  // AgentDash (#160): tighter rate limit on /api/auth/* (brute-force vector).
  app.use("/api/auth", createAuthRateLimiter({ deploymentMode: opts.deploymentMode }), authRoutes(db));
  if (opts.betterAuthHandler) {
    // AgentDash (AGE-104 follow-up): block free-mail signups on Pro at the
    // signup endpoint itself, not at company-creation time.
    app.use(
      corpEmailSignupGuard({ enabled: opts.requireCorpEmail ?? false }),
    );
    // AgentDash: closed-phase funnel gate on BROWSER signup. The MCP self-serve
    // path has always been invite-gated; this door was not. Off unless the
    // operator opts in, so local dev, the e2e suites, and existing self-hosters
    // are unaffected.
    app.use(
      "/api/auth",
      inviteCodeSignupGuard({
        // AgentDash (#726): same parser as the hosted-box boot guard.
        enabled: signupInviteCodeRequired(),
        // AgentDash (#743 review): a signup-disabled box is not open — the
        // guard is the actual gate (Better Auth's disableSignUp stays off so
        // company invites still work) and only a pending invite admits.
        inviteOnly: opts.authDisableSignUp ?? false,
        // AgentDash (#731): needed for the company-invite token bypass.
        db,
      }),
    );
    // AgentDash (#160): rate-limit better-auth handler too (same /api/auth path).
    app.use("/api/auth", createAuthRateLimiter({ deploymentMode: opts.deploymentMode }));
    app.all("/api/auth/{*authPath}", opts.betterAuthHandler);
  }
  app.use(llmRoutes(db));

  // AGE-91: give the synchronous authz assert helpers a process-wide db handle
  // so refused writes can be recorded as authz.refused activity rows. Each
  // createApp call replaces the previous handle (tests build many apps); to
  // opt out of refusal logging entirely, setAuthzRefusalDb(null) after create.
  setAuthzRefusalDb(db);

  const hostServicesDisposers = new Map<string, () => void>();
  const workerManager = opts.pluginWorkerManager ?? createPluginWorkerManager();

  // Mount API routes
  const api = Router();
  // AgentDash (#160): default-tier rate limit covering everything under /api
  // (excluding /api/auth which has a tighter limiter mounted on `app` directly).
  api.use(createDefaultApiRateLimiter({ deploymentMode: opts.deploymentMode }));
  api.use(boardMutationGuard());
  api.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      authReady: opts.authReady,
      companyDeletionEnabled: opts.companyDeletionEnabled,
      authDisableSignUp: opts.authDisableSignUp ?? false,
    }),
  );
  // AgentDash on-prem SKU: the license gate, deliberately mounted HERE.
  //
  // Everything registered after this line is gated; everything before it is not.
  // Two exemptions are load-bearing and must stay that way:
  //
  //   /api/health   — mounted immediately above. The install runbooks and the
  //                   launchd service both poll it to decide whether the server
  //                   came up, so gating it would make an unlicensed box look
  //                   like a boot failure instead of a licensing problem.
  //   /api/auth/*   — mounted on `app` before this router exists, so it is out
  //                   of reach here by construction. An operator locked out of
  //                   sign-in could never reach the UI to fix their license.
  //
  // The middleware itself no-ops unless AGENTDASH_ENFORCE_LICENSE=true AND this
  // process is an on_prem deployment, so wiring it changes nothing for cloud or
  // for any existing self-hoster who has not opted in. `license-enforcement.test.ts`
  // pins both the behaviour and this ordering.
  api.use(requireLicense);
  // AgentDash (APM gate 3, P3.4): resolve an agent actor's enforced V2 project
  // scope once per request, so every list condition built from visibility.ts
  // filters out-of-scope projects (access LLD §4 see.projects). No-op for
  // board actors and for companies not in `enforce`.
  api.use(agentAccessScopeMiddleware(db));
  // The turnkey harness endpoint: POST /api/mcp with an agent key as bearer.
  // Mounted after the license gate on purpose — an unlicensed box should say
  // so to a connecting harness, not serve it tools.
  api.use(mcpRoutes());
  // Redeeming a connect code: PUBLIC by necessity — the caller has no
  // credential yet and is asking for one. Safety comes from the secret being
  // ten-minute, single-use and rate-limited, not from authentication. Mounted
  // beside the MCP endpoint because it serves the same machine, one step
  // earlier in the same journey.
  api.use(connectCodeRoutes(db, { deploymentMode: opts.deploymentMode }));
  api.use("/companies", companyRoutes(db, opts.storageService, {
    requireCorpEmail: opts.requireCorpEmail ?? false,
    allowMultiTenantPerDomain: true,
    deploymentMode: opts.deploymentMode,
    allowMultiCompany: process.env.AGENTDASH_ALLOW_MULTI_COMPANY === "true",
  }));
  api.use(companySkillRoutes(db));
  api.use(agentRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(agentStewardshipRoutes(db));
  api.use(agentGovernanceRoutes(db));
  // AgentDash admin powers: named ceilings applied to many agents, and the default for new ones.
  api.use(ceilingTemplateRoutes(db));
  api.use(companyAuditRoutes(db));
  // AgentDash: Agent Performance Management gate 1 (read-only access, profile and performance views).
  api.use(agentAccessRoutes(db));
  api.use(agentPerformanceRoutes(db));
  // AgentDash: Agent Performance Management gate 2 (profile drafts, approval and application; responsibility mapping).
  api.use(agentProfileRoutes(db));
  // AgentDash: Agent Performance Management gate 5 (start from a brief).
  api.use(agentBriefRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(issueResponsibilityRoutes(db));
  api.use(agentAccessEnforcementRoutes(db));
  api.use(agentDirectivesRoutes(db));
  api.use(agentMemoryRoutes(db));
  api.use(workflowMetricsRoutes(db));
  // AgentDash-MK: the review agent's recommendation half. Read-only — there is
  // no create verb, and decisions go through the approvals routes like every
  // other decision. 404s outside `agentdash_mk`.
  api.use(workflowRecommendationRoutes(db));
  // AgentDash-MK: agent↔agent fact requests. 404s outside `agentdash_mk`.
  api.use(agentFactRequestRoutes(db));
  // AgentDash-MK: the weekly deliverable pipeline. Definition is
  // implementer-only; runs, review, and approval follow the same profile gate.
  api.use(deliverableRoutes(db));
  api.use(agentdashMkInboxRoutes(db));
  api.use(connectorSendExecutionRoutes(db));
  api.use(humanChannelRoutes(db));
  api.use(assetRoutes(db, opts.storageService));
  api.use(projectRoutes(db));
  // AgentDash (GH #782)
  api.use(githubConnectionRoutes(db));
  // AgentDash (GH #786)
  api.use(firstRunRoutes(db));
  api.use(issueRoutes(db, opts.storageService, {
    feedbackExportService: opts.feedbackExportService,
    pluginWorkerManager: workerManager,
  }));
  api.use(issueTreeControlRoutes(db));
  // AgentDash: an issue waits on an external job (Launch Studio) and is handed back when it finishes.
  api.use(externalJobWaitRoutes(db, { launchStudio: parseLaunchStudioReceiptsConfig(process.env.AGENTDASH_LAUNCH_STUDIO_RECEIPTS) }));
  api.use(routineRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(environmentRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(executionWorkspaceRoutes(db));
  api.use(goalRoutes(db));
  api.use(approvalRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(mandatedActionRoutes(db));
  api.use(mandateRoutes(db));
  api.use(mandateAttestationRoutes(db));
  api.use(zkPermissionProofRoutes(db));
  api.use(handshakeDemoRoutes(db));
  api.use(secretRoutes(db));
  api.use(costRoutes(db, { pluginWorkerManager: workerManager }));
  api.use(activityRoutes(db));
  // GH #679 (M4): the assistant gated-action routes execute approvals
  // through the shared decision-effects service, which needs the worker
  // manager for its wake-up side effects — same wiring as approvalRoutes.
  api.use(assistantRoutes(db, { pluginWorkerManager: workerManager }));
  // AgentDash admin powers (part 2): the one batch engine. Each item runs
  // through the record's own single-record route over this listener.
  api.use(batchRoutes(db));
  api.use(dashboardRoutes(db));
  api.use("/msp", mspRoutes(db));
  api.use(userProfileRoutes(db));
  // What the signed-in person may do here. The UI asks; it never decides.
  api.use(meCapabilityRoutes(db));
  api.use(sidebarBadgeRoutes(db));
  api.use(sidebarPreferenceRoutes(db));
  api.use(notificationPreferenceRoutes(db));
  api.use(inboxDismissalRoutes(db));
  // AgentDash: user-filed bug reports / feature requests -> GitHub issues.
  // Every POST creates a real issue under one shared credential, so it gets
  // a tighter limiter than the default API tier.
  api.use(
    "/issue-reports",
    createIssueReportRateLimiter({ deploymentMode: opts.deploymentMode }),
    issueReportRoutes(db),
  );
  api.use(instanceSettingsRoutes(db));
  api.use(otaRoutes(db));
  // O2: read the local error sink (instance-admin only).
  api.use(serverErrorRoutes(db));
  api.use("/conversations", conversationRoutes(db));
  // AgentDash: tighter cap on the invite endpoint specifically — fans
  // out to Resend (cost amplification + sender-domain reputation risk).
  // Default API limiter still covers the rest of /onboarding.
  api.use("/onboarding/invites", createInviteRateLimiter({ deploymentMode: opts.deploymentMode }));
  // AgentDash: MCP-native signup — POST /onboarding/mcp-signup. PUBLIC
  // (no actor) but hard-gated: authenticated mode + self-serve bootstrap
  // flag + strictly-fresh instance; the route mounts the tight auth-tier
  // rate limiter itself. Mounted before onboardingV2Routes so the signup
  // path never depends on that router's auth assumptions.
  api.use(
    "/onboarding",
    onboardingMcpSignupRoutes(db, {
      deploymentMode: opts.deploymentMode,
      createUser: opts.mcpSignupCreateUser,
      captureResetUrl: opts.mcpSignupCaptureResetUrl,
    }),
  );
  // AgentDash: invite-code validation for fresh-install signups (this
  // instance may be the cloud validator for self-hosted installs).
  api.use(inviteCodeRoutes({ deploymentMode: opts.deploymentMode }));
  api.use("/onboarding", onboardingV2Routes(db));
  api.use(assessRoutes(db));
  api.use(agentResearchRoutes(db));
  // AgentDash: Agent-run quota (AGE-120)
  api.use(quotaRoutes(db));
  // AgentDash: Test Drive — no-signup anonymous trial. PUBLIC + token-based:
  // these routes validate the trial token themselves and never require
  // req.actor, so they are reachable without auth even in authenticated mode
  // (boardMutationGuard only gates board-session actors). A tighter per-IP
  // request limiter sits in front of the cost-amplifying entry points (session
  // mint + multi-agent design) on top of the default-tier API limiter; the
  // kill-switch + per-IP/day + global-spend caps live in trialRoutes/trialService.
  api.use("/trial", createTrialRateLimiter({ deploymentMode: opts.deploymentMode }), trialRoutes(db));
  // AgentDash: Connectors (AGE-106)
  api.use(connectorRoutes(db));
  // AgentDash: Slack Connector (AGE-108)
  api.use("/connectors", slackConnectorRoutes(db));
  api.use(telegramConnectorRoutes(db));
  api.use(whatsappConnectorRoutes(db));
  api.use(hubspotConnectorRoutes(db));
  api.use(sharepointConnectorRoutes(db));
  api.use(bridgeRoutes(db, { pluginWorkerManager: workerManager, storage: opts.storageService }));
  api.use(stewardWebhookRoutes(db));
  api.use(teamsConnectorRoutes(db));
  // AgentDash: Gmail Connector (AGE-109)
  api.use(gmailRoutes(db));
  // AgentDash: goals-eval-hitl
  api.use(verdictRoutes(db));
  api.use(workforceRoutes(db));
  api.use(fredRoutes(db));
  api.use("/human-control", humanControlRoutes(db));
  // AgentDash: Company Evaluator (Stage 1 shadow)
  api.use(evaluationRoutes(db));
  api.use(evaluationAgentRoutes(db)); // AgentDash (APM gate 3, P3.3): agent cards
  api.use(performanceManagerRoutes(db)); // AgentDash (APM gate 4, P4.1): the performance manager
  api.use(featureFlagRoutes(db));
  // AgentDash: billing — always mount so /api/billing/status responds with
  // sensible defaults in dev. When Stripe is configured (STRIPE_SECRET_KEY set)
  // checkout/portal/webhook do real work; otherwise those endpoints return 503
  // "Billing not configured" and the requireTier middleware bypasses caps.
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  // AgentDash: security — when Stripe is enabled, STRIPE_WEBHOOK_SECRET must
  // be set. An empty string causes constructEvent to accept all signatures,
  // allowing forged webhook events. Fail fast at startup rather than silently
  // accepting all webhooks. Obtain the value via:
  //   stripe listen --print-secret
  if (stripeKey) {
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
    if (!webhookSecret) {
      throw new Error(
        "STRIPE_WEBHOOK_SECRET is required when STRIPE_SECRET_KEY is set. " +
          "An empty or missing webhook secret allows forged Stripe webhook events. " +
          "Set it to the signing secret for your webhook endpoint. " +
          "To get your local secret, run: stripe listen --print-secret",
      );
    }
  }
  let stripeSdk: any = stripeStubForDev();
  if (stripeKey) {
    const { default: Stripe } = await import("stripe");
    // AgentDash (P0.3): pin the API version so a stripe-package upgrade can't
    // silently shift webhook payload shapes underneath us (e.g. the
    // current_period_end relocation in 2025-03-31). Matches the installed
    // stripe@22 LatestApiVersion.
    stripeSdk = new Stripe(stripeKey, { apiVersion: "2026-04-22.dahlia" });
  }
  // AgentDash (#160): tighter rate limit on /billing/* (abuse vector). The
  // /billing/webhook subpath is hit by Stripe's servers, not users, and must
  // bypass — Stripe can send bursts during retries / high-traffic events.
  const billingLimiter = createBillingRateLimiter({ deploymentMode: opts.deploymentMode });
  api.use(
    "/billing",
    (req, res, next) => {
      if (req.path === "/webhook") return next();
      return billingLimiter(req, res, next);
    },
    billingRoutes(db, {
    stripe: stripeSdk,
    configured: !!stripeKey,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
    proPriceId: process.env.STRIPE_PRO_PRICE_ID ?? "",
    trialDays: parseInt(process.env.STRIPE_TRIAL_DAYS ?? "14", 10),
    // AgentDash (launch lane D): fall back to the configured public URL, never "".
    publicBaseUrl: publicBaseUrlOr(process.env.BILLING_PUBLIC_BASE_URL),
  }));
  if (opts.databaseBackupService) {
    api.use(instanceDatabaseBackupRoutes(opts.databaseBackupService));
  }
  const pluginRegistry = pluginRegistryService(db);
  const eventBus = createPluginEventBus();
  setPluginEventBus(eventBus);
  const jobStore = pluginJobStore(db);
  const lifecycle = pluginLifecycleManager(db, { workerManager });
  const scheduler = createPluginJobScheduler({
    db,
    jobStore,
    workerManager,
  });
  const toolDispatcher = createPluginToolDispatcher({
    workerManager,
    lifecycleManager: lifecycle,
    db,
  });
  const jobCoordinator = createPluginJobCoordinator({
    db,
    lifecycle,
    scheduler,
    jobStore,
  });
  const hostServiceCleanup = createPluginHostServiceCleanup(lifecycle, hostServicesDisposers);
  let viteHtmlRenderer: ReturnType<typeof createCachedViteHtmlRenderer> | null = null;
  const loader = pluginLoader(
    db,
    {
      localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR,
      migrationDb: opts.pluginMigrationDb,
    },
    {
      workerManager,
      eventBus,
      jobScheduler: scheduler,
      jobStore,
      toolDispatcher,
      lifecycleManager: lifecycle,
      instanceInfo: {
        instanceId: opts.instanceId ?? "default",
        hostVersion: opts.hostVersion ?? "0.0.0",
      },
      buildHostHandlers: (pluginId, manifest) => {
        const notifyWorker = (method: string, params: unknown) => {
          const handle = workerManager.getWorker(pluginId);
          if (handle) handle.notify(method, params);
        };
        const services = buildHostServices(db, pluginId, manifest.id, eventBus, notifyWorker, {
          pluginWorkerManager: workerManager,
        });
        hostServicesDisposers.set(pluginId, () => services.dispose());
        return createHostClientHandlers({
          pluginId,
          capabilities: manifest.capabilities,
          services,
        });
      },
    },
  );
  api.use(
    pluginRoutes(
      db,
      loader,
      { scheduler, jobStore },
      { workerManager },
      { toolDispatcher },
      { workerManager },
    ),
  );
  api.use(adapterRoutes());
  api.use(
    accessRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      bindHost: opts.bindHost,
      allowedHostnames: opts.allowedHostnames,
    }),
  );
  app.use("/api", api);
  // AgentDash (AGE-23): a wrong method on a known route answers 405 + Allow;
  // an unknown path keeps the 404.
  app.use("/api", apiFallthrough(api));
  // AgentDash (GH #677): OAuth 2.1 authorization server for the assistant MCP
  // surface. Lives at the app root — /.well-known and /oauth are not API
  // routes — and after the API mount so an assistant bearer on an /api path
  // still resolves through the api router first. The session actor the
  // consent endpoints need is already on req.actor via actorMiddleware.
  app.use(oauthRoutes(db, { deploymentMode: opts.deploymentMode }));
  app.use(pluginUiStaticRoutes(db, {
    localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR,
    deploymentMode: opts.deploymentMode,
    // AgentDash: restrict plugin-UI CORS in authenticated mode to an explicit
    // allowlist (AGENTDASH_PLUGIN_UI_ALLOWED_ORIGINS) plus the instance's own
    // public origin; local_trusted stays permissive for plugin dev.
    allowedOrigins: parsePluginUiAllowedOrigins(
      process.env.AGENTDASH_PLUGIN_UI_ALLOWED_ORIGINS,
    ),
    publicBaseUrl: opts.pluginUiPublicBaseUrl,
  }));

  const __dirname = path.dirname(fileURLToPath(import.meta.url));

  /**
   * Serve the MCP server as an installable tarball.
   *
   * This is how a person on their own laptop connects their Claude Code or Codex
   * to their agent. `npx -y <this url>` installs and runs it in one step, which
   * is the whole turnkey path — verified end to end against a live instance.
   *
   * Why serve it rather than publish it: `@agentdash/mcp-server` is not on npm,
   * and an on-prem customer is exactly the person who should not need it to be.
   * The AgentDash box is already reachable from every machine that needs this —
   * it is where they got their key — so it is also the right place to get the
   * client. An air-gapped install keeps working for the same reason.
   *
   * Unauthenticated on purpose: it is a public client package with no secrets in
   * it, and requiring a token to fetch the thing that consumes the token is a
   * loop with no entry point. The key is what grants access, and the key is
   * issued elsewhere.
   */
  const mcpTarballCandidates = [
    path.resolve(__dirname, "../mcp-dist/agentdash-mcp-server.tgz"),
    path.resolve(__dirname, "../../packages/mcp-server/agentdash-mcp-server.tgz"),
  ];
  app.get("/downloads/agentdash-mcp-server.tgz", (_req, res) => {
    const tarball = mcpTarballCandidates.find((candidate) => fs.existsSync(candidate));
    if (!tarball) {
      // Say which command produces it. A bare 404 here sends someone hunting
      // through their own MCP config for a mistake that is not there.
      res.status(404).json({
        error: "MCP client package is not built on this instance.",
        hint: "Run `pnpm mcp:pack` where the server is installed, then retry.",
      });
      return;
    }
    res.type("application/gzip");
    res.sendFile(tarball);
  });

  /**
   * Clickjacking guard for the OAuth consent surface (GH #688). The consent
   * page is an SPA route — whichever UI mode serves its HTML, the response
   * must forbid framing so a hostile page cannot overlay an Approve click.
   * Mounted here (before the UI handlers) it covers the SPA document in both
   * static and vite-dev modes; the JSON consent endpoints set the same
   * headers route-locally in routes/oauth.ts.
   */
  app.use("/oauth/consent", (_req, res, next) => {
    res.set("Content-Security-Policy", "frame-ancestors 'none'");
    res.set("X-Frame-Options", "DENY");
    next();
  });

  /**
   * AgentDash admin powers (review of 8f1b669b0): the batch review page shows
   * the confirm code and "Apply here", so it may not be framed either (a
   * hostile page could overlay the click or read the code off screen).
   */
  app.use(batchReviewFramingGuard);

  if (opts.uiMode === "static") {
    // Try published location first (server/ui-dist/), then monorepo dev location (../../ui/dist)
    const candidates = [
      path.resolve(__dirname, "../ui-dist"),
      path.resolve(__dirname, "../../ui/dist"),
    ];
    const uiDist = candidates.find((p) => fs.existsSync(path.join(p, "index.html")));
    if (uiDist) {
      const indexHtmlPath = path.join(uiDist, "index.html");
      /**
       * Re-read the shell when it changes on disk.
       *
       * This used to be read ONCE into a variable at startup and served from
       * memory by the SPA fallback below — while `/` was served from disk by
       * express.static. After any UI rebuild the asset hashes change, so every
       * deep link (/auth, /agents, /issues) handed the browser a shell pointing
       * at a bundle that no longer existed: the page rendered zero characters,
       * with no error, while `/` kept working and made it look like a routing
       * problem. Observed repeatedly, including on the sign-in page.
       *
       * The `no-cache` header below was always honest; the bytes behind it were
       * not. Cached on mtime, so this is a stat() per navigation rather than a
       * read, and a rebuild is picked up without restarting the server.
       */
      const currentIndexHtml = createStaticShellReader(indexHtmlPath, applyUiBranding);
      // Fail fast at boot if the shell is unreadable, rather than at the first
      // request from a person.
      currentIndexHtml();
      // Hashed asset files (Vite emits them under /assets/<name>.<hash>.<ext>)
      // never change once built, so they can be cached aggressively.
      app.use(
        "/assets",
        express.static(path.join(uiDist, "assets"), {
          maxAge: "1y",
          immutable: true,
        }),
      );
      // Non-hashed static files (favicon.ico, manifest, robots.txt, etc.):
      // short cache so operators who swap them out see the new version
      // reasonably fast. Override for `index.html` specifically — it is
      // served by this middleware for `/` and `/index.html`, and it must
      // never outlive the asset hashes it points at.
      app.use(
        express.static(uiDist, {
          maxAge: "1h",
          setHeaders(res, filePath) {
            if (path.basename(filePath) === "index.html") {
              res.set("Cache-Control", "no-cache");
            }
          },
        }),
      );
      // SPA fallback. Only for non-asset routes — if the browser asks for
      // /assets/something.js that doesn't exist, we must NOT serve the HTML
      // shell: the browser would try to load it as a JavaScript module, fail
      // with a MIME-type error, and cache that broken response. Return 404
      // instead. The index.html response itself is no-cache so a subsequent
      // deploy's updated asset hashes are picked up on next load.
      app.get(/.*/, (req, res) => {
        if (req.path.startsWith("/assets/")) {
          res.status(404).end();
          return;
        }
        res
          .status(200)
          .set("Content-Type", "text/html")
          .set("Cache-Control", "no-cache")
          .end(currentIndexHtml());
      });
    } else {
      console.warn("[paperclip] UI dist not found; running in API-only mode");
    }
  }

  if (opts.uiMode === "vite-dev") {
    const uiRoot = path.resolve(__dirname, "../../ui");
    const publicUiRoot = path.resolve(uiRoot, "public");
    const hmrPort = resolveViteHmrPort(opts.serverPort);
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      root: uiRoot,
      appType: "custom",
      server: {
        middlewareMode: true,
        hmr: {
          host: opts.bindHost,
          port: hmrPort,
          clientPort: hmrPort,
        },
        allowedHosts: privateHostnameGateEnabled ? Array.from(privateHostnameAllowSet) : undefined,
      },
    });
    viteHtmlRenderer = createCachedViteHtmlRenderer({
      vite,
      uiRoot,
      brandHtml: applyUiBranding,
    });
    const renderViteHtml = viteHtmlRenderer;

    if (fs.existsSync(publicUiRoot)) {
      app.use(express.static(publicUiRoot, { index: false }));
    }
    app.get(/.*/, async (req, res, next) => {
      if (!shouldServeViteDevHtml(req)) {
        next();
        return;
      }
      try {
        const html = await renderViteHtml.render(req.originalUrl);
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  }

  app.use(errorHandler);

  jobCoordinator.start();
  scheduler.start();
  const feedbackExportTimer = opts.feedbackExportService
    ? setInterval(() => {
      void opts.feedbackExportService?.flushPendingFeedbackTraces().catch((err) => {
        logger.error({ err }, "Failed to flush pending feedback exports");
      });
    }, FEEDBACK_EXPORT_FLUSH_INTERVAL_MS)
    : null;
  feedbackExportTimer?.unref?.();
  if (opts.feedbackExportService) {
    void opts.feedbackExportService.flushPendingFeedbackTraces().catch((err) => {
      logger.error({ err }, "Failed to flush pending feedback exports");
    });
  }
  void toolDispatcher.initialize().catch((err) => {
    logger.error({ err }, "Failed to initialize plugin tool dispatcher");
  });
  const devWatcher = opts.uiMode === "vite-dev"
    ? createPluginDevWatcher(
      lifecycle,
      async (pluginId) => (await pluginRegistry.getById(pluginId))?.packagePath ?? null,
    )
    : null;
  void loader.loadAll().then((result) => {
    if (!result) return;
    for (const loaded of result.results) {
      if (devWatcher && loaded.success && loaded.plugin.packagePath) {
        devWatcher.watch(loaded.plugin.id, loaded.plugin.packagePath);
      }
    }
  }).catch((err) => {
    logger.error({ err }, "Failed to load ready plugins on startup");
  });
  process.once("exit", () => {
    if (feedbackExportTimer) clearInterval(feedbackExportTimer);
    devWatcher?.close();
    viteHtmlRenderer?.dispose();
    hostServiceCleanup.disposeAll();
    hostServiceCleanup.teardown();
  });
  process.once("beforeExit", () => {
    void flushPluginLogBuffer();
  });

  return app;
}

// Dev-mode stub for the Stripe SDK so billingRoutes can mount even when
// STRIPE_SECRET_KEY isn't set. Endpoints that exercise the real SDK
// (checkout-session, portal-session, webhook constructEvent) throw a
// typed "Billing not configured" error that the routes translate to 503.
// Read-only endpoints (status) work via the DB unchanged.
function stripeStubForDev() {
  const notConfigured = () => {
    throw new HttpError(503, "Billing not configured. Set STRIPE_SECRET_KEY to enable checkout/portal/webhook.");
  };
  return {
    customers: { create: notConfigured, retrieve: notConfigured },
    checkout: { sessions: { create: notConfigured } },
    billingPortal: { sessions: { create: notConfigured } },
    subscriptions: { update: notConfigured, retrieve: notConfigured },
    webhooks: { constructEvent: notConfigured },
  };
}
