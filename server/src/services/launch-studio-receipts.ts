/**
 * AgentDash: reads Launch Studio job receipts for projects that issues wait
 * on, and hands them to `externalJobWaitService.ingestReceipts`.
 *
 * Studio does not push. Its read-only `get_status` tool returns `jobReceipts`
 * ({id, stage, state, endedAt, revision}, newest job id first, operator-started
 * jobs included) and `nextReceiptCursor` for older ones (thetangstr/video_maker#2).
 * Reading is the delivery path: the waits are durable and Studio keeps its job
 * history, so a missed read or an HQ restart is recovered by the next read.
 *
 * Tenant scope is configuration, not trust in the caller: one company may read
 * only project slugs under its configured prefix, registration of a wait
 * outside it is refused, and a company without configuration cannot wait on
 * Studio at all.
 *
 * Configuration (instance env, read once at start):
 *   AGENTDASH_LAUNCH_STUDIO_RECEIPTS='{"url":"https://…/mcp","bearerFile":"/path/to/bearer",
 *     "companies":{"<companyId>":{"slugPrefix":"yarda-growth-"}},"intervalSec":60}'
 * The bearer is read from the file on every poll (rotation needs no restart)
 * and is never logged or stored.
 */
import { readFile } from "node:fs/promises";
import { logger } from "../middleware/logger.js";
import { parseExternalJobReceipts, externalJobLaunchedAt, type ExternalJobReceipt } from "./external-job-waits.js";

export interface LaunchStudioReceiptsConfig {
  url: string;
  bearerFile: string;
  companies: Record<string, { slugPrefix: string }>;
  intervalSec: number;
}

const MAX_PAGES = 20;
const SOURCE = "launch_studio:get_status";

export function parseLaunchStudioReceiptsConfig(raw: string | undefined | null): LaunchStudioReceiptsConfig | null {
  if (!raw || !raw.trim()) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    logger.error("AGENTDASH_LAUNCH_STUDIO_RECEIPTS is not JSON; Launch Studio receipts are off");
    return null;
  }
  const url = typeof parsed.url === "string" ? parsed.url : "";
  const bearerFile = typeof parsed.bearerFile === "string" ? parsed.bearerFile : "";
  const companiesRaw = (parsed.companies ?? {}) as Record<string, unknown>;
  const companies: LaunchStudioReceiptsConfig["companies"] = {};
  for (const [companyId, value] of Object.entries(companiesRaw)) {
    const prefix = (value as { slugPrefix?: unknown })?.slugPrefix;
    // A prefix must end in "-" and be specific: an empty or one-word prefix would let a company read others' projects.
    if (typeof prefix === "string" && /^[a-z0-9][a-z0-9-]{2,}-$/.test(prefix)) companies[companyId] = { slugPrefix: prefix };
  }
  // Tenant scope: no company's prefix may contain or equal another's, or one
  // company could wait on (and read) the other's projects.
  const prefixes = Object.entries(companies);
  for (const [a, ca] of prefixes) {
    for (const [b, cb] of prefixes) {
      if (a !== b && cb.slugPrefix.startsWith(ca.slugPrefix)) {
        logger.error("AGENTDASH_LAUNCH_STUDIO_RECEIPTS gives two companies overlapping slug prefixes; Launch Studio receipts are off");
        return null;
      }
    }
  }
  let validUrl = false;
  try {
    const u = new URL(url);
    validUrl = u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname));
  } catch { /* invalid */ }
  if (!validUrl || !bearerFile || Object.keys(companies).length === 0) {
    logger.error("AGENTDASH_LAUNCH_STUDIO_RECEIPTS needs an https url, a bearerFile and at least one company with a slugPrefix; Launch Studio receipts are off");
    return null;
  }
  const interval = Number(parsed.intervalSec);
  return { url, bearerFile, companies, intervalSec: Number.isFinite(interval) && interval >= 15 ? Math.min(interval, 3600) : 60 };
}

/** Whether a company may wait on this Studio project. */
export function launchStudioProjectAllowed(config: LaunchStudioReceiptsConfig | null, companyId: string, projectSlug: string) {
  const company = config?.companies[companyId];
  return Boolean(company && projectSlug.startsWith(company.slugPrefix) && projectSlug.length > company.slugPrefix.length);
}

type FetchLike = typeof fetch;

