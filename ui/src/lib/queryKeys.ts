export const queryKeys = {
  issueReports: {
    config: ["issue-reports", "config"] as const,
  },
  companies: {
    all: ["companies"] as const,
    detail: (id: string) => ["companies", id] as const,
    stats: ["companies", "stats"] as const,
  },
  companySkills: {
    list: (companyId: string) => ["company-skills", companyId] as const,
    detail: (companyId: string, skillId: string) => ["company-skills", companyId, skillId] as const,
    updateStatus: (companyId: string, skillId: string) =>
      ["company-skills", companyId, skillId, "update-status"] as const,
    file: (companyId: string, skillId: string, relativePath: string) =>
      ["company-skills", companyId, skillId, "file", relativePath] as const,
  },
  // AgentDash admin powers: a company's ceiling templates.
  ceilingTemplates: (companyId: string) => ["ceiling-templates", companyId] as const,
  // AgentDash admin powers (part 4): the admin audit, one entry per filter set.
  audit: (companyId: string, filters: unknown) => ["audit", companyId, filters] as const,
  agentDirectives: (companyId: string, agentId: string) => ["agent-directives", companyId, agentId] as const,
  agents: {
    list: (companyId: string) => ["agents", companyId] as const,
    detail: (id: string) => ["agents", "detail", id] as const,
    runtimeState: (id: string) => ["agents", "runtime-state", id] as const,
    taskSessions: (id: string) => ["agents", "task-sessions", id] as const,
    skills: (id: string) => ["agents", "skills", id] as const,
    instructionsBundle: (id: string) => ["agents", "instructions-bundle", id] as const,
    instructionsFile: (id: string, relativePath: string) =>
      ["agents", "instructions-bundle", id, "file", relativePath] as const,
    keys: (agentId: string) => ["agents", "keys", agentId] as const,
    configRevisions: (agentId: string) => ["agents", "config-revisions", agentId] as const,
    memory: (companyId: string, agentId: string) => ["agents", "memory", companyId, agentId] as const,
    adapterModels: (companyId: string, adapterType: string) =>
      ["agents", companyId, "adapter-models", adapterType] as const,
    adapterModelProfiles: (companyId: string, adapterType: string) =>
      ["agents", companyId, "adapter-model-profiles", adapterType] as const,
    detectModel: (companyId: string, adapterType: string) =>
      ["agents", companyId, "detect-model", adapterType] as const,
  },
  issues: {
    list: (companyId: string) => ["issues", companyId] as const,
    search: (companyId: string, q: string, projectId?: string, limit?: number) =>
      ["issues", companyId, "search", q, projectId ?? "__all-projects__", limit ?? "__no-limit__"] as const,
    listAssignedToMe: (companyId: string) => ["issues", companyId, "assigned-to-me"] as const,
    listMineByMe: (companyId: string) => ["issues", companyId, "mine-by-me"] as const,
    listTouchedByMe: (companyId: string) => ["issues", companyId, "touched-by-me"] as const,
    listUnreadTouchedByMe: (companyId: string) => ["issues", companyId, "unread-touched-by-me"] as const,
    labels: (companyId: string) => ["issues", companyId, "labels"] as const,
    listByProject: (companyId: string, projectId: string) =>
      ["issues", companyId, "project", projectId] as const,
    listByParent: (companyId: string, parentId: string) =>
      ["issues", companyId, "parent", parentId] as const,
    listByDescendantRoot: (companyId: string, rootIssueId: string) =>
      ["issues", companyId, "descendants", rootIssueId] as const,
    listByExecutionWorkspace: (companyId: string, executionWorkspaceId: string) =>
      ["issues", companyId, "execution-workspace", executionWorkspaceId] as const,
    detail: (id: string) => ["issues", "detail", id] as const,
    comments: (issueId: string) => ["issues", "comments", issueId] as const,
    interactions: (issueId: string) => ["issues", "interactions", issueId] as const,
    feedbackVotes: (issueId: string) => ["issues", "feedback-votes", issueId] as const,
    costSummary: (issueId: string) => ["issues", "cost-summary", issueId] as const,
    attachments: (issueId: string) => ["issues", "attachments", issueId] as const,
    documents: (issueId: string) => ["issues", "documents", issueId] as const,
    document: (issueId: string, key: string) => ["issues", "document", issueId, key] as const,
    documentRevisions: (issueId: string, key: string) => ["issues", "document-revisions", issueId, key] as const,
    activity: (issueId: string) => ["issues", "activity", issueId] as const,
    runs: (issueId: string) => ["issues", "runs", issueId] as const,
    approvals: (issueId: string) => ["issues", "approvals", issueId] as const,
    liveRuns: (issueId: string) => ["issues", "live-runs", issueId] as const,
    activeRun: (issueId: string) => ["issues", "active-run", issueId] as const,
    workProducts: (issueId: string) => ["issues", "work-products", issueId] as const,
  },
  // AgentDash: UX-2 (#783)
  shipped: (
    companyId: string,
    filters?: { projectId?: string; agentId?: string; issueId?: string; since?: string; accepted?: boolean; limit?: number },
  ) =>
    [
      "shipped",
      companyId,
      filters?.projectId ?? "",
      filters?.agentId ?? "",
      filters?.issueId ?? "",
      filters?.since ?? "",
      filters?.accepted ? "accepted" : "",
      // c4-polish review: callers that need a wider page must not share a
      // cache entry with the default-page callers.
      filters?.limit ?? "",
    ] as const,
  routines: {
    list: (companyId: string, filters?: { projectId?: string | null }) =>
      ["routines", companyId, filters?.projectId ?? "__all-projects__"] as const,
    detail: (id: string) => ["routines", "detail", id] as const,
    runs: (id: string) => ["routines", "runs", id] as const,
    activity: (companyId: string, id: string) => ["routines", "activity", companyId, id] as const,
  },
  executionWorkspaces: {
    list: (companyId: string, filters?: Record<string, string | boolean | undefined>) =>
      ["execution-workspaces", companyId, filters ?? {}] as const,
    summaryList: (companyId: string, filters?: Record<string, string | boolean | undefined>) =>
      ["execution-workspaces", companyId, "summary", filters ?? {}] as const,
    detail: (id: string) => ["execution-workspaces", "detail", id] as const,
    closeReadiness: (id: string) => ["execution-workspaces", "close-readiness", id] as const,
    workspaceOperations: (id: string) => ["execution-workspaces", "workspace-operations", id] as const,
  },
  environments: {
    list: (companyId: string) => ["environments", companyId] as const,
  },
  projects: {
    list: (companyId: string) => ["projects", companyId] as const,
    detail: (id: string) => ["projects", "detail", id] as const,
  },
  // AgentDash (GH #782)
  githubConnections: {
    list: (companyId: string) => ["github-connections", companyId] as const,
  },
  // AgentDash (GH #786)
  firstRun: (companyId: string) => ["first-run", companyId] as const,
  goals: {
    contributions: (companyId: string, goalId?: string) => goalId ? ["goals", "contributions", companyId, goalId] as const : ["goals", "contributions", companyId] as const,
    list: (companyId: string) => ["goals", companyId] as const,
    detail: (id: string) => ["goals", "detail", id] as const,
  },
  budgets: {
    overview: (companyId: string) => ["budgets", "overview", companyId] as const,
  },
  // AgentDash (scan 3 lane L): one cache entry for every billing-status reader.
  billing: {
    status: (companyId: string) => ["billing", "status", companyId] as const,
  },
  stewardships: {
    byAgent: (companyId: string, agentId: string) =>
      ["stewardships", companyId, agentId] as const,
    history: (companyId: string, agentId: string) =>
      ["stewardships", "history", companyId, agentId] as const,
  },
  myAgent: {
    detail: (companyId: string) => ["myAgent", companyId] as const,
    inbox: (companyId: string) => ["myAgent", "inbox", companyId] as const,
    /**
     * Distinct from `inbox` on purpose. That key holds the OPEN-only response
     * My Agent renders; this one holds the open-and-resolved response the Inbox
     * uses to scope its tabs. Sharing a key would let whichever query mounted
     * last decide what the other saw — and the failure mode is silent, because
     * both responses have the same shape.
     */
    inboxScope: (companyId: string) => ["myAgent", "inboxScope", companyId] as const,
    channels: (companyId: string) => ["myAgent", "channels", companyId] as const,
    hubspot: (companyId: string) => ["myAgent", "hubspot", companyId] as const,
    overrideInbox: (companyId: string) => ["myAgent", "overrideInbox", companyId] as const,
    governance: (companyId: string, agentId: string) =>
      ["myAgent", "governance", companyId, agentId] as const,
    currentWork: (companyId: string, agentId: string) =>
      ["myAgent", "currentWork", companyId, agentId] as const,
    activity: (companyId: string, agentId: string) =>
      ["myAgent", "activity", companyId, agentId] as const,
  },
  approvals: {
    list: (companyId: string, status?: string) =>
      ["approvals", companyId, status] as const,
    detail: (approvalId: string) => ["approvals", "detail", approvalId] as const,
    comments: (approvalId: string) => ["approvals", "comments", approvalId] as const,
    issues: (approvalId: string) => ["approvals", "issues", approvalId] as const,
  },
  mandates: {
    list: (companyId: string, granteeAgentId?: string) =>
      ["mandates", companyId, granteeAgentId] as const,
    attestations: (companyId: string, mandateId?: string) =>
      ["mandates", companyId, "attestations", mandateId] as const,
  },
  access: {
    invites: (companyId: string, state: string = "all", limit: number = 20) =>
      ["access", "invites", "paginated-v1", companyId, state, limit] as const,
    joinRequests: (companyId: string, status: string = "pending_approval") =>
      ["access", "join-requests", companyId, status] as const,
    companyMembers: (companyId: string) => ["access", "company-members", companyId] as const,
    channelBindings: (companyId: string) => ["access", "channel-bindings", companyId] as const,
    companyUserDirectory: (companyId: string) => ["access", "company-user-directory", companyId] as const,
    adminUsers: (query: string) => ["access", "admin-users", query] as const,
    userCompanyAccess: (userId: string) => ["access", "user-company-access", userId] as const,
    invite: (token: string) => ["access", "invite", token] as const,
    currentBoardAccess: ["access", "current-board-access"] as const,
  },
  auth: {
    session: ["auth", "session"] as const,
  },
  onboarding: {
    memberSessions: ["onboarding", "member-sessions"] as const,
  },
  sidebarPreferences: {
    companyOrder: (userId: string) => ["sidebar-preferences", "company-order", userId] as const,
    projectOrder: (companyId: string, userId: string) =>
      ["sidebar-preferences", "project-order", companyId, userId] as const,
  },
  instance: {
    generalSettings: ["instance", "general-settings"] as const,
    schedulerHeartbeats: ["instance", "scheduler-heartbeats"] as const,
    experimentalSettings: ["instance", "experimental-settings"] as const,
  },
  health: ["health"] as const,
  otaStatus: ["ota", "status"] as const,
  secrets: {
    list: (companyId: string) => ["secrets", companyId] as const,
    providers: (companyId: string) => ["secret-providers", companyId] as const,
  },
  dashboard: (companyId: string) => ["dashboard", companyId] as const,
  // AgentDash: UX-3 (#784)
  home: {
    waitingOnYou: (companyId: string) => ["home", companyId, "waiting-on-you"] as const,
    workingNow: (companyId: string) => ["home", companyId, "working-now"] as const,
  },
  evaluation: {
    overview: (companyId: string) => ["evaluation", companyId, "overview"] as const,
    latest: (companyId: string, kind: string, id: string, verify: boolean) => ["evaluation", companyId, "latest", kind, id, verify] as const,
    versions: (companyId: string, kind: string, id: string) => ["evaluation", companyId, "versions", kind, id] as const,
    events: (companyId: string, type: string | null, scope: string | null = null) => ["evaluation", companyId, "events", type ?? "all", scope ?? "company"] as const,
    event: (companyId: string, eventId: string) => ["evaluation", companyId, "event", eventId] as const,
    replay: (companyId: string, kind: string, id: string) => ["evaluation", companyId, "replay", kind, id] as const,
  },
  userProfile: (companyId: string, userSlug: string) =>
    ["user-profile", companyId, userSlug] as const,
  sidebarBadges: (companyId: string) => ["sidebar-badges", companyId] as const,
  activity: (companyId: string) => ["activity", companyId] as const,
  costs: (companyId: string, from?: string, to?: string) =>
    ["costs", companyId, from, to] as const,
  agentCostEvents: (companyId: string, agentId: string, monthStart: string) =>
    ["costs", companyId, "agent", agentId, monthStart] as const,
  costsRunActivity: (companyId: string, from?: string, to?: string) =>
    ["costs-run-activity", companyId, from, to] as const,
  usageByProvider: (companyId: string, from?: string, to?: string) =>
    ["usage-by-provider", companyId, from, to] as const,
  usageByBiller: (companyId: string, from?: string, to?: string) =>
    ["usage-by-biller", companyId, from, to] as const,
  financeSummary: (companyId: string, from?: string, to?: string) =>
    ["finance-summary", companyId, from, to] as const,
  financeByBiller: (companyId: string, from?: string, to?: string) =>
    ["finance-by-biller", companyId, from, to] as const,
  financeByKind: (companyId: string, from?: string, to?: string) =>
    ["finance-by-kind", companyId, from, to] as const,
  financeEvents: (companyId: string, from?: string, to?: string, limit: number = 100) =>
    ["finance-events", companyId, from, to, limit] as const,
  usageWindowSpend: (companyId: string) =>
    ["usage-window-spend", companyId] as const,
  usageQuotaWindows: (companyId: string) =>
    ["usage-quota-windows", companyId] as const,
  heartbeats: (companyId: string, agentId?: string) =>
    ["heartbeats", companyId, agentId] as const,
  runDetail: (runId: string) => ["heartbeat-run", runId] as const,
  runWorkspaceOperations: (runId: string) => ["heartbeat-run", runId, "workspace-operations"] as const,
  liveRuns: (companyId: string) => ["live-runs", companyId] as const,
  runIssues: (runId: string) => ["run-issues", runId] as const,
  org: (companyId: string) => ["org", companyId] as const,
  skills: {
    available: ["skills", "available"] as const,
  },
  plugins: {
    all: ["plugins"] as const,
    examples: ["plugins", "examples"] as const,
    detail: (pluginId: string) => ["plugins", pluginId] as const,
    health: (pluginId: string) => ["plugins", pluginId, "health"] as const,
    uiContributions: ["plugins", "ui-contributions"] as const,
    config: (pluginId: string) => ["plugins", pluginId, "config"] as const,
    dashboard: (pluginId: string) => ["plugins", pluginId, "dashboard"] as const,
    logs: (pluginId: string) => ["plugins", pluginId, "logs"] as const,
  },
  adapters: {
    all: ["adapters"] as const,
  },
};
