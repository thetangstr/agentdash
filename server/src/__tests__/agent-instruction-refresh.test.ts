// agent-instruction-refresh-service unit tests.
//
// Pattern: mock-DB style (matches verdicts.test.ts) plus an in-memory
// fake instructions service so we can sequence reads/writes without touching
// real disk paths.
import { describe, expect, it, vi, beforeEach } from "vitest";

import {
  agentInstructionRefreshService,
  __resetAgentInstructionRefreshCache,
  type SourceArchetype,
} from "../services/agent-instruction-refresh.ts";

const mockLogActivity = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
  setPluginEventBus: vi.fn(),
  publishPluginDomainEvent: vi.fn(),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

interface AgentFixture {
  id: string;
  companyId: string;
  name: string;
  role: string;
  status: string;
  adapterType?: string;
  adapterConfig: Record<string, unknown>;
  /** Joined from the company row; absent when a test does not model it. */
  productProfile?: string | null;
  performanceManagerAgentId?: string | null;
}

interface DbStubOptions {
  agents?: AgentFixture[];
  /** Rows to return for refreshAllForCompany's listing query. */
  companyAgentIds?: Array<{ id: string }>;
}

/**
 * Lightweight stub mimicking drizzle's chainable select. We always pop the
 * next queued result on `.select()` — sequence matters for tests that call
 * the service multiple times.
 */