/** The smallest streamable-HTTP MCP client that calls one tool: initialize, initialized, tools/call. */
export async function callLaunchStudioTool(
  config: Pick<LaunchStudioReceiptsConfig, "url" | "bearerFile">,
  name: string,
  args: Record<string, unknown>,
  fetchImpl: FetchLike = fetch,
): Promise<unknown> {
  const bearer = (await readFile(config.bearerFile, "utf8")).trim();
  let session: string | null = null;
  let nextId = 1;
  async function post(message: Record<string, unknown>) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`,
    };
    if (session) headers["mcp-session-id"] = session;
    const res = await fetchImpl(config.url, { method: "POST", headers, body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(30_000) });
    session = res.headers.get("mcp-session-id") ?? session;
    if (!("id" in message)) return null;
    if (!res.ok) throw new Error(`Launch Studio HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) {
      for (const line of (await res.text()).split("\n")) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5)) as { id?: unknown };
        if (event.id === message.id) return event;
      }
      throw new Error("Launch Studio closed the stream without a result");
    }
    return (await res.json()) as unknown;
  }
  const init = await post({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agentdash-external-job-waits", version: "1" } } });
  if (!init || (init as { error?: unknown }).error) throw new Error("Launch Studio refused initialize");
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  const reply = (await post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as {
    result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown }; error?: { message?: string };
  } | null;
  if (!reply || reply.error) throw new Error(`Launch Studio ${name} failed: ${reply?.error?.message ?? "no reply"}`);
  const text = reply.result?.content?.find((c) => c.type === "text")?.text ?? "";
  if (reply.result?.isError) throw new Error(`Launch Studio ${name}: ${text.slice(0, 200)}`);
  if (reply.result?.structuredContent) return reply.result.structuredContent;
  return JSON.parse(text) as unknown;
}

/**
 * Every finished job of a project launched at or after `notBefore`, paging
 * back through the exclusive cursor until older jobs or the end. Jobs whose
 * launch time cannot be read are kept (they can still match an exact-id wait).
 */
export async function readLaunchStudioReceipts(
  config: Pick<LaunchStudioReceiptsConfig, "url" | "bearerFile">,
  projectSlug: string,
  notBefore: Date,
  fetchImpl?: FetchLike,
): Promise<{ receipts: ExternalJobReceipt[]; truncated: boolean }> {
  const out: ExternalJobReceipt[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const status = (await callLaunchStudioTool(config, "get_status",
      cursor ? { slug: projectSlug, receipts_before: cursor } : { slug: projectSlug }, fetchImpl)) as { jobReceipts?: unknown; nextReceiptCursor?: unknown };
    // A Studio without job receipts (before thetangstr/video_maker#2) answers get_status without the field:
    // say so on the waits instead of silently reading nothing.
    if (!status || !Array.isArray(status.jobReceipts)) throw new StudioReceiptsUnavailable();
    const receipts = parseExternalJobReceipts(status.jobReceipts);
    out.push(...receipts);
    const oldest = receipts.at(-1);
    const oldestLaunch = oldest ? externalJobLaunchedAt("launch_studio", oldest.id) : null;
    cursor = typeof status?.nextReceiptCursor === "string" ? status.nextReceiptCursor : null;
    if (!cursor || (oldestLaunch && oldestLaunch.getTime() < notBefore.getTime())) return { receipts: out, truncated: false };
  }
  return { receipts: out, truncated: true };
}

export class StudioReceiptsUnavailable extends Error {
  constructor() { super("Launch Studio get_status returned no jobReceipts"); this.name = "StudioReceiptsUnavailable"; }
}

/** A fixed code for the wait's `lastPollError` (visible to company members); the raw error stays in the server log. */
export function launchStudioPollErrorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const code = (err as { code?: unknown })?.code;
  if (code === "ENOENT" || code === "EACCES") return "bearer_unreadable";
  if (err instanceof StudioReceiptsUnavailable) return "studio_receipts_unavailable";
  const http = /Launch Studio HTTP (\d{3})/.exec(message);
  if (http) return `studio_http_${http[1]}`;
  if ((err as { name?: unknown })?.name === "TimeoutError" || /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/.test(message)) return "studio_unreachable";
  return "studio_protocol_error";
}

export interface LaunchStudioPollerDeps {
  config: LaunchStudioReceiptsConfig;
  waits: {
    openWaitProjects: (provider: "launch_studio") => Promise<Array<{ companyId: string; projectSlug: string; notBefore: Date }>>;
    ingestReceipts: (input: { companyId: string; provider: "launch_studio"; projectSlug: string; receipts: ExternalJobReceipt[]; source: string }) => Promise<{ consumed: string[] }>;
    recordPoll: (input: { companyId: string; provider: "launch_studio"; projectSlug: string; error: string | null }) => Promise<void>;
    dispatchPendingWakes: () => Promise<{ attempted: number }>;
  };
  fetchImpl?: FetchLike;
}

/** One pass: read every waited-on project, hand receipts over, then finish any pending wake. */
export async function pollLaunchStudioReceipts(deps: LaunchStudioPollerDeps) {
  const projects = await deps.waits.openWaitProjects("launch_studio");
  let consumed = 0;
  for (const project of projects) {
    // A wait registered while configuration allowed it, after configuration changed, is not read.
    if (!launchStudioProjectAllowed(deps.config, project.companyId, project.projectSlug)) {
      await deps.waits.recordPoll({ ...project, provider: "launch_studio", error: "not_configured_for_company" });
      continue;
    }
    try {
      const { receipts, truncated } = await readLaunchStudioReceipts(deps.config, project.projectSlug, project.notBefore, deps.fetchImpl);
      const result = await deps.waits.ingestReceipts({ companyId: project.companyId, provider: "launch_studio", projectSlug: project.projectSlug, receipts, source: SOURCE });
      consumed += result.consumed.length;
      if (truncated) logger.warn({ companyId: project.companyId, projectSlug: project.projectSlug }, "Launch Studio receipt history deeper than the page limit; older receipts not read");
      await deps.waits.recordPoll({ ...project, provider: "launch_studio", error: truncated ? "receipt_history_truncated" : null });
    } catch (err) {
      const code = launchStudioPollErrorCode(err);
      logger.warn({ companyId: project.companyId, projectSlug: project.projectSlug, code, err: err instanceof Error ? err.message.slice(0, 300) : String(err) }, "Launch Studio receipt read failed; retrying next poll");
      await deps.waits.recordPoll({ ...project, provider: "launch_studio", error: code });
    }
  }
  const wakes = await deps.waits.dispatchPendingWakes();
  return { projects: projects.length, consumed, wakesAttempted: wakes.attempted };
}
