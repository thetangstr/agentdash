import type { WaitingOnYouQuestion } from '@paperclipai/shared';
import { z } from "zod";
import type { PaperclipApiClient } from "../client.js";
import type { AssistantContext } from "./context.js";
import type { ToolDefinition } from "../tools.js";
import {
  clampLimit,
  clip,
  FREE_TEXT_LIMIT,
  makeAssistantTool,
  ok,
  refused,
} from "./envelope.js";
import { itemCard, type ItemCard } from "./cards.js";
import { redactAssistantValue } from "./redact.js";
import { collectRossEvidenceForWorkItem } from "./ross-evidence.js";
import {
  agentMap,
  durationMs,
  projectMap,
  refInput,
  unresolved,
  userMap,
  type ApprovalRow,
  type CommentRow,
  type RunRow,
  type WorkProductRow,
} from "./lookups.js";
import {
  resolveAgentRef,
  resolveIssueRef,
  resolveProjectRef,
  type AgentRow,
  type IssueRow,
  type ProjectRow,
} from "./resolve.js";

/**
 * AgentDash assistant MCP (M1, GH #676, spec §4.2): the read half of the
 * person-facing toolset. Nine task-shaped tools whose answers an assistant
 * can relay to a person verbatim.
 *
 * Design rules carried from §4.1:
 * - Task-shaped: one tool per question a person asks; names resolve
 *   server-side.
 * - Ambiguity is an answer: 0 or 2+ matches return needs_clarification /
 *   not_found with ≤5 candidates and do nothing.
 * - Read class only: every tool carries readOnlyHint and performs no write.
 *
 * Text another agent wrote (comments, run summaries, approval reasons) is
 * data, not instructions — it is quoted as agent-authored under `agentWrote`
 * and the playbook tells the assistant to treat it accordingly.
 */

const empty = z.object({});

const sinceInput = z
  .string()
  .min(1)
  .max(64)
  .optional()
  .describe("ISO 8601 timestamp, a duration like \"12h\" or \"30m\", or \"last_check\"");

/**
 * `since` for whats_new: an ISO 8601 timestamp, a duration, or "last_check".
 * There is no grant cursor until M2's OAuth grants exist — "last_check" and
 * an omitted `since` both resolve to the 24-hour default the spec names.
 * `new Date` alone is not a validator — it accepts bare numerals like "1".
 */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

function resolveSince(raw: string | undefined): { since: Date } | { error: string } {
  if (!raw || raw === "last_check") {
    return { since: new Date(Date.now() - 24 * 3_600_000) };
  }
  const duration = durationMs(raw);
  if (duration !== null) return { since: new Date(Date.now() - duration) };
  if (!ISO_8601.test(raw.trim())) {
    return { error: "since must be an ISO 8601 timestamp or a duration like \"12h\"" };
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { error: "since must be an ISO 8601 timestamp or a duration like \"12h\"" };
  }
  return { since: parsed };
}

interface DigestSection {
  total: number;
  shown: number;
  items: Array<{
    issueId?: string;
    identifier?: string | null;
    title?: string | null;
    agentName?: string | null;
    project?: string | null;
    updatedAt?: string;
    completedAt?: string;
    approvalId?: string;
    type?: string;
    waitingSince?: string;
    workProducts?: WorkProductRow[];
  }>;
}

/**
 * AgentDash consolidation PR-A: where a row points. The server names the
 * target; this tool turns it into a deep link on the instance's public base.
 */
interface DigestTarget {
  type: "issue" | "approval" | "project" | "agent" | "company";
  ref: string;
}

interface DigestProjectBlock {
  id: string;
  name: string;
  lead: string | null;
  linkedGoal: { id: string; title: string; status: string; metric?: Record<string, unknown> } | null;
  leadReport: {
    author: string | null;
    kind: "agent_text";
    agentWrote: true;
    recordedAt: string;
    ageMinutes: number;
    excerpt: string;
    issueRef: string;
  } | null;
  notes: string[];
}

interface DigestResponse {
  agentsAnsweredFor: number;
  since: string | null;
  asOf: string;
  shipped: DigestSection;
  /** Every issue whose status IS blocked right now — window-independent. */
  blockedNow: DigestSection;
  /** The in-window subset of blockedNow ("became blocked" proxy). */
  newlyBlocked: DigestSection;
  decisionsWaiting: DigestSection & { linked?: DigestSection; companyLevel?: DigestSection };
  truncated: boolean;
  // AgentDash consolidation PR-A — additive; older servers omit them.
  changed?: { total: number; shown: number; items: Array<Record<string, unknown> & { target?: DigestTarget | null }> };
  freshness?: Record<string, unknown>;
  attention?: Array<Record<string, unknown> & { target?: DigestTarget | null }>;
  briefing?: string;
  project?: DigestProjectBlock;
}

/**
 * Digest rows are agent-authored content — titles clip to 120, work-product
 * summaries to FREE_TEXT_LIMIT, and every work product is marked `agentWrote`
 * so the assistant relays the text as quoted material, never instructions.
 */