function makeDb(opts: DbStubOptions = {}) {
  const selectQueue: unknown[][] = [];

  const select = vi.fn(() => {
    const result = selectQueue.shift() ?? [];
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(() => chain);
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return chain;
  });

  const db = {
    select,
    insert: vi.fn(() => ({
      values: vi.fn(async () => undefined),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };

  function queueAgent(agent: AgentFixture | null) {
    selectQueue.push(agent ? [agent] : []);
  }

  function queueCompanyAgents(ids: string[]) {
    selectQueue.push(ids.map((id) => ({ id })));
  }

  return { db, queueAgent, queueCompanyAgents };
}

/**
 * Fake instructions service: keeps the bundled AGENTS.md in memory by agent.id,
 * counts writes, and lets tests assert exact persisted content.
 */
function makeFakeInstructions(initialBundles: Record<string, string>) {
  const bundles: Record<string, string> = { ...initialBundles };
  const writes: Array<{ agentId: string; content: string }> = [];

  const readFile = vi.fn(async (agent: { id: string }, _path: string) => {
    const content = bundles[agent.id];
    if (content === undefined) {
      throw new Error("Instructions file not found");
    }
    return { path: "AGENTS.md", content, size: content.length };
  });

  const writeFile = vi.fn(async (agent: { id: string }, _path: string, content: string) => {
    bundles[agent.id] = content;
    writes.push({ agentId: agent.id, content });
    return { adapterConfig: {} };
  });

  return {
    instructions: { readFile, writeFile } as any,
    bundles,
    writes,
  };
}

const COMPANY_ID = "company-1";
const AGENT_ID = "agent-1";

const SOURCE_DEFAULT = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v2 (current)
- new content
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v2
- new auth content
<!-- /AgentDash: agent-api-auth -->
`;

function makeSourceLoader(): (a: SourceArchetype) => Promise<string> {
  return async () => SOURCE_DEFAULT;
}

beforeEach(() => {
  mockLogActivity.mockClear();
  __resetAgentInstructionRefreshCache();
});

describe("agentInstructionRefreshService.refreshIfStale", () => {
  it("returns refreshed=false when bundle is byte-identical to source", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    // Bundle == source byte-for-byte → fast-path early return.
    const fake = makeFakeInstructions({ [AGENT_ID]: SOURCE_DEFAULT });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result).toEqual({
      refreshed: false,
      blocksUpdated: [],
      blocksAdded: [],
      blocksRemoved: [],
    });
    expect(fake.writes).toHaveLength(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("updates a stale block in place and writes a single activity row", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const stale = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v1 (OLD)
- old content
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v2
- new auth content
<!-- /AgentDash: agent-api-auth -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: stale });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(result.blocksUpdated).toEqual(["goals-eval-hitl"]);
    expect(result.blocksAdded).toEqual([]);
    expect(result.blocksRemoved).toEqual([]);
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.content).toContain("DoD v2 (current)");
    expect(fake.writes[0]!.content).not.toContain("DoD v1 (OLD)");
    expect(fake.writes[0]!.content).toContain("Worker prose."); // surrounding prose preserved

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity.mock.calls[0]![1]).toMatchObject({
      action: "instructions_refreshed",
      actorType: "system",
      actorId: "agent-instruction-refresh-service",
      entityType: "agent",
      entityId: AGENT_ID,
      details: {
        archetype: "default",
        blocksUpdated: ["goals-eval-hitl"],
        blocksAdded: [],
        blocksRemoved: [],
      },
    });
  });

  it("appends a missing block and reports it as blocksAdded", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const missingApiBlock = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v2 (current)
- new content
<!-- /AgentDash: goals-eval-hitl -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: missingApiBlock });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(result.blocksUpdated).toEqual([]);
    expect(result.blocksAdded).toEqual(["agent-api-auth"]);
    expect(fake.writes[0]!.content).toContain("API auth v2");
  });

  // Behaviour change: a generated block the source no longer carries is REMOVED.
  //
  // It used to be audit-only, which meant the generated default could never
  // shrink — dropping a block left it in every existing agent's bundle for ever,
  // so agents carried connector material for providers with no connection.
  it("removes a bundle-only generated block and reports it as blocksRemoved", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const withExtraBlock = `${SOURCE_DEFAULT}

<!-- AgentDash: old-deprecated-block -->
## removed feature
<!-- /AgentDash: old-deprecated-block -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: withExtraBlock });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(result.blocksRemoved).toEqual(["old-deprecated-block"]);
    expect(fake.writes).toHaveLength(1);

    const written = fake.writes[0]!.content;
    expect(written).not.toContain("old-deprecated-block");
    expect(written).not.toContain("## removed feature");
    // Everything the source still carries survives.
    expect(written).toContain("goals-eval-hitl");
    expect(written).toContain("agent-api-auth");
  });

  // The guarantee that makes removal safe: only GENERATED blocks are ours to
  // withdraw. Steward-authored prose and agent-specific text are never matched.
  it("removal never touches steward prose or agent-specific text", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const bundle = `# Casper

You are Casper, Chief of Staff to the Chief Business Officer.

## Steward note

Call Titus before touching a client file.

${SOURCE_DEFAULT}

<!-- AgentDash: old-deprecated-block -->
## removed feature
<!-- /AgentDash: old-deprecated-block -->

## Steward note, part two

This paragraph sits after the removed block and must survive.
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: bundle });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.blocksRemoved).toEqual(["old-deprecated-block"]);

    const written = fake.writes[0]!.content;
    expect(written).toContain("You are Casper, Chief of Staff to the Chief Business Officer.");
    expect(written).toContain("Call Titus before touching a client file.");
    expect(written).toContain("This paragraph sits after the removed block and must survive.");
    expect(written).not.toContain("## removed feature");
    // No accumulating gap where the block was.
    expect(written).not.toMatch(/\n{3,}/);
  });

  // Per-agent suppression: a generated block this agent should not carry.
  //
  // Some generated blocks describe a capability or plan tier an agent does not
  // have. Dropping them from the shared source would change every agent's
  // mandate, so suppression is per-agent and opt-in.
  it("suppresses a named generated block for one agent only", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Casper",
      role: "chief_of_staff",
      status: "active",
      adapterConfig: { instructionsSuppressedBlocks: ["agent-api-auth"] },
    });

    const fake = makeFakeInstructions({ [AGENT_ID]: SOURCE_DEFAULT });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(result.blocksRemoved).toEqual(["agent-api-auth"]);

    const written = fake.writes[0]!.content;
    expect(written).not.toContain("<!-- AgentDash: agent-api-auth");
    // Everything not suppressed is untouched.
    expect(written).toContain("<!-- AgentDash: goals-eval-hitl");
  });

  it("never re-adds a suppressed block on a later refresh", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Casper",
      role: "chief_of_staff",
      status: "active",
      adapterConfig: { instructionsSuppressedBlocks: ["agent-api-auth"] },
    });

    // Bundle already has the block stripped — the steady state after one pass.
    const stripped = SOURCE_DEFAULT.replace(
      /<!-- AgentDash: agent-api-auth[\s\S]*?<!-- \/AgentDash: agent-api-auth -->/,
      "",
    );
    const fake = makeFakeInstructions({ [AGENT_ID]: stripped });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.blocksAdded).toEqual([]);
    expect(result.refreshed).toBe(false);
    expect(fake.writes).toHaveLength(0);
  });

  it("suppression does not leak to an agent without a list", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const stripped = SOURCE_DEFAULT.replace(
      /<!-- AgentDash: agent-api-auth[\s\S]*?<!-- \/AgentDash: agent-api-auth -->/,
      "",
    );
    const fake = makeFakeInstructions({ [AGENT_ID]: stripped });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    // No list, so the block comes back exactly as it does today.
    expect(result.blocksAdded).toEqual(["agent-api-auth"]);
  });

  it("suppression cannot reach steward prose", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Casper",
      role: "chief_of_staff",
      status: "active",
      adapterConfig: { instructionsSuppressedBlocks: ["agent-api-auth", "not-a-real-block"] },
    });

    const bundle = `# Casper\n\nSteward note: call Titus first.\n\n${SOURCE_DEFAULT}`;
    const fake = makeFakeInstructions({ [AGENT_ID]: bundle });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    await svc.refreshIfStale(AGENT_ID);
    const written = fake.writes[0]!.content;
    expect(written).toContain("# Casper");
    expect(written).toContain("Steward note: call Titus first.");
  });

  it("is idempotent after a removal", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const bundle = `${SOURCE_DEFAULT}

<!-- AgentDash: old-deprecated-block -->
## removed feature
<!-- /AgentDash: old-deprecated-block -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: bundle });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    expect((await svc.refreshIfStale(AGENT_ID)).refreshed).toBe(true);
    const second = await svc.refreshIfStale(AGENT_ID);
    expect(second.refreshed).toBe(false);
    expect(second.blocksRemoved).toEqual([]);
    expect(fake.writes).toHaveLength(1);
  });

  it("updates multiple stale blocks in a single activity_log row", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const bothStale = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v1 (OLD)
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v1 (OLD)
<!-- /AgentDash: agent-api-auth -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: bothStale });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(new Set(result.blocksUpdated)).toEqual(
      new Set(["goals-eval-hitl", "agent-api-auth"]),
    );
    // Single activity row, combined details.
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    const details = mockLogActivity.mock.calls[0]![1].details as Record<string, unknown>;
    expect(new Set(details.blocksUpdated as string[])).toEqual(
      new Set(["goals-eval-hitl", "agent-api-auth"]),
    );
  });

  it("refreshes every role from the ONE default source — no role gets a persona archetype back", async () => {
    // This pins the collapse of the ceo/chief_of_staff archetypes. Before it,
    // a refresh dispatched by role, which meant an agent deliberately put on
    // the steward mandate could have CEO-persona blocks quietly reintroduced
    // on the next stale-check. Now the role must not matter: whatever an
    // agent's role says, the refresh source is `default`.
    const sourceCalls: SourceArchetype[] = [];
    const loader = async (a: SourceArchetype) => {
      sourceCalls.push(a);
      return SOURCE_DEFAULT;
    };

    const { db, queueAgent } = makeDb();

    queueAgent({
      id: "w",
      companyId: COMPANY_ID,
      name: "W",
      role: "general",
      status: "active",
      adapterConfig: {},
    });
    queueAgent({
      id: "c",
      companyId: COMPANY_ID,
      name: "Legacy CEO row",
      role: "ceo",
      status: "active",
      adapterConfig: {},
    });
    queueAgent({
      id: "s",
      companyId: COMPANY_ID,
      name: "Primary agent",
      role: "chief_of_staff",
      status: "active",
      adapterConfig: {},
    });

    const fake = makeFakeInstructions({
      w: SOURCE_DEFAULT,
      c: SOURCE_DEFAULT,
      s: SOURCE_DEFAULT,
    });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: loader,
      instructions: fake.instructions,
    });

    await svc.refreshIfStale("w");
    await svc.refreshIfStale("c");
    await svc.refreshIfStale("s");

    expect(sourceCalls).toEqual(["default", "default", "default"]);
  });

  it("is idempotent — second refresh after a successful one is a no-op", async () => {
    const { db, queueAgent } = makeDb();
    // queue twice — refreshIfStale loads the agent on each call
    const agent: AgentFixture = {
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    };
    queueAgent(agent);
    queueAgent(agent);

    const stale = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v1 (OLD)
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v2
- new auth content
<!-- /AgentDash: agent-api-auth -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: stale });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const first = await svc.refreshIfStale(AGENT_ID);
    expect(first.refreshed).toBe(true);

    const second = await svc.refreshIfStale(AGENT_ID);
    expect(second.refreshed).toBe(false);
    expect(second.blocksUpdated).toEqual([]);
    expect(fake.writes).toHaveLength(1); // still only one write
    expect(mockLogActivity).toHaveBeenCalledTimes(1); // still only one activity row
  });

  it("preserves role-specific interpolated content (proposal-created agent's ${p.name})", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Sasha",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    // Mimic the renderAgents() output: role-specific content + AgentDash blocks.
    const proposalAgentBundle = `# AGENTS.md — Sasha

## Role
Senior Marketing Strategist

## 90-day Goal
Drive 25% MoM growth in qualified leads

<!-- AgentDash: goals-eval-hitl -->
## DoD v1 (OLD)
- old content
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v2
- new auth content
<!-- /AgentDash: agent-api-auth -->
`;
    const fake = makeFakeInstructions({ [AGENT_ID]: proposalAgentBundle });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const result = await svc.refreshIfStale(AGENT_ID);
    expect(result.refreshed).toBe(true);
    expect(result.blocksUpdated).toEqual(["goals-eval-hitl"]);

    const persisted = fake.writes[0]!.content;
    // Role-specific content survives the refresh.
    expect(persisted).toContain("# AGENTS.md — Sasha");
    expect(persisted).toContain("Senior Marketing Strategist");
    expect(persisted).toContain("Drive 25% MoM growth in qualified leads");
    // Stale block was replaced.
    expect(persisted).toContain("DoD v2 (current)");
    expect(persisted).not.toContain("DoD v1 (OLD)");
  });
});

describe("agentInstructionRefreshService.refreshAllForCompany", () => {
  it("iterates active agents and returns per-agent results", async () => {
    const { db, queueCompanyAgents, queueAgent } = makeDb();

    // 1) Listing query returns two agent ids.
    queueCompanyAgents(["a1", "a2"]);
    // 2) Per-agent loadAgent queries (in order).
    queueAgent({
      id: "a1",
      companyId: COMPANY_ID,
      name: "A1",
      role: "general",
      status: "active",
      adapterConfig: {},
    });
    queueAgent({
      id: "a2",
      companyId: COMPANY_ID,
      name: "A2",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const stale = `Worker prose.

<!-- AgentDash: goals-eval-hitl -->
## DoD v1 (OLD)
<!-- /AgentDash: goals-eval-hitl -->

<!-- AgentDash: agent-api-auth -->
## API auth v2
- new auth content
<!-- /AgentDash: agent-api-auth -->
`;
    const fake = makeFakeInstructions({ a1: stale, a2: SOURCE_DEFAULT });

    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
    });

    const out = await svc.refreshAllForCompany(COMPANY_ID);
    expect(Object.keys(out).sort()).toEqual(["a1", "a2"]);
    expect(out.a1!.refreshed).toBe(true);
    expect(out.a2!.refreshed).toBe(false);
  });
});

describe("agentInstructionRefreshService backfill (AGE-8 / GH #554)", () => {
  const DEFAULT_BUNDLE: Record<string, string> = {
    "AGENTS.md": "Default worker bundle prose.\n",
    "HEARTBEAT.md": "heartbeat\n",
  };

  function makeBackfillFake(opts: { mode: "managed" | "external" | null }) {
    const bundles: Record<string, string> = {};
    const materializeCalls: Array<{ files: Record<string, string>; options: unknown }> = [];

    const readFile = vi.fn(async (agent: { id: string }, _path: string) => {
      const content = bundles[agent.id];
      if (content === undefined) throw new Error("Instructions file not found");
      return { path: "AGENTS.md", content, size: content.length };
    });
    const writeFile = vi.fn(async (agent: { id: string }, _path: string, content: string) => {
      bundles[agent.id] = content;
      return { adapterConfig: {} };
    });
    const getBundle = vi.fn(async () => ({ mode: opts.mode }));
    const materializeManagedBundle = vi.fn(async (
      agent: { id: string; adapterConfig?: unknown },
      files: Record<string, string>,
      options: unknown,
    ) => {
      materializeCalls.push({ files, options });
      // Mirror the real contract: the entry file becomes readable, and the
      // returned adapterConfig carries the managed-bundle keys.
      bundles[agent.id] = files["AGENTS.md"] ?? "";
      return {
        bundle: {},
        adapterConfig: {
          ...((agent.adapterConfig ?? {}) as Record<string, unknown>),
          instructionsBundleMode: "managed",
          instructionsFilePath: "/managed/AGENTS.md",
        },
      };
    });

    return {
      instructions: { readFile, writeFile, getBundle, materializeManagedBundle } as any,
      bundles,
      materializeCalls,
    };
  }

  it("backfills the default managed bundle when none exists and the adapter supports bundles", async () => {
    const { db, queueAgent } = makeDb();
    const fixture: AgentFixture = {
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Hermes Worker",
      role: "general",
      status: "active",
      adapterType: "hermes_local",
      adapterConfig: { hermesCommand: "/bin/hermes", promptTemplate: "legacy prompt" },
    };
    queueAgent(fixture);

    const fake = makeBackfillFake({ mode: null });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
      supportsBundle: (t) => t === "hermes_local",
      loadDefaultBundle: async () => DEFAULT_BUNDLE,
    });

    const result = await svc.refreshIfStale(AGENT_ID);

    expect(result.backfilled).toBe(true);
    expect(result.refreshed).toBe(true);

    // Materialized non-destructively: skip-existing so partial customizations win.
    expect(fake.materializeCalls).toHaveLength(1);
    expect(fake.materializeCalls[0]!.options).toMatchObject({
      entryFile: "AGENTS.md",
      replaceExisting: false,
      skipExisting: true,
    });

    // adapterConfig persisted: managed keys added, caller config preserved,
    // legacy prompt template stripped.
    expect(db.update).toHaveBeenCalled();
    const written = fixture.adapterConfig as Record<string, unknown>;
    expect(written.instructionsBundleMode).toBe("managed");
    expect(written.hermesCommand).toBe("/bin/hermes");
    expect(written).not.toHaveProperty("promptTemplate");

    // The backfilled AGENTS.md then went through the normal block refresh in
    // the same pass — the default prose gained the source's AgentDash blocks.
    expect(fake.bundles[AGENT_ID]).toContain("Default worker bundle prose.");
    expect(fake.bundles[AGENT_ID]).toContain("AgentDash: goals-eval-hitl");
    expect(result.blocksAdded).toEqual(["goals-eval-hitl", "agent-api-auth"]);

    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "instructions_backfilled" }),
    );
  });

  it("does not backfill when the adapter does not support bundles", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "Process Worker",
      role: "general",
      status: "active",
      adapterConfig: {},
    });

    const fake = makeBackfillFake({ mode: null });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
      supportsBundle: () => false,
      loadDefaultBundle: async () => DEFAULT_BUNDLE,
    });

    const result = await svc.refreshIfStale(AGENT_ID);

    expect(result).toEqual({
      refreshed: false,
      blocksUpdated: [],
      blocksAdded: [],
      blocksRemoved: [],
    });
    expect(fake.materializeCalls).toHaveLength(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("does not backfill an externally managed bundle", async () => {
    const { db, queueAgent } = makeDb();
    queueAgent({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      name: "External Bundle Worker",
      role: "general",
      status: "active",
      adapterType: "hermes_local",
      adapterConfig: { instructionsBundleMode: "external", instructionsRootPath: "/elsewhere" },
    });

    const fake = makeBackfillFake({ mode: "external" });
    const svc = agentInstructionRefreshService({
      db: db as any,
      loadSource: makeSourceLoader(),
      instructions: fake.instructions,
      supportsBundle: () => true,
      loadDefaultBundle: async () => DEFAULT_BUNDLE,
    });

    const result = await svc.refreshIfStale(AGENT_ID);

    expect(result.refreshed).toBe(false);
    expect(result.backfilled).toBeUndefined();
    expect(fake.materializeCalls).toHaveLength(0);
  });
});

describe("agentInstructionRefreshService — blocks that state they do not apply to this agent", () => {
  const SCOPED_SOURCE = `Worker prose.

<!-- AgentDash: agent-api-auth -->
## API auth
- for everyone
<!-- /AgentDash: agent-api-auth -->

<!-- AgentDash: performance-manager-guidance -->
### If you are the performance manager
- only the performance manager
<!-- /AgentDash: performance-manager-guidance -->

<!-- AgentDash: agentdash-mk-workforce -->
## AgentDash-MK: stewards
- agentdash_mk only
<!-- /AgentDash: agentdash-mk-workforce -->

<!-- AgentDash: agentdash-mk-deliverables -->
## AgentDash-MK: the weekly deliverable
- agentdash_mk only
<!-- /AgentDash: agentdash-mk-deliverables -->
`;

  async function refresh(fixture: Partial<AgentFixture>) {
    const { db, queueAgent } = makeDb();
    queueAgent({ id: AGENT_ID, companyId: COMPANY_ID, name: "Lena", role: "designer", status: "active", adapterConfig: {}, ...fixture });
    const fake = makeFakeInstructions({ [AGENT_ID]: SCOPED_SOURCE });
    const svc = agentInstructionRefreshService({ db: db as any, loadSource: async () => SCOPED_SOURCE, instructions: fake.instructions });
    const result = await svc.refreshIfStale(AGENT_ID);
    return { result, written: fake.bundles[AGENT_ID]! };
  }

  it("drops the AgentDash-MK blocks for an agent of a company that is not on agentdash_mk", async () => {
    const { result, written } = await refresh({ productProfile: "default", performanceManagerAgentId: "someone-else" });
    expect(result.blocksRemoved).toEqual(expect.arrayContaining(["agentdash-mk-workforce", "agentdash-mk-deliverables"]));
    expect(written).not.toContain("AgentDash: agentdash-mk-");
    expect(written).toContain("AgentDash: agent-api-auth");
    expect(written).toContain("Worker prose.");
  });

  it("keeps the AgentDash-MK blocks in an agentdash_mk company", async () => {
    const { written } = await refresh({ productProfile: "agentdash_mk", performanceManagerAgentId: "someone-else" });
    expect(written).toContain("AgentDash: agentdash-mk-workforce");
    expect(written).toContain("AgentDash: agentdash-mk-deliverables");
  });

  it("drops the performance-manager block unless the agent is (or may be) the effective performance manager", async () => {
    // Someone else is designated.
    expect((await refresh({ productProfile: "default", performanceManagerAgentId: "someone-else" })).written).not.toContain("performance-manager-guidance");
    // This agent is designated.
    expect((await refresh({ productProfile: "default", performanceManagerAgentId: AGENT_ID })).written).toContain("performance-manager-guidance");
    // Nobody designated: a Chief of Staff may be the effective manager and keeps it; another role does not.
    expect((await refresh({ productProfile: "default", performanceManagerAgentId: null, role: "chief_of_staff" })).written).toContain("performance-manager-guidance");
    expect((await refresh({ productProfile: "default", performanceManagerAgentId: null, role: "designer" })).written).not.toContain("performance-manager-guidance");
  });

  it("drops nothing extra when the company facts are unknown (fail safe)", async () => {
    const { result, written } = await refresh({});
    expect(result.refreshed).toBe(false);
    expect(written).toContain("agentdash-mk-workforce");
    expect(written).toContain("performance-manager-guidance");
  });

  it("brings the blocks back when the company moves to agentdash_mk or the agent becomes the manager", async () => {
    const first = await refresh({ productProfile: "default", performanceManagerAgentId: "someone-else" });
    expect(first.written).not.toContain("agentdash-mk-workforce");
    const { db, queueAgent } = makeDb();
    queueAgent({ id: AGENT_ID, companyId: COMPANY_ID, name: "Lena", role: "designer", status: "active", adapterConfig: {}, productProfile: "agentdash_mk", performanceManagerAgentId: AGENT_ID });
    const fake = makeFakeInstructions({ [AGENT_ID]: first.written });
    const svc = agentInstructionRefreshService({ db: db as any, loadSource: async () => SCOPED_SOURCE, instructions: fake.instructions });
    const again = await svc.refreshIfStale(AGENT_ID);
    expect(again.blocksAdded).toEqual(expect.arrayContaining(["agentdash-mk-workforce", "agentdash-mk-deliverables", "performance-manager-guidance"]));
  });
});

describe("agentInstructionRefreshService — platform rules served by the agentdash-platform skill", () => {
  const SKILL_SOURCE = `Worker prose.

<!-- AgentDash: agentdash-platform-skill -->
## More platform rules: the \`agentdash-platform\` skill
- Handing work to another agent → \`references/agent-handoffs.md\`
<!-- /AgentDash: agentdash-platform-skill -->

<!-- AgentDash: agent-api-auth -->
## API auth
<!-- /AgentDash: agent-api-auth -->

<!-- AgentDash: verify-before-asserting -->
## Do not state what you could not check
<!-- /AgentDash: verify-before-asserting -->

<!-- AgentDash: agent-handoffs -->
## Handing work to another agent
<!-- /AgentDash: agent-handoffs -->

<!-- AgentDash: attachment-text -->
## Reading files attached to an issue
<!-- /AgentDash: attachment-text -->
`;

  async function refresh(adapterType: string, receives: boolean, bundle = SKILL_SOURCE) {
    const { db, queueAgent } = makeDb();
    queueAgent({ id: AGENT_ID, companyId: COMPANY_ID, name: "Lena", role: "designer", status: "active", adapterType, adapterConfig: {} });
    const fake = makeFakeInstructions({ [AGENT_ID]: bundle });
    const svc = agentInstructionRefreshService({
      db: db as any, loadSource: async () => SKILL_SOURCE, instructions: fake.instructions,
      receivesSkills: () => receives,
    });
    const result = await svc.refreshIfStale(AGENT_ID);
    return { result, written: fake.bundles[AGENT_ID]! };
  }

  it("an agent whose adapter receives skills keeps the core blocks and the skill pointer, and reads the rest from the skill", async () => {
    const { result, written } = await refresh("codex_local", true);
    expect(result.blocksRemoved).toEqual(expect.arrayContaining(["agent-handoffs", "attachment-text"]));
    for (const kept of ["agent-api-auth", "verify-before-asserting", "agentdash-platform-skill"]) expect(written).toContain(`AgentDash: ${kept}`);
    expect(written).not.toContain("AgentDash: agent-handoffs");
    expect(written).toContain("Worker prose.");
  });

  it("an agent whose adapter has no skills keeps every block inline and does not get the skill pointer", async () => {
    const { result, written } = await refresh("http", false);
    expect(result.blocksRemoved).toEqual(["agentdash-platform-skill"]);
    for (const kept of ["agent-api-auth", "verify-before-asserting", "agent-handoffs", "attachment-text"]) expect(written).toContain(`AgentDash: ${kept}`);
  });

  it("moving an agent to an adapter without skills brings the rules back inline", async () => {
    const first = await refresh("codex_local", true);
    const back = await refresh("http", false, first.written);
    expect(back.result.blocksAdded).toEqual(expect.arrayContaining(["agent-handoffs", "attachment-text"]));
    expect(back.written).not.toContain("AgentDash: agentdash-platform-skill");
  });
});
