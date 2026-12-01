/**
 * AgentDash: an issue waits on a job in an external job system (first: Launch
 * Studio) and is handed back to its assignee when the job finishes. See
 * services/external-job-waits.ts for the design and launch-studio-receipts.ts
 * for how receipts are read.
 *
 *   POST /issues/:id/external-job-waits   register (or return) the issue's one-use wait
 *   GET  /issues/:id/external-job-waits   the issue's waits and what consumed them
 *
 *   POST /issues/:id/external-job-waits/:waitId/bind   bind the exact job (at dispatch)
 *
 * Who may register or bind: the issue's current assignee agent, or a human board user
 * of the company. Assistant grants and other agents may not. The company must
 * be configured to read that job system project (slug prefix), so a wait can
 * never point HQ at another tenant's project.
 */
import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { assertCompanyAccess } from "./authz.js";
import { assertIssueIdVisible } from "./visibility.js";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { issueService } from "../services/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { externalJobWaitService, parseBindJobInput, parseExternalJobWaitInput, publicWaitView } from "../services/external-job-waits.js";
import { launchStudioProjectAllowed, type LaunchStudioReceiptsConfig } from "../services/launch-studio-receipts.js";

export function externalJobWaitRoutes(
  db: Db,
  options: {
    launchStudio: LaunchStudioReceiptsConfig | null;
    heartbeat?: Pick<ReturnType<typeof heartbeatService>, "wakeup">;
  },
) {
  const router = Router();
  const issuesSvc = issueService(db);
  const waits = externalJobWaitService(db, { heartbeat: options.heartbeat ?? heartbeatService(db) });

  async function loadIssue(req: Parameters<typeof assertCompanyAccess>[0], id: string) {
    const issue = await issuesSvc.getById(id);
    if (!issue) throw notFound("Issue not found");
    assertCompanyAccess(req, issue.companyId);
    await assertIssueIdVisible(db, req, issue.id, "Issue");
    return issue;
  }

  function actorFor(req: Parameters<typeof assertCompanyAccess>[0], assigneeAgentId: string | null) {
    if (req.actor.type === "agent" && req.actor.agentId) {
      if (assigneeAgentId !== req.actor.agentId) throw forbidden("Only the issue's assignee agent can manage what it is waiting on.");
      return { type: "agent" as const, id: req.actor.agentId, runId: req.actor.runId ?? null };
    }
    if (req.actor.type === "board" && req.actor.source !== "assistant_grant" && req.actor.userId) {
      return { type: "user" as const, id: req.actor.userId };
    }
    throw forbidden("Only the issue's assignee agent or a board user can manage a wait.");
  }

  router.post("/issues/:id/external-job-waits", async (req, res) => {
    const issue = await loadIssue(req, req.params.id as string);
    const actor = actorFor(req, issue.assigneeAgentId);
    const wait = parseExternalJobWaitInput(req.body);
    if (wait.provider === "launch_studio" && !launchStudioProjectAllowed(options.launchStudio, issue.companyId, wait.projectSlug)) {
      throw unprocessable("This company is not configured to wait on that Launch Studio project.");
    }
    const result = await waits.registerWait({ companyId: issue.companyId, issueId: issue.id, wait, actor });
    // The private hand-off code goes to the registrant (and board users), for the job's dispatch.
    res.status(result.created ? 201 : 200).json({
      wait: { ...publicWaitView(result.wait), handoffToken: result.wait.status === "waiting" ? result.wait.handoffToken : null },
      created: result.created,
    });
  });

  /** Bind the exact job to the open wait: the operator dispatching it, or the assignee once told the id. */
  router.post("/issues/:id/external-job-waits/:waitId/bind", async (req, res) => {
    const issue = await loadIssue(req, req.params.id as string);
    const actor = actorFor(req, issue.assigneeAgentId);
    const waitId = req.params.waitId as string;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(waitId)) throw notFound("Wait not found");
    const { jobId } = parseBindJobInput(req.body);
    const wait = await waits.bindJob({ companyId: issue.companyId, issueId: issue.id, waitId, jobId, actor });
    res.json({ wait: publicWaitView(wait) });
  });

  router.get("/issues/:id/external-job-waits", async (req, res) => {
    const issue = await loadIssue(req, req.params.id as string);
    const rows = await waits.listForIssue(issue.companyId, issue.id);
    const board = req.actor.type === "board" && req.actor.source !== "assistant_grant";
    res.json({ waits: rows.map((row) => ({ ...publicWaitView(row), ...(board && row.status === "waiting" ? { handoffToken: row.handoffToken } : {}) })) });
  });

  return router;
}
