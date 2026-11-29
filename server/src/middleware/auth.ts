import { createHash } from "node:crypto";
import type { Request, RequestHandler } from "express";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, assistantGrants, companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { EVALUATOR_AGENT_ROLE, EVALUATOR_READ_ONLY_REASON, isEvaluatorWriteAllowed, isUuidLike, type DeploymentMode } from "@paperclipai/shared";
import {
  ASSISTANT_ACCESS_TOKEN_PREFIX,
  ASSISTANT_INSUFFICIENT_SCOPE,
  ASSISTANT_SCOPE_ADMIN,
  ASSISTANT_SCOPE_DECIDE,
  assistantStepUpChallenge,
  ASSISTANT_LOOPBACK_TOKEN_PREFIX,
  ASSISTANT_TASK_CREATE_LIMIT_PER_HOUR,
  ASSISTANT_WRITE_LIMIT_PER_HOUR,
  ASSISTANT_WRITE_RATE_LIMITED,
  assistantLoopbackWriteRoute,
  assistantRouteScope,
} from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger } from "./logger.js";
import { boardAuthService } from "../services/board-auth.js";
import { bridgeService } from "../services/bridge.js";
import { assistantOAuthService, assistantResourceUri } from "../services/assistant-oauth.js";
import { resolveAssistantLoopbackToken } from "../services/assistant-loopback.js";
import { BATCH_ITEM_TOKEN_PREFIX } from "@paperclipai/shared";
import { batchItemBodyDigest, consumeBatchItemCredential } from "../services/batch/item-credential.js";
import { runWithBatchActivityContext } from "../lib/batch-activity-context.js";
import { consumeAssistantWriteAllowance } from "../services/assistant-write-limits.js";
import { logActivity } from "../services/activity-log.js";

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// AgentDash: only this middleware can populate original board-key provenance.
// The bearer remains private to this actual Request and is never an actor flag.
type VerifiedBoardCredential = Readonly<{
  userId: string;
  keyId: string;
  bearer: string;
  expiresAt: number | null;
}>;
const verifiedBoardCredentials = new WeakMap<Request, VerifiedBoardCredential>();

export function verifiedBoardCredential(req: Request): VerifiedBoardCredential | null {
  const credential = verifiedBoardCredentials.get(req);
  return credential && req.actor.type === "board" && req.actor.source === "board_key"
    && req.actor.userId === credential.userId && req.actor.keyId === credential.keyId
    ? credential : null;
}

function normalizeRunId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return isUuidLike(trimmed) ? trimmed : undefined;
}

/**
 * The ONLY paths a `bridge_endpoint` credential may reach.
 *
 * This is the single most important control in the bridge. An endpoint token
 * lives on someone's laptop, is long-lived, and belongs to a machine we cannot
 * inspect — if it were usable as a general API key, enrolling a laptop would be
 * equivalent to issuing a company credential.
 *
 * Kept here, beside where the actor is minted, rather than in the router: a
 * check that lives far from the credential it governs is one that gets
 * forgotten when someone adds a route. Anything not on this list sees the
 * request as unauthenticated, exactly as if no token had been sent.
 */