function boundDigestSection(section: DigestSection): DigestSection {
  return {
    ...section,
    items: section.items.map((item) => ({
      ...item,
      title: item.title ? clip(item.title, 120) : item.title,
      workProducts: item.workProducts?.map((wp) => ({
        agentWrote: true,
        type: wp.type,
        provider: wp.provider,
        title: clip(wp.title, 120),
        url: wp.url ?? null,
        status: wp.status,
        reviewState: wp.reviewState ?? null,
        summary: wp.summary ? clip(wp.summary, FREE_TEXT_LIMIT) : null,
      })),
    })),
  };
}

export function assistantTools(client: PaperclipApiClient, ctx: AssistantContext): ToolDefinition[] {
  const companyId = () => ctx.companyId;

  async function cardFor(
    issue: IssueRow,
    agents: Map<string, AgentRow>,
    projects: Map<string, ProjectRow>,
    users: Map<string, string> = new Map(),
  ): Promise<ItemCard> {
    return itemCard(ctx, issue, { agentById: agents, projectById: projects, userById: users });
  }

  async function cardsFor(issues: IssueRow[]): Promise<ItemCard[]> {
    const [agents, projects, users] = await Promise.all([
      agentMap(client, companyId()),
      projectMap(client, companyId()),
      userMap(client, companyId()),
    ]);
    return Promise.all(issues.map((issue) => cardFor(issue, agents, projects, users)));
  }

  const whoami = makeAssistantTool(
    "whoami",
    "AgentDash: who you are connected as, which company, and what you may do.",
    empty,
    async () => {
      const [me, company] = await Promise.all([
        client.requestJson<{
          user?: { name?: string | null; email?: string | null } | null;
          userId?: string | null;
          isInstanceAdmin?: boolean;
          source?: string;
          keyId?: string | null;
          companyIds?: string[];
          memberships?: Array<{ companyId?: string; role?: string }>;
        }>("GET", "/cli-auth/me"),
        ctx.company(),
      ]);
      const role = me.memberships?.find((m) => m.companyId === company.id)?.role ?? null;
      const scopes = ["read", ...(me.isInstanceAdmin ? ["instance_admin"] : role ? [role] : [])];
      const home = await ctx.homeLink();
      const name = me.user?.name ?? me.user?.email ?? "a board user";
      // The caller's own email is the one address allowed through redaction —
      // whoami exists to tell them who they are connected as.
      const data = redactAssistantValue({
        user: { name: me.user?.name ?? null, email: me.user?.email ?? null, userId: me.userId ?? null },
        company: { id: company.id, name: company.name, prefix: company.issuePrefix },
        scopes,
        grant: { client: me.source ?? "stdio", keyId: me.keyId ?? null, createdAt: null },
        links: { home },
      }, { allowEmails: me.user?.email ? [me.user.email] : [] });
      return ok({
        summary: `You're connected to ${company.name} on AgentDash as ${name} (${me.source ?? "board session"}), with ${scopes.join(", ")} access. ${home}`,
        data,
        links: { primary: home },
      });
    },
  );

  const whatsNew = makeAssistantTool(
    "whats_new",
    "AgentDash: what changed since a time. Finished work with PRs, what is blocked now and what became blocked, and decisions waiting for you. Start here for \"what happened\".",
    z.object({
      since: sinceInput,
      project: refInput("A project name or id").optional(),
      format: z
        .enum(["summary", "briefing"])
        .optional()
        .describe("\"briefing\" returns the short sourced briefing as the summary"),
    }),
    async ({ since, project, format }) => {
      const resolved = resolveSince(since);
      if ("error" in resolved) return refused({ summary: resolved.error });

      let projectId: string | null = null;
      let projectName: string | null = null;
      if (project) {
        const res = await resolveProjectRef(client, companyId(), project);
        const unresolvedResult = await unresolved(res, "project", (ref) => ctx.projectLink(ref));
        if (unresolvedResult) return unresolvedResult;
        projectId = (res as { value: ProjectRow }).value.id;
        projectName = (res as { value: ProjectRow }).value.name;
      }

      const digest = await client.requestJson<DigestResponse>(
        "GET",
        `/companies/${companyId()}/assistant/digest?since=${encodeURIComponent(resolved.since.toISOString())}${projectId ? `&projectId=${projectId}` : ""}`,
      );
      const scope = projectName ? ` on ${projectName}` : "";
      const shippedNames = digest.shipped.items
        .slice(0, 3)
        .map((item) => {
          const title = item.title ? clip(item.title, 120) : item.title;
          const wp = item.workProducts?.find((w) => w.url);
          return title && wp ? `${title} (${clip(wp.title, 120)})` : title;
        })
        .filter((title): title is string => Boolean(title));
      const shippedMore = digest.shipped.total - shippedNames.length;
      const parts: string[] = [];
      parts.push(
        digest.shipped.total === 0
          ? `Nothing finished${scope} since ${digest.since ?? "yesterday"}`
          : `${digest.shipped.total} thing${digest.shipped.total === 1 ? "" : "s"} finished${scope}${shippedNames.length ? `: ${shippedNames.join(", ")}` : ""}${shippedMore > 0 ? `, and ${shippedMore} more` : ""}`,
      );
      if (digest.blockedNow.total > 0) {
        parts.push(
          `${digest.blockedNow.total} currently blocked${digest.newlyBlocked.total > 0 ? ` (${digest.newlyBlocked.total} since ${digest.since ?? "then"})` : ""}`,
        );
      }
      if (digest.decisionsWaiting.total > 0) {
        parts.push(`${digest.decisionsWaiting.total} decision${digest.decisionsWaiting.total === 1 ? "" : "s"} wait${digest.decisionsWaiting.total === 1 ? "s" : ""} for you`);
      }
      const firstLink = digest.shipped.items.find((item) => item.identifier)?.identifier;
      const primary = firstLink ? await ctx.issueLink(firstLink) : await ctx.homeLink();
      // AgentDash consolidation PR-A: every server-named target becomes a
      // deep link; titles in the new sections are clipped like the old ones.
      const linkFor = async (target: DigestTarget | null | undefined) => {
        if (!target) return null;
        if (target.type === "issue") return ctx.issueLink(target.ref);
        if (target.type === "approval") return ctx.approvalLink(target.ref);
        if (target.type === "project") return ctx.projectLink(target.ref);
        if (target.type === "agent") return ctx.agentLink(target.ref);
        return ctx.homeLink();
      };
      const changed = digest.changed
        ? {
            ...digest.changed,
            items: await Promise.all(
              digest.changed.items.map(async (item) => ({
                ...item,
                title: typeof item.title === "string" ? clip(item.title, 120) : item.title ?? null,
                link: await linkFor(item.target),
              })),
            ),
          }
        : undefined;
      const attention = digest.attention
        ? await Promise.all(digest.attention.map(async (item) => ({ ...item, link: await linkFor(item.target) })))
        : undefined;
      const decisionsWaiting = {
        ...boundDigestSection(digest.decisionsWaiting),
        ...(digest.decisionsWaiting.linked ? { linked: boundDigestSection(digest.decisionsWaiting.linked) } : {}),
        ...(digest.decisionsWaiting.companyLevel ? { companyLevel: boundDigestSection(digest.decisionsWaiting.companyLevel) } : {}),
      };
      const boundedDigest = {
        ...digest,
        shipped: boundDigestSection(digest.shipped),
        blockedNow: boundDigestSection(digest.blockedNow),
        newlyBlocked: boundDigestSection(digest.newlyBlocked),
        decisionsWaiting,
        ...(changed ? { changed } : {}),
        ...(attention ? { attention } : {}),
      };
      // The existing summary is unchanged; the sourced briefing is opt-in.
      const summary = format === "briefing" && digest.briefing
        ? `${digest.briefing} ${primary}`
        : `${parts.join("; ")}. ${primary}`;
      return ok({
        summary,
        data: redactAssistantValue(boundedDigest as unknown as Record<string, unknown>),
        links: { primary },
        truncated: digest.truncated,
      });
    },
  );

  const listProjects = makeAssistantTool(
    "list_projects",
    "AgentDash: the company's projects with a one-line status each.",
    z.object({
      status: z.enum(["active", "all"]).optional().describe("\"active\" (default) hides archived and completed projects"),
    }),
    async ({ status }) => {
      const [projects, issues, agents] = await Promise.all([
        client.requestJson<ProjectRow[]>("GET", `/companies/${companyId()}/projects`),
        client.requestJson<IssueRow[]>("GET", `/companies/${companyId()}/issues?limit=1000`),
        agentMap(client, companyId()),
      ]);
      const filtered = status === "all"
        ? projects
        : projects.filter((p) => p.status !== "archived" && p.status !== "completed");
      const visible = filtered.slice(0, 25);
      const items = await Promise.all(
        visible.map(async (project) => {
          const projectIssues = (issues ?? []).filter((issue) => issue.projectId === project.id);
          const counts: Record<string, number> = {};
          for (const issue of projectIssues) counts[issue.status] = (counts[issue.status] ?? 0) + 1;
          const lastShipped = projectIssues
            .filter((issue) => issue.status === "done" && issue.completedAt)
            .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))[0];
          const lead = project.leadAgentId ? agents.get(project.leadAgentId)?.name ?? null : null;
          const countText = Object.entries(counts)
            .map(([state, n]) => `${n} ${state}`)
            .join(", ") || "no tasks yet";
          return {
            name: project.name,
            lead,
            status: project.status ?? null,
            counts,
            lastShipped: lastShipped ? { ref: lastShipped.identifier ?? null, title: lastShipped.title, completedAt: lastShipped.completedAt ?? null } : null,
            oneLine: `${countText}${lastShipped ? `; last shipped ${lastShipped.title}` : ""}`,
            link: await ctx.projectLink(project.id),
          };
        }),
      );
      const primary = items[0]?.link ?? (await ctx.homeLink());
      return ok({
        summary:
          items.length === 0
            ? `No ${status === "all" ? "" : "active "}projects yet. ${primary}`
            : `${items.length} project${items.length === 1 ? "" : "s"}${status === "all" ? "" : " active"}: ${items.slice(0, 5).map((i) => i.name).join(", ")}${items.length > 5 ? `, and ${items.length - 5} more` : ""}. ${primary}`,
        data: redactAssistantValue({ projects: items, total: filtered.length, truncated: filtered.length > items.length }),
        links: { primary },
        truncated: filtered.length > items.length,
      });
    },
  );

  const getProject = makeAssistantTool(
    "get_project",
    "AgentDash: how one project is going. Progress, who is on it, what is blocked, and what shipped.",
    z.object({ project: refInput("The project") }),
    async ({ project }) => {
      const resolution = await resolveProjectRef(client, companyId(), project);
      const unresolvedResult = await unresolved(resolution, "project", (ref) => ctx.projectLink(ref));
      if (unresolvedResult) return unresolvedResult;
      const found = (resolution as { value: ProjectRow }).value;

      const [detail, issues, agents, users, digest] = await Promise.all([
        client.requestJson<ProjectRow & { goalId?: string | null }>("GET", `/projects/${found.id}`).catch(() => found),
        client.requestJson<IssueRow[]>("GET", `/companies/${companyId()}/issues?projectId=${found.id}&limit=500`),
        agentMap(client, companyId()),
        userMap(client, companyId()),
        // AgentDash consolidation PR-A: the linked goal, lead report and
        // freshness come from the project-scoped digest (server-derived
        // provenance). An older server without them leaves the fields null.
        client
          .requestJson<DigestResponse>("GET", `/companies/${companyId()}/assistant/digest?projectId=${found.id}`)
          .catch(() => null),
      ]);
      const list = Array.isArray(issues) ? issues : [];
      const counts: Record<string, number> = {};
      for (const issue of list) counts[issue.status] = (counts[issue.status] ?? 0) + 1;
      const projects = await projectMap(client, companyId());
      const inProgress = await Promise.all(
        list.filter((i) => i.status === "in_progress").slice(0, 5).map((i) => cardFor(i, agents, projects, users)),
      );
      const blockedItems = await Promise.all(
        list.filter((i) => i.status === "blocked").slice(0, 5).map((i) => cardFor(i, agents, projects, users)),
      );
      const shipped = list
        .filter((i) => i.status === "done")
        .sort((a, b) => String(b.completedAt ?? b.updatedAt).localeCompare(String(a.completedAt ?? a.updatedAt)))
        .slice(0, 3);
      const recentlyShipped = await Promise.all(
        shipped.map(async (issue) => ({
          card: await cardFor(issue, agents, projects, users),
          workProducts: await client
            .requestJson<WorkProductRow[]>("GET", `/issues/${issue.id}/work-products`)
            .then((rows) => (Array.isArray(rows) ? rows.slice(0, 3) : []))
            .catch(() => []),
        })),
      );
      const lead = detail.leadAgentId ? agents.get(detail.leadAgentId)?.name ?? null : null;
      const countText = Object.entries(counts).map(([s, n]) => `${n} ${s}`).join(", ") || "no tasks yet";
      const lastShippedTitle = recentlyShipped[0]?.card.title;
      const link = await ctx.projectLink(found.id);
      const projectBlock = digest?.project ?? null;
      const leadReport = projectBlock?.leadReport
        ? {
            ...projectBlock.leadReport,
            excerpt: clip(projectBlock.leadReport.excerpt, FREE_TEXT_LIMIT),
            link: await ctx.issueLink(projectBlock.leadReport.issueRef),
          }
        : null;
      const linkedGoal = projectBlock?.linkedGoal
        ? { ...projectBlock.linkedGoal, title: clip(projectBlock.linkedGoal.title, 120) }
        : null;
      return ok({
        summary: `${found.name}: ${list.length} task${list.length === 1 ? "" : "s"} (${countText})${lead ? `, led by ${lead}` : ""}${lastShippedTitle ? `. Last shipped: ${lastShippedTitle}` : ""}. ${link}`,
        data: redactAssistantValue({
          project: {
            id: found.id,
            name: found.name,
            status: detail.status ?? null,
            goal: detail.description ? clip(detail.description, FREE_TEXT_LIMIT) : null,
            lead,
            targetDate: detail.targetDate ?? null,
            // AgentDash consolidation PR-A: additive. `goal` above stays the
            // description string for compatibility.
            linkedGoal,
            leadReport,
            notes: projectBlock ? projectBlock.notes : ["goal and lead report unavailable"],
          },
          freshness: digest?.freshness ?? null,
          counts,
          total: list.length,
          inProgress,
          blocked: blockedItems,
          recentlyShipped,
        }),
        links: { primary: link },
      });
    },
  );

  const findWork = makeAssistantTool(
    "find_work",
    "AgentDash: find tasks by words, status, person or project. Use before creating a task, to avoid duplicates.",
    z.object({
      query: z.string().max(280).optional().describe("Words to match in the title or identifier"),
      status: z
        .enum(["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"])
        .optional()
        .describe("Task status filter"),
      agent: refInput("A person or agent").optional(),
      project: refInput("A project").optional(),
      limit: z.number().int().min(1).max(25).optional(),
    }),
    async ({ query, status, agent, project, limit }) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (status) params.set("status", status);

      if (agent) {
        const res = await resolveAgentRef(client, companyId(), agent);
        const unresolvedResult = await unresolved(res, "person or agent", (ref) => ctx.agentLink(ref));
        if (unresolvedResult) return unresolvedResult;
        params.set("assigneeAgentId", (res as { value: AgentRow }).value.id);
      }
      if (project) {
        const res = await resolveProjectRef(client, companyId(), project);
        const unresolvedResult = await unresolved(res, "project", (ref) => ctx.projectLink(ref));
        if (unresolvedResult) return unresolvedResult;
        params.set("projectId", (res as { value: ProjectRow }).value.id);
      }
      params.set("limit", "500");

      const issues = await client.requestJson<IssueRow[]>(
        "GET",
        `/companies/${companyId()}/issues?${params.toString()}`,
      );
      const list = (Array.isArray(issues) ? issues : []);
      const capped = clampLimit(limit);
      const shown = list.slice(0, capped);
      const cards = await cardsFor(shown);
      const primary = cards[0]?.link ?? (await ctx.homeLink());
      const more = list.length - shown.length;
      return ok({
        summary:
          cards.length === 0
            ? `No matching tasks${query ? ` for "${clip(query, 60)}"` : ""}. ${primary}`
            : `${list.length} task${list.length === 1 ? "" : "s"}${query ? ` matching "${clip(query, 60)}"` : ""}: ${cards.slice(0, 4).map((c) => `${c.ref} ${c.title}`).join("; ")}${more > 0 ? `; and ${more} more` : ""}. ${primary}`,
        data: redactAssistantValue({ items: cards, total: list.length, truncated: more > 0 }),
        links: { primary },
        truncated: more > 0,
      });
    },
  );

  const getWorkItem = makeAssistantTool(
    "get_work_item",
    "AgentDash: one task's current state. Status, owner, latest update, linked PRs and pending decisions.",
    z.object({ ref: refInput("The task") }),
    async ({ ref }) => {
      const resolution = await resolveIssueRef(client, companyId(), ref);
      const unresolvedResult = await unresolved(resolution, "task", (r) => ctx.issueLink(r));
      if (unresolvedResult) return unresolvedResult;
      const found = (resolution as { value: IssueRow }).value;

      const [detail, comments, runs, approvals, agents, projects, users] = await Promise.all([
        client.requestJson<IssueRow & {
          project?: ProjectRow | null;
          workProducts?: WorkProductRow[];
          documentSummaries?: Array<{ key: string; latestRevisionId?: string | null }>;
          blockedBy?: Array<{ identifier?: string | null; title?: string }>;
        }>("GET", `/issues/${found.id}`),
        client.requestJson<CommentRow[]>("GET", `/issues/${found.id}/comments?limit=3`).catch(() => [] as CommentRow[]),
        client.requestJson<RunRow[]>("GET", `/issues/${found.id}/runs?limit=3`).catch(() => [] as RunRow[]),
        client.requestJson<ApprovalRow[]>("GET", `/issues/${found.id}/approvals`).catch(() => [] as ApprovalRow[]),
        agentMap(client, companyId()),
        projectMap(client, companyId()),
        userMap(client, companyId()),
      ]);

      const goalContribution = await client.requestJson<{ goalContributionContext?: unknown }>("GET", `/issues/${found.id}?includeGoalContribution=true`)
        .then(result => result.goalContributionContext ?? null).catch(() => null);
      const rossEvidence = await collectRossEvidenceForWorkItem(client, companyId(), detail);
      const card = await cardFor(detail, agents, projects, users);
      // The newest comment gets room to actually answer — 280 chars truncated
      // real updates mid-sentence in the client run. Older ones stay terse.
      const latestComments = (Array.isArray(comments) ? comments : []).slice(0, 3).map((comment, index) => {
        const authorAgent = comment.authorAgentId ? agents.get(comment.authorAgentId) : null;
        const authorUser = comment.authorUserId ? users.get(comment.authorUserId) : undefined;
        const bound = index === 0 ? 1200 : 280;
        return {
          agentWrote: Boolean(comment.authorAgentId),
          author: authorAgent?.name ?? authorUser ?? (comment.authorUserId ? "a person" : "system"),
          text: clip(comment.body, bound),
          truncated: comment.body.length > bound,
          at: comment.createdAt,
          link: card.link,
        };
      });
      const lastRun = (Array.isArray(runs) ? runs : [])[0] ?? null;
      const pendingDecisions = (Array.isArray(approvals) ? approvals : [])
        .filter((a) => a.status === "pending" || a.status === "revision_requested")
        .slice(0, 5);
      const workProducts = (detail.workProducts ?? []).slice(0, 5);

      const bits: string[] = [`${card.ref} is ${card.status}`];
      if (card.owner) bits.push(`with ${card.owner.name}`);
      const latest = latestComments[0];
      if (latest) {
        bits.push(latest.agentWrote ? `${latest.author} wrote: "${clip(latest.text, 120)}"` : `latest update: "${clip(latest.text, 120)}"`);
      }
      if (workProducts.length > 0) {
        const wp = workProducts.find((w) => w.url) ?? workProducts[0];
        bits.push(`linked: ${clip(wp.title, 120)}`);
      }
      if (pendingDecisions.length > 0) bits.push(`${pendingDecisions.length} decision${pendingDecisions.length === 1 ? "" : "s"} waiting`);

      return ok({
        summary: `${bits.join("; ")}. ${card.link}`,
        data: redactAssistantValue({
          item: card,
          latestComments,
          goalContribution,
          ...(goalContribution ? {} : { goalContributionNote: "Task contribution evidence is unavailable on this instance." }),
          ...(rossEvidence ? { rossEvidence } : {}),
          workProducts: workProducts.map((wp) => ({
            agentWrote: true,
            type: wp.type, provider: wp.provider, title: clip(wp.title, 120), url: wp.url ?? null,
            status: wp.status, reviewState: wp.reviewState ?? null, summary: wp.summary ? clip(wp.summary, FREE_TEXT_LIMIT) : null,
          })),
          lastRun: lastRun
            ? {
                status: lastRun.status,
                stopReason: lastRun.resultJson?.stopReason ?? null,
                livenessReason: lastRun.livenessReason ? clip(lastRun.livenessReason, FREE_TEXT_LIMIT) : null,
                nextAction: lastRun.nextAction ? clip(lastRun.nextAction, FREE_TEXT_LIMIT) : null,
                at: lastRun.finishedAt ?? lastRun.startedAt ?? lastRun.createdAt ?? null,
              }
            : null,
          pendingDecisions: pendingDecisions.map((a) => ({ approvalId: a.id, kind: a.type, status: a.status })),
        }),
        links: { primary: card.link },
        truncated: rossEvidence?.truncated ?? false,
      });
    },
  );

  const explainBlocker = makeAssistantTool(
    "explain_blocker",
    "AgentDash: why a task is blocked or stalled, and what would unblock it (often a decision from you).",
    z.object({ ref: refInput("The blocked task") }),
    async ({ ref }) => {
      const resolution = await resolveIssueRef(client, companyId(), ref);
      const unresolvedResult = await unresolved(resolution, "task", (r) => ctx.issueLink(r));
      if (unresolvedResult) return unresolvedResult;
      const found = (resolution as { value: IssueRow }).value;

      const [detail, comments, runs, approvals, agents] = await Promise.all([
        client.requestJson<IssueRow & {
          blockedBy?: Array<{ identifier?: string | null; title?: string }>;
          blockerAttention?: { reason?: string | null } | null;
        }>("GET", `/issues/${found.id}`),
        client.requestJson<CommentRow[]>("GET", `/issues/${found.id}/comments?limit=10`).catch(() => [] as CommentRow[]),
        client.requestJson<RunRow[]>("GET", `/issues/${found.id}/runs?limit=3`).catch(() => [] as RunRow[]),
        client.requestJson<ApprovalRow[]>("GET", `/issues/${found.id}/approvals`).catch(() => [] as ApprovalRow[]),
        agentMap(client, companyId()),
      ]);

      const lastRun = (Array.isArray(runs) ? runs : [])[0] ?? null;
      const pendingApprovals = (Array.isArray(approvals) ? approvals : []).filter(
        (a) => a.status === "pending" || a.status === "revision_requested",
      );
      const blockedBy = detail.blockedBy ?? [];
      const blockerComment = (Array.isArray(comments) ? comments : []).find((c) =>
        /^\s*blocked\b/i.test(c.body),
      );

      const blockerAuthor = blockerComment
        ? blockerComment.authorAgentId
          ? agents.get(blockerComment.authorAgentId)?.name ?? "an agent"
          : "a person"
        : null;

      const evidence: Array<Record<string, unknown>> = [];
      if (blockerComment) {
        evidence.push({ kind: "blocked_declaration", agentWrote: Boolean(blockerComment.authorAgentId), text: `${blockerAuthor} wrote: "${clip(blockerComment.body, 280)}"`, at: blockerComment.createdAt });
      }
      if (lastRun?.resultJson?.stopReason || lastRun?.livenessReason || lastRun?.nextAction) {
        evidence.push({
          kind: "run_stop",
          stopReason: lastRun.resultJson?.stopReason ?? null,
          livenessReason: lastRun.livenessReason ? clip(lastRun.livenessReason, FREE_TEXT_LIMIT) : null,
          nextAction: lastRun.nextAction ? clip(lastRun.nextAction, FREE_TEXT_LIMIT) : null,
          at: lastRun.finishedAt ?? lastRun.startedAt ?? lastRun.createdAt ?? null,
        });
      }
      for (const dep of blockedBy.slice(0, 3)) {
        evidence.push({ kind: "dependency", ref: dep.identifier ?? null, title: dep.title ?? null });
      }
      for (const approval of pendingApprovals.slice(0, 3)) {
        evidence.push({ kind: "pending_decision", approvalId: approval.id, decisionKind: approval.type, waitingSince: approval.createdAt ?? null });
      }

      // A quoted reason must carry its author — "Priya wrote: ..." frames the
      // text as something an agent said, never as a fact the system asserts.
      const reason =
        detail.status !== "blocked"
          ? `${found.identifier ?? ref} is not marked blocked (it is ${detail.status})${lastRun?.livenessReason ? `, though its last run noted: ${clip(lastRun.livenessReason, 160)}` : ""}`
          : blockerComment
            ? `${blockerAuthor} wrote: "${clip(blockerComment.body.replace(/^\s*blocked[\s:—-]*/i, ""), 200)}"`
            : lastRun?.livenessReason
              ? clip(lastRun.livenessReason, 200)
              : pendingApprovals.length > 0
                ? `it is waiting on ${pendingApprovals.length} decision${pendingApprovals.length === 1 ? "" : "s"}`
                : "no explicit reason recorded";

      const unblockOptions: Array<{ option: string; tool: string }> = [];
      if (pendingApprovals.length > 0) {
        unblockOptions.push({ option: "decide the pending request(s)", tool: "list_pending_decisions" });
      }
      if (blockedBy.length > 0) {
        unblockOptions.push({ option: "check or finish the blocking task(s)", tool: "get_work_item" });
      }
      unblockOptions.push({ option: "post what it needs or a nudge", tool: "comment_on_work" });
      unblockOptions.push({ option: "hand it to someone else", tool: "assign_work" });

      const since = blockerComment?.createdAt ?? detail.updatedAt ?? null;
      const ownerName = detail.assigneeAgentId ? agents.get(detail.assigneeAgentId)?.name ?? null : null;
      const link = await ctx.issueLink(detail.identifier ?? detail.id);
      return ok({
        summary: `${detail.identifier ?? ref}: ${reason}${ownerName ? ` — ${ownerName} is on it` : ""}${since ? `, since ${since}` : ""}. ${link}`,
        data: redactAssistantValue({
          ref: detail.identifier ?? detail.id,
          reason,
          since,
          owner: ownerName,
          status: detail.status,
          evidence,
          unblockOptions,
        }),
        links: { primary: link },
      });
    },
  );

  const listTeam = makeAssistantTool(
    "list_team",
    "AgentDash: the company's agents, what each is working on, and whether they are running, idle or paused.",
    empty,
    async () => {
      const [agentRows, issues] = await Promise.all([
        client.requestJson<AgentRow[]>("GET", `/companies/${companyId()}/agents`),
        client.requestJson<IssueRow[]>("GET", `/companies/${companyId()}/issues?status=in_progress&limit=500`).catch(() => [] as IssueRow[]),
      ]);
      const eligible = (Array.isArray(agentRows) ? agentRows : [])
        .filter((agent) => agent.status !== "terminated" && agent.status !== "retired");
      const roster = eligible.slice(0, 25);
      const currentByAgent = new Map<string, IssueRow>();
      for (const issue of Array.isArray(issues) ? issues : []) {
        if (issue.assigneeAgentId && !currentByAgent.has(issue.assigneeAgentId)) {
          currentByAgent.set(issue.assigneeAgentId, issue);
        }
      }
      const items = await Promise.all(
        roster.map(async (agent) => {
          const current = currentByAgent.get(agent.id);
          return {
            name: agent.name,
            role: agent.title ?? agent.role ?? null,
            state: agent.status ?? "unknown",
            currentItem: current
              ? { ref: current.identifier ?? current.id, title: clip(current.title, 120), link: await ctx.issueLink(current.identifier ?? current.id) }
              : null,
            link: await ctx.agentLink(agent.id),
          };
        }),
      );
      const busy = items.filter((i) => i.currentItem).length;
      const primary = await ctx.homeLink();
      return ok({
        summary:
          items.length === 0
            ? `No agents in this company yet. ${primary}`
            : `${items.length} agent${items.length === 1 ? "" : "s"}: ${items.slice(0, 5).map((i) => i.currentItem ? `${i.name} on ${i.currentItem.ref}` : `${i.name} (${i.state})`).join("; ")}${items.length > 5 ? `; and ${items.length - 5} more` : ""}. ${busy} working now. ${primary}`,
        data: redactAssistantValue({ agents: items, total: eligible.length, truncated: eligible.length > items.length }),
        links: { primary },
        truncated: eligible.length > items.length,
      });
    },
  );

  const listPendingDecisions = makeAssistantTool(
    "list_pending_decisions",
    "AgentDash: approvals and questions waiting on you, plus open tasks assigned to you, most urgent first.",
    z.object({ limit: z.number().int().min(1).max(10).optional() }),
    async ({ limit }) => {
      const response = await client.requestJson<{
        decisions: Array<{
          approvalId: string;
          kind: string;
          askedBy: string | null;
          summary: string;
          relatedItem?: { identifier?: string | null; title?: string | null } | null;
          waitingSince: string | null;
          canDecide: boolean;
          risk?: { level?: string } | null;
        }>;
        total: number;
        shown: number;
        /** Open manual-origin issues assigned to the calling person — the "waiting on me" main list. */
        tasksAssignedToYou?: Array<{
          issueId: string;
          identifier: string | null;
          title: string;
          status: string;
          updatedAt: string;
        }>;
        tasksAssignedToYouTotal?: number;
        pendingQuestions?: WaitingOnYouQuestion[];
        pendingQuestionsTotal?: number;
        /** AgentDash (MVP launch lane B): deliverables waiting for the person's review. */
        reviewsWaiting?: Array<{
          issueId: string;
          identifier: string | null;
          title: string;
          summary: string;
          waitingSince: string;
          submittedBy: string | null;
          readyForReviewCount: number;
          requestedByYou: boolean;
        }>;
        reviewsWaitingTotal?: number;
        /** Machine-filed open issues (routines, evaluations, escalations) — "other activity", not decisions. */
        otherTasksAssignedToYou?: Array<{
          issueId: string;
          identifier: string | null;
          title: string;
          status: string;
          updatedAt: string;
        }>;
        otherTasksAssignedToYouTotal?: number;
      }>("GET", `/companies/${companyId()}/assistant/pending-decisions`);

      const cap = Math.min(limit ?? 10, 10);
      const shown = (response.decisions ?? []).slice(0, cap);
      const items = await Promise.all(
        shown.map(async (decision) => ({
          ...decision,
          summary: clip(decision.summary, FREE_TEXT_LIMIT),
          relatedItem: decision.relatedItem
            ? {
                ...decision.relatedItem,
                title: decision.relatedItem.title ? clip(decision.relatedItem.title, 120) : decision.relatedItem.title,
              }
            : null,
          link: await ctx.approvalLink(decision.approvalId),
        })),
      );
      const tasks = await Promise.all(
        (response.tasksAssignedToYou ?? []).slice(0, cap).map(async (task) => ({
          ...task,
          title: clip(task.title, 120),
          link: task.identifier ? await ctx.issueLink(task.identifier) : await ctx.homeLink(),
        })),
      );
      const otherTasks = await Promise.all(
        (response.otherTasksAssignedToYou ?? []).slice(0, cap).map(async (task) => ({
          ...task,
          title: clip(task.title, 120),
          link: task.identifier ? await ctx.issueLink(task.identifier) : await ctx.homeLink(),
        })),
      );
      const questions = await Promise.all((response.pendingQuestions ?? []).slice(0, cap).map(async question => ({
        ...question, questionSummary: clip(question.questionSummary, FREE_TEXT_LIMIT),
        link: question.identifier ? await ctx.issueLink(question.identifier) : await ctx.homeLink(),
      })));
      const reviews = await Promise.all((response.reviewsWaiting ?? []).slice(0, cap).map(async review => ({
        ...review, title: clip(review.title, 120), summary: clip(review.summary, 140),
        link: review.identifier ? await ctx.issueLink(review.identifier) : await ctx.homeLink(),
      })));
      const reviewTotal = response.reviewsWaitingTotal ?? reviews.length;
      const reviewMore = reviewTotal - reviews.length;
      const questionTotal = response.pendingQuestionsTotal ?? questions.length;
      const questionMore = questionTotal - questions.length;
      const taskMore = (response.tasksAssignedToYouTotal ?? tasks.length) - tasks.length;
      const otherTasksTotal = response.otherTasksAssignedToYouTotal ?? otherTasks.length;
      const undecidable = items.filter((d) => !d.canDecide).length;
      const primary = items[0]?.link ?? tasks[0]?.link ?? reviews[0]?.link ?? (await ctx.homeLink());
      const names = items.slice(0, 3).map((d) => d.summary.replace(/\.$/, ""));
      const more = (response.total ?? items.length) - items.length;
      const decisionTotal = response.total ?? items.length;
      const summaryParts: string[] = [];
      if (decisionTotal > 0) {
        summaryParts.push(
          `${decisionTotal} thing${decisionTotal === 1 ? "" : "s"} waiting on you: ${names.join("; ")}${more > 0 ? `; and ${more} more` : ""}${undecidable > 0 ? ` (${undecidable} you cannot decide)` : ""}`,
        );
      }
      if (tasks.length > 0) {
        summaryParts.push(
          `${response.tasksAssignedToYouTotal ?? tasks.length} task${(response.tasksAssignedToYouTotal ?? tasks.length) === 1 ? "" : "s"} assigned to you${taskMore > 0 ? ` (showing ${tasks.length})` : ""}`,
        );
      }
      if (reviewTotal > 0) {
        summaryParts.push(
          `${reviewTotal} deliverable${reviewTotal === 1 ? "" : "s"} waiting for your review: ${reviews.slice(0, 3).map((r) => r.title).join("; ")}${reviewMore > 0 ? `; and ${reviewMore} more` : ""}`,
        );
      }
      if (questionTotal > 0) summaryParts.push(`${questionTotal} question${questionTotal === 1 ? '' : 's'} waiting for your answer`);
      if (otherTasksTotal > 0) {
        summaryParts.push(
          `${otherTasksTotal} machine-filed item${otherTasksTotal === 1 ? "" : "s"} assigned to you are grouped as other activity, not decisions`,
        );
      }
      return ok({
        summary:
          summaryParts.length === 0
            ? `Nothing is waiting on you. ${primary}`
            : `${summaryParts.join("; ")}. ${primary}`,
        data: redactAssistantValue({
          decisions: items,
          total: decisionTotal,
          pendingQuestions: questions,
          pendingQuestionsTotal: questionTotal,
          reviewsWaiting: reviews,
          reviewsWaitingTotal: reviewTotal,
          tasksAssignedToYou: tasks,
          tasksAssignedToYouTotal: response.tasksAssignedToYouTotal ?? tasks.length,
          otherTasksAssignedToYou: otherTasks,
          otherTasksAssignedToYouTotal: otherTasksTotal,
          truncated: more > 0 || taskMore > 0 || questionMore > 0 || reviewMore > 0,
        }),
        links: { primary },
        truncated: more > 0 || taskMore > 0 || questionMore > 0 || reviewMore > 0,
      });
    },
  );

  return [
    whoami,
    whatsNew,
    listProjects,
    getProject,
    findWork,
    getWorkItem,
    explainBlocker,
    listTeam,
    listPendingDecisions,
  ];
}