const BRIDGE_ENDPOINT_ROUTES = new Set([
  "/api/bridge/poll",
  "/api/bridge/result",
  "/api/bridge/decline",
  // The machine describing itself to itself (owner, label, capabilities, the
  // company's co-worker flag) for `agentdash-connect check`. Reads nothing
  // about anyone else and changes nothing.
  "/api/bridge/whoami",
  // The steward inbox: read a position, move a position. Both are scoped to
  // the endpoint's own owner by the endpoint identity, and neither decides
  // anything -- resolving an approval from the inbox is the separate route
  // below, which carries its own single-use token.
  "/api/bridge/inbox/sync",
  "/api/bridge/inbox/ack",
  // Spends a handle minted for one approval at one revision. The credential
  // still decides nothing on its own -- see steward-inbox-decisions.ts.
  "/api/bridge/inbox/decide",
  // Inbox Connect: resolving a name, reading an action back, and confirming it.
  // None of these is a general write. `propose` mints a single-use handle over a
  // RESOLVED action and changes nothing; `confirm` spends that handle and
  // re-checks the person's permission before acting.
  "/api/bridge/inbox/agents",
  "/api/bridge/inbox/propose",
  "/api/bridge/inbox/confirm",
  // Spends a handle minted for one question to this endpoint's owner, and
  // answers it through the canonical answer path after re-checking that the
  // question is still theirs -- see steward-inbox-answers.ts.
  "/api/bridge/inbox/answer",
  // The person's own Claude reviewing their agents' work: read-only, scoped by
  // the endpoint's owner, and refused without `bridge:work` and the company's
  // coworker_bridge_enabled flag -- see steward-work.ts. `file` returns one
  // attachment's bytes and logs the download; `file-text` returns one page of
  // its extracted text, framed, and logs the read.
  "/api/bridge/work/list",
  "/api/bridge/work/read",
  "/api/bridge/work/run-log",
  "/api/bridge/work/file",
  "/api/bridge/work/file-text",
  // The send-back: `propose` reads the bundle back and mints a single-use
  // `reply` handle over it, writing nothing; `confirm` spends that handle and
  // applies the bundle as the endpoint's owner after re-checking their
  // authority -- see steward-work-reply.ts.
  "/api/bridge/work/propose",
  "/api/bridge/work/confirm",
  // Bytes for a send-back or a request (bridge-staged-files.ts): stored only
  // against a live handle that names the file's exact sha256 and size, and
  // attached only when that handle is confirmed.
  "/api/bridge/work/upload",
  // Asking someone else for work, and closing it out (steward-requests.ts).
  // `request` and `request/respond` mint a single-use handle over a resolved
  // brief or close-out and change nothing; `request/confirm` spends it and
  // re-checks the owner's authority before acting as them.
  "/api/bridge/work/request",
  "/api/bridge/work/request/respond",
  "/api/bridge/work/request/confirm",
  // Narrow workflow review; no raw task/verdict write authority is granted.
  "/api/bridge/reviews/inbox",
  "/api/bridge/reviews/pickup",
  "/api/bridge/reviews/propose",
  "/api/bridge/reviews/confirm",
]);

/** Path without query string or trailing slash, for allowlist comparison. */
function normalizedPath(req: Request): string {
  const raw = (req.originalUrl || req.url || "").split("?")[0];
  return raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

interface ActorMiddlewareOptions {
  deploymentMode: DeploymentMode;
  resolveSession?: (req: Request) => Promise<BetterAuthSessionResult | null>;
}

export function actorMiddleware(db: Db, opts: ActorMiddlewareOptions): RequestHandler {
  const boardAuth = boardAuthService(db);
  const bridge = bridgeService(db);
  const assistantOAuth = assistantOAuthService(db);
  return async (req, res, next) => {
    verifiedBoardCredentials.delete(req);
    req.verifiedCredential = undefined;
    req.actor =
      opts.deploymentMode === "local_trusted"
        ? {
            type: "board",
            userId: "local-board",
            userName: "Local Board",
            userEmail: null,
            isInstanceAdmin: true,
            source: "local_implicit",
          }
        : { type: "none", source: "none" };

    const runIdHeader = normalizeRunId(req.header("x-paperclip-run-id"));

    let authHeader = req.header("authorization");
    // AgentDash: honor the documented `x-agent-key` agent-auth header. Every onboarding
    // AGENTS.md surface instructs agents to "send your agent key as the `x-agent-key`
    // header on every request", but the server historically only read Authorization:
    // Bearer — so agents that followed their own instructions 401'd. When no Bearer
    // credential is present, map x-agent-key onto the same token validation path.
    const rawAgentKeyHeader = req.header("x-agent-key");
    const hasBearer = /^bearer(?:\s|$)/i.test(authHeader ?? "");
    // AgentDash: explicit credentials never inherit the no-credential local
    // operator. Empty, revoked and invalid keys must remain unauthenticated.
    if (hasBearer || rawAgentKeyHeader !== undefined) {
      req.actor = { type: "none", source: "none" };
      authHeader = hasBearer
        ? `Bearer ${(authHeader ?? "").slice("bearer".length).trim()}`
        : `Bearer ${rawAgentKeyHeader?.trim() ?? ""}`;
    }
    if (!authHeader?.toLowerCase().startsWith("bearer ")) {
      if (opts.deploymentMode === "authenticated" && opts.resolveSession) {
        let session: BetterAuthSessionResult | null = null;
        try {
          session = await opts.resolveSession(req);
        } catch (err) {
          logger.warn(
            { err, method: req.method, url: req.originalUrl },
            "Failed to resolve auth session from request headers",
          );
        }
        if (session?.user?.id && session.session?.id && session.session.userId === session.user.id) {
          const userId = session.user.id;
          const [roleRow, memberships] = await Promise.all([
            db
              .select({ id: instanceUserRoles.id })
              .from(instanceUserRoles)
              .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
              .then((rows) => rows[0] ?? null),
            db
              .select({
                companyId: companyMemberships.companyId,
                membershipRole: companyMemberships.membershipRole,
                status: companyMemberships.status,
              })
              .from(companyMemberships)
              .where(
                and(
                  eq(companyMemberships.principalType, "user"),
                  eq(companyMemberships.principalId, userId),
                  eq(companyMemberships.status, "active"),
                ),
              ),
          ]);
          req.actor = {
            type: "board",
            userId,
            userName: session.user.name ?? null,
            userEmail: session.user.email ?? null,
            companyIds: memberships.map((row) => row.companyId),
            memberships,
            isInstanceAdmin: Boolean(roleRow),
            runId: runIdHeader ?? undefined,
            source: "session",
          };
          req.verifiedCredential = { kind: "session", sessionId: session.session.id, userId };
          next();
          return;
        }
      }
      if (runIdHeader) req.actor.runId = runIdHeader;
      next();
      return;
    }

    const token = authHeader.slice("bearer ".length).trim();
    if (!token) {
      next();
      return;
    }

    // AgentDash (GH #677): an assistant OAuth access token. Resolved on prefix
    // before any other credential lookup — a `pcpa_` token can never be a
    // board or agent key, and skipping those lookups means an invalid
    // assistant token reaches zero credential tables.
    //
    // When resolution succeeds the actor is board-shaped but constrained on
    // three axes at once: ONE company (the grant's), a static route allowlist
    // (ASSISTANT_ROUTE_SCOPES — anything else is 403 even with a live token),
    // and a per-route scope (a grant without `agentdash:work` gets 403
    // `insufficient_scope` on work routes). Failure to resolve is not a fall-
    // through: the request stays unauthenticated and the route's own 401
    // (with WWW-Authenticate on the MCP endpoint) answers.
    if (token.startsWith(ASSISTANT_ACCESS_TOKEN_PREFIX)) {
      // Audience check: the token's bound resource must be THIS instance's
      // canonical assistant URI. A token minted elsewhere (or for another
      // resource) resolves to nothing and falls into the route's 401.
      const resolved = await assistantOAuth.resolveAccessToken(
        token,
        assistantResourceUri(req),
      );
      if (!resolved) {
        next();
        return;
      }
      const requiredScope = assistantRouteScope(req.method, normalizedPath(req));
      if (!requiredScope) {
        res.status(403).json({ error: "Assistant credentials cannot reach this route" });
        return;
      }
      if (!resolved.scopes.includes(requiredScope)) {
        if (normalizedPath(req) === "/api/mcp/assistant") {
          res.set(
            "WWW-Authenticate",
            `Bearer error="${ASSISTANT_INSUFFICIENT_SCOPE}", error_description="The grant does not include the ${requiredScope} scope"`,
          );
        }
        res.status(403).json({ error: ASSISTANT_INSUFFICIENT_SCOPE, required_scope: requiredScope });
        return;
      }
      req.actor = {
        type: "board",
        userId: resolved.userId,
        companyId: resolved.companyId,
        companyIds: [resolved.companyId],
        memberships: [
          {
            companyId: resolved.companyId,
            membershipRole: resolved.membershipRole,
            status: "active",
          },
        ],
        isInstanceAdmin: false,
        assistantGrantId: resolved.grantId,
        assistantScopes: resolved.scopes,
        assistantClientName: resolved.clientName,
        runId: runIdHeader || undefined,
        source: "assistant_grant",
      };
      req.verifiedCredential = { kind: "assistant", origin: resolved.origin };
      next();
      return;
    }

    // AgentDash (GH #677 security round): the assistant MCP endpoint's own
    // loopback credential. A `pcin_` token is minted in-process per MCP
    // request (see assistant-loopback.ts) so the toolset can call real REST
    // routes without a `pcpa_` bearer ever being valid there — the grant's
    // scopes already gated which TOOLS exist, and the toolset's §5 redaction
    // runs before anything leaves the envelope.
    //
    // Writes (GH #678): the M1 constraint was GET-only. M3 widens it to the
    // five routes the work tools wrap (ASSISTANT_LOOPBACK_WRITE_ROUTES), each
    // requiring `agentdash:work` on the grant, each drawing down the per-grant
    // hourly write budget (assistant-write-limits.ts). A write to anything
    // else — or on a read-only grant — is refused here, before the route.
    if (token.startsWith(ASSISTANT_LOOPBACK_TOKEN_PREFIX)) {
      const resolved = resolveAssistantLoopbackToken(token);
      if (!resolved) {
        next();
        return;
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) {
        const writeRoute = assistantLoopbackWriteRoute(req.method, normalizedPath(req));
        if (!writeRoute) {
          res.status(403).json({ error: "Assistant loopback credentials cannot write to this route" });
          return;
        }
        // Each allowlisted route names its required scope (M4, GH #679): the
        // five work routes take `agentdash:work`; the three gated-action
        // routes take the opt-in `agentdash:decide`.
        if (!resolved.scopes.includes(writeRoute.scope)) {
          // AgentDash admin powers (part 5): the admin scope is a step-up the
          // client can request on reconnect; say exactly which scopes to ask for.
          if (writeRoute.scope === ASSISTANT_SCOPE_ADMIN) {
            res.set("WWW-Authenticate", assistantStepUpChallenge(resolved.scopes, ASSISTANT_SCOPE_ADMIN));
          }
          res.status(403).json({ error: ASSISTANT_INSUFFICIENT_SCOPE, required_scope: writeRoute.scope });
          return;
        }
        // GH #745 review: the body is allowlisted too, not just the route.
        // The wrapped routes accept wider payloads (adapter overrides,
        // workspace settings, env) an assistant write must never set.
        const body = req.body;
        const forbiddenFields =
          body && typeof body === "object" && !Array.isArray(body)
            ? Object.keys(body).filter((key) => !writeRoute.bodyFields.includes(key))
            : [];
        if (forbiddenFields.length > 0 || (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body)))) {
          res.status(403).json({
            error: "assistant_write_field_forbidden",
            fields: forbiddenFields.length > 0 ? forbiddenFields : ["<non-object body>"],
          });
          return;
        }
        const allowance =
          writeRoute.consumesWriteAllowance === false
            ? { allowed: true as const }
            : consumeAssistantWriteAllowance(resolved.grantId, {
                taskCreate: writeRoute.taskCreate === true,
              });
        if (!allowance.allowed) {
          res.set("Retry-After", String(allowance.retryAfterSeconds));
          res.status(429).json({
            error: ASSISTANT_WRITE_RATE_LIMITED,
            limit:
              allowance.limit === "taskCreates"
                ? `${ASSISTANT_TASK_CREATE_LIMIT_PER_HOUR} new tasks per hour`
                : `${ASSISTANT_WRITE_LIMIT_PER_HOUR} writes per hour`,
            retryAfterSeconds: allowance.retryAfterSeconds,
          });
          return;
        }
      }
      req.actor = {
        type: "board",
        userId: resolved.userId,
        companyId: resolved.companyId,
        companyIds: [resolved.companyId],
        memberships: [
          {
            companyId: resolved.companyId,
            membershipRole: resolved.membershipRole,
            status: "active",
          },
        ],
        isInstanceAdmin: false,
        assistantGrantId: resolved.grantId,
        assistantScopes: resolved.scopes,
        assistantClientName: resolved.clientName,
        assistantLoopback: true,
        source: "assistant_grant",
      };
      req.verifiedCredential = { kind: "assistant", origin: resolved.origin,
        loopback: { expiresAt: resolved.expiresAt, lease: resolved.lease } };
      next();
      return;
    }

    // AgentDash admin powers (part 2): one item of a confirmed batch. The
    // runner (services/batch/runner.ts) mints a `pcbx_` token per item and
    // sends it over this server's own listener to the record's single-record
    // route. Resolved on prefix before any credential table is read; a
    // forged, expired or already-spent token resolves to nothing and the
    // request stays unauthenticated. The token is good for exactly one
    // (method, path, body); anything else is refused here, before the route.
    if (token.startsWith(BATCH_ITEM_TOKEN_PREFIX)) {
      const resolved = consumeBatchItemCredential(token);
      if (!resolved) {
        next();
        return;
      }
      const rawUrl = req.originalUrl || req.url || "";
      if (
        req.method.toUpperCase() !== resolved.binding.method
        || rawUrl.includes("?")
        || normalizedPath(req) !== resolved.binding.path
        || batchItemBodyDigest(req.body) !== resolved.binding.bodyDigest
      ) {
        res.status(403).json({ error: "This batch credential is not valid for this request" });
        return;
      }
      // Review of 8f1b669b0: an item of an assistant-prepared batch re-reads
      // its grant here, at the moment the request arrives, so a connection
      // revoked (or stripped of the admin scope) after the runner's per-item
      // check cannot carry the item. The runner and the issue routes check
      // too; this closes the window between them and the send.
      if (resolved.credential.kind === "assistant") {
        const credential = resolved.credential;
        const [grant] = await db
          .select({
            userId: assistantGrants.userId,
            companyId: assistantGrants.companyId,
            scopes: assistantGrants.scopes,
            revokedAt: assistantGrants.revokedAt,
            decisionsNeedTap: assistantGrants.decisionsNeedTap,
          })
          .from(assistantGrants)
          .where(eq(assistantGrants.id, credential.grantId));
        if (!grant || grant.revokedAt || grant.userId !== credential.userId || grant.companyId !== resolved.companyId
          || !grant.scopes.includes(ASSISTANT_SCOPE_ADMIN) || resolved.actor.assistantGrantId !== credential.grantId) {
          res.status(403).json({ error: "This assistant connection was revoked, so this record was not changed." });
          return;
        }
        // Review of c5941141b: a decision also needs the decide scope and never
        // a connection whose decisions need the person's tap, read here too so
        // a change between the runner's check and the send still stops it.
        if (resolved.binding.path.startsWith("/api/approvals/")
          && (!grant.scopes.includes(ASSISTANT_SCOPE_DECIDE) || grant.decisionsNeedTap)) {
          res.status(403).json({ error: "This assistant connection may no longer decide approvals, so this one was not decided. Decide it in AgentDash, on the Decisions page." });
          return;
        }
      }
      req.actor = { ...resolved.actor };
      req.verifiedCredential = {
        kind: "batch_item",
        batchId: resolved.batchId,
        itemId: resolved.itemId,
        companyId: resolved.companyId,
        origin: resolved.credential,
      };
      runWithBatchActivityContext(
        {
          batchId: resolved.batchId,
          itemId: resolved.itemId,
          companyId: resolved.companyId,
          origin: resolved.origin,
          // Part 5: an assistant-prepared batch names its connection on every row.
          ...(resolved.grantId ? { grantId: resolved.grantId } : {}),
          ...(resolved.client ? { client: resolved.client } : {}),
        },
        () => next(),
      );
      return;
    }

    const boardKey = await boardAuth.findBoardApiKeyByToken(token);
    if (boardKey) {
      const access = await boardAuth.resolveBoardAccess(boardKey.userId);
      if (access.user) {
        await boardAuth.touchBoardApiKey(boardKey.id);
        req.actor = {
          type: "board",
          userId: boardKey.userId,
          userName: access.user?.name ?? null,
          userEmail: access.user?.email ?? null,
          companyIds: access.companyIds,
          memberships: access.memberships,
          isInstanceAdmin: access.isInstanceAdmin,
          keyId: boardKey.id,
          runId: runIdHeader || undefined,
          source: "board_key",
        };
        verifiedBoardCredentials.set(req, Object.freeze({
          userId: boardKey.userId,
          keyId: boardKey.id,
          bearer: token,
          expiresAt: boardKey.expiresAt?.getTime() ?? null,
        }));
        next();
        return;
      }
    }

    // AgentDash-MK: a human's enrolled local machine.
    //
    // Resolved ONLY on the bridge's own routes. On any other path the token is
    // not even looked up, so a leaked endpoint credential cannot be used to
    // probe which routes exist, and a future route addition cannot accidentally
    // widen what an endpoint can reach.
    if (BRIDGE_ENDPOINT_ROUTES.has(normalizedPath(req))) {
      const endpoint = await bridge.resolveEndpointByToken(token);
      if (endpoint) {
        req.actor = {
          // `type: "none"` on purpose, not an oversight. Every existing
          // authorization helper branches on `type` ("board", "agent"), so a
          // bridge actor is refused by all of them by construction. Only the
          // bridge's own explicit `source === "bridge_endpoint"` check accepts
          // it. Belt and braces: even a misrouted bridge endpoint cannot pass
          // an ordinary guard.
          type: "none",
          companyId: endpoint.companyId,
          bridgeEndpointId: endpoint.id,
          source: "bridge_endpoint",
        };
        next();
        return;
      }
    }

    // AgentDash (Company Evaluator, D11 / spec §10.2): read-only is a property
    // of the principal — the evaluator agent — not of one credential. Every
    // credential that resolves to that agent (an evaluator key, an ordinary key
    // minted on it, a heartbeat-issued local JWT) mints a read-only actor, and a
    // read-only actor's non-safe request is refused here, before any router,
    // unless its path is on the evaluator write allowlist. The refusal is
    // recorded as `authz.refused` (fire-and-forget; the response never waits).
    const refuseIfReadOnly = (companyId: string, agentId: string): boolean => {
      if (!req.actor.readOnly || isEvaluatorWriteAllowed(req.method, normalizedPath(req))) return false;
      void logActivity(db, {
        companyId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "authz.refused",
        entityType: "agent",
        entityId: agentId,
        details: { method: req.method, routePath: normalizedPath(req), reasonCode: EVALUATOR_READ_ONLY_REASON },
      }).catch((err) => {
        logger.warn({ err }, "authz.refused record failed (evaluator read-only gate)");
      });
      res.status(403).json({ error: "This principal is read-only", code: EVALUATOR_READ_ONLY_REASON });
      return true;
    };

    const tokenHash = hashToken(token);
    const key = await db
      .select()
      .from(agentApiKeys)
      .where(and(eq(agentApiKeys.keyHash, tokenHash), isNull(agentApiKeys.revokedAt)))
      .then((rows) => rows[0] ?? null);

    if (!key) {
      const claims = verifyLocalAgentJwt(token);
      if (!claims) {
        next();
        return;
      }

      const agentRecord = await db
        .select()
        .from(agents)
        .where(eq(agents.id, claims.sub))
        .then((rows) => rows[0] ?? null);

      if (!agentRecord || agentRecord.companyId !== claims.company_id) {
        next();
        return;
      }

      if (agentRecord.status === "terminated" || agentRecord.status === "pending_approval") {
        next();
        return;
      }

      const jwtPrincipalKind = agentRecord.role === EVALUATOR_AGENT_ROLE ? "evaluator" : "agent";
      req.actor = {
        type: "agent",
        agentId: claims.sub,
        companyId: claims.company_id,
        keyId: undefined,
        runId: runIdHeader || normalizeRunId(claims.run_id),
        // AgentDash (GH #782): the run the JWT was minted for, which a header cannot override.
        jwtRunId: normalizeRunId(claims.run_id) || undefined,
        source: "agent_jwt",
        principalKind: jwtPrincipalKind,
        readOnly: jwtPrincipalKind === "evaluator",
      };
      req.verifiedCredential = { kind: "agent_jwt", expiresAt: claims.exp, agentId: claims.sub,
        companyId: claims.company_id, signedRunId: claims.run_id };
      if (refuseIfReadOnly(claims.company_id, claims.sub)) return;
      next();
      return;
    }

    await db
      .update(agentApiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(agentApiKeys.id, key.id));

    const agentRecord = await db
      .select()
      .from(agents)
      .where(eq(agents.id, key.agentId))
      .then((rows) => rows[0] ?? null);

    if (!agentRecord || agentRecord.companyId !== key.companyId || agentRecord.status === "terminated" || agentRecord.status === "pending_approval") {
      next();
      return;
    }

    const principalKind = key.principalKind === "evaluator" || agentRecord.role === EVALUATOR_AGENT_ROLE ? "evaluator" : "agent";
    req.actor = {
      type: "agent",
      agentId: key.agentId,
      companyId: key.companyId,
      keyId: key.id,
      runId: runIdHeader || undefined,
      source: "agent_key",
      principalKind,
      readOnly: principalKind === "evaluator",
    };

    if (refuseIfReadOnly(key.companyId, key.agentId)) return;

    next();
  };
}

export function requireBoard(req: Express.Request) {
  return req.actor.type === "board";
}
