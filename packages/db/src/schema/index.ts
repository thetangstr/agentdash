export { companies } from "./companies.js";
export { companyLogos } from "./company_logos.js";
export { authUsers, authSessions, authAccounts, authVerifications } from "./auth.js";
export { instanceSettings } from "./instance_settings.js";
// AgentDash (#767): the persisted claim of a hosted box.
export { agentdashBoxClaim } from "./agentdash_box_claim.js";
export { instanceUserRoles } from "./instance_user_roles.js";
export { userSidebarPreferences } from "./user_sidebar_preferences.js";
export { agents } from "./agents.js";
export { agentStewardships } from "./agent_stewardships.js";
export { agentGovernancePolicies } from "./agent_governance_policies.js";
export { agentDirectives } from "./agent_directives.js";
export { agentMemory } from "./agent_memory.js";
export { agentCorrections } from "./agent_corrections.js";
export { humanChannelBindings } from "./human_channel_bindings.js";
export { externalChannelEvents } from "./external_channel_events.js";
export { channelCallbackTokens } from "./channel_callback_tokens.js";
export { channelPairingChallenges } from "./channel_pairing_challenges.js";
export { connectorSendExecutions } from "./connector_send_executions.js";
export { boardApiKeys } from "./board_api_keys.js";
export { bridgeEndpoints } from "./bridge_endpoints.js";
export { bridgeTasks } from "./bridge_tasks.js";
export { cliAuthChallenges } from "./cli_auth_challenges.js";
export { companyMemberships } from "./company_memberships.js";
export { companyUserSidebarPreferences } from "./company_user_sidebar_preferences.js";
export { principalPermissionGrants } from "./principal_permission_grants.js";
export { invites } from "./invites.js";
export { joinRequests } from "./join_requests.js";
export { budgetPolicies } from "./budget_policies.js";
export { mandates } from "./mandates.js";
export { mandateAttestations } from "./mandate_attestations.js";
export { zkPermissionProofs } from "./zk_permission_proofs.js";
export { budgetIncidents } from "./budget_incidents.js";
export { agentConfigRevisions } from "./agent_config_revisions.js";
export { agentApiKeys } from "./agent_api_keys.js";
export { agentConnectCodes } from "./agent_connect_codes.js";
export { agentRuntimeState } from "./agent_runtime_state.js";
export { agentTaskSessions } from "./agent_task_sessions.js";
export { agentWakeupRequests } from "./agent_wakeup_requests.js";
export { projects } from "./projects.js";
export { projectWorkspaces } from "./project_workspaces.js";
// AgentDash (GH #782): GitHub repo connections (credential source per project workspace)
export { githubRepoConnections } from "./github_repo_connections.js";
export { executionWorkspaces } from "./execution_workspaces.js";
export { environments } from "./environments.js";
export { environmentLeases } from "./environment_leases.js";
export { workspaceOperations } from "./workspace_operations.js";
export { workspaceRuntimeServices } from "./workspace_runtime_services.js";
export { projectGoals } from "./project_goals.js";
export { goals } from "./goals.js";
export { issues } from "./issues.js";
export { issueReferenceMentions } from "./issue_reference_mentions.js";
export { issueRelations } from "./issue_relations.js";
export { routines, routineTriggers, routineRuns } from "./routines.js";
export { issueWorkProducts } from "./issue_work_products.js";
export { labels } from "./labels.js";
export { issueLabels } from "./issue_labels.js";
export { issueApprovals } from "./issue_approvals.js";
export { issueComments } from "./issue_comments.js";
export { issueThreadInteractions } from "./issue_thread_interactions.js";
export { issueTreeHolds } from "./issue_tree_holds.js";
export { issueTreeHoldMembers } from "./issue_tree_hold_members.js";
export { issueExecutionDecisions } from "./issue_execution_decisions.js";
export { issueInboxArchives } from "./issue_inbox_archives.js";
export { inboxDismissals } from "./inbox_dismissals.js";
export { feedbackVotes } from "./feedback_votes.js";
export { feedbackExports } from "./feedback_exports.js";
export { issueReadStates } from "./issue_read_states.js";
export { assets } from "./assets.js";
export { issueAttachments } from "./issue_attachments.js";
export { documents } from "./documents.js";
export { documentRevisions } from "./document_revisions.js";
export { issueDocuments } from "./issue_documents.js";
export { heartbeatRuns } from "./heartbeat_runs.js";
export { heartbeatRunEvents } from "./heartbeat_run_events.js";
export { heartbeatRunWatchdogDecisions } from "./heartbeat_run_watchdog_decisions.js";
export { costEvents } from "./cost_events.js";
export { financeEvents } from "./finance_events.js";
export { approvals } from "./approvals.js";
export { approvalComments } from "./approval_comments.js";
export { activityLog } from "./activity_log.js";
export { companySecrets } from "./company_secrets.js";
export { companySecretVersions } from "./company_secret_versions.js";
export { companySkills } from "./company_skills.js";
export { plugins } from "./plugins.js";
export { pluginConfig } from "./plugin_config.js";
export { pluginCompanySettings } from "./plugin_company_settings.js";
export { pluginState } from "./plugin_state.js";
export { pluginEntities } from "./plugin_entities.js";
export { pluginDatabaseNamespaces, pluginMigrations } from "./plugin_database.js";
export { pluginJobs, pluginJobRuns } from "./plugin_jobs.js";
export { pluginWebhookDeliveries } from "./plugin_webhooks.js";
export { pluginLogs } from "./plugin_logs.js";
export * from "./assistant_conversations.js";
export { assistantConversationParticipants } from "./assistant_conversation_participants.js";
export {
  cosOnboardingStates,
  COS_ONBOARDING_PHASES,
  type CosOnboardingPhase,
  type CosOnboardingGoals,
} from "./cos_onboarding_states.js";
export {
  deepInterviewStates,
  DI_SCOPES,
  type DeepInterviewScope,
} from "./deep_interview_states.js";
export { deepInterviewSpecs } from "./deep_interview_specs.js";
export { stripeWebhookEvents } from "./stripe_webhook_events.js";
// AgentDash: Assess / onboarding context tables
export { onboardingSessions } from "./onboarding_sessions.js";
export { onboardingSources } from "./onboarding_sources.js";
export { companyContext } from "./company_context.js";
// AgentDash: goals-eval-hitl
export { verdicts } from "./verdicts.js";
export { cosReviewerAssignments } from "./cos_reviewer_assignments.js";
export { issueReviewQueueState } from "./issue_review_queue_state.js";
export { featureFlags } from "./feature_flags.js";
// AgentDash: agent-run metering (AGE-119)
export { agentRuns } from "./agent_runs.js";
// AgentDash: self-healing run fixer
export { healAttempts, healEvents } from "./heal_attempts.js";
export type { HealAttempt, HealEvent } from "./heal_attempts.js";
// AgentDash: cold-signup re-engagement (#228)
export { reengagementEmails } from "./reengagement-emails.js";
// AgentDash: Connectors (AGE-106)
export { connections, connectorWorkspaceDefaults, agentConnectorOverrides } from "./connections.js";
// AgentDash: Test Drive — no-signup anonymous trial
export { trialSessions } from "./trial_sessions.js";
export { trialArtifacts } from "./trial_artifacts.js";
// AgentDash-MK: measurement — events attach to the pipeline, never to a person.
export { workflowEvents } from "./workflow_events.js";
// AgentDash-MK: the review agent's recommendation half — advisory, evidence-
// bearing, and about a pipeline step rather than anybody in particular.
export { workflowRecommendations } from "./workflow_recommendations.js";
// AgentDash-MK: agent-to-agent fact requests — provenance attaches to the fact.
export { agentFactRequests } from "./agent_fact_requests.js";
// AgentDash-MK: the weekly deliverable pipeline — definition, runs, values,
// corrections, and the acceptance tests the assembler cannot author.
export {
  deliverableChecks,
  deliverableFacts,
  deliverableRuns,
  deliverables,
  factCorrections,
  factValues,
} from "./deliverables.js";
// O1 (2026-08-16): the local error sink — one row per fingerprint, counted.
export { serverErrors } from "./server_errors.js";
// A5 (2026-08-16): access list for restricted projects.
export { projectAccess } from "./project_access.js";
// AgentDash-MK: the durable steward inbox — an ordered, per-steward,
// incrementally-readable log, plus the position each of a person's machines
// has caught up to.
export {
  stewardInboxCursors,
  stewardInboxEvents,
  stewardInboxSequences,
} from "./steward_inbox.js";
// AgentDash-MK: a proposed action read back to a person, waiting on their
// confirmation. Same single-use, endpoint-bound shape as a decision handle.
export { stewardInboxActionHandles } from "./steward_inbox_actions.js";
export { bridgeStagedFiles } from "./bridge_staged_files.js";
export { stewardWebhooks } from "./steward_webhooks.js";
export { stewardEmailNotices } from "./steward_email_notices.js";
export { userNotificationPreferences } from "./user_notification_preferences.js";
// AgentDash (GH #677): OAuth 2.1 authorization-server state for the assistant
// MCP surface — grants, registered clients, pending auth requests, and the
// hashed access/refresh token tables.
export {
  assistantGrants,
  assistantOauthClients,
  assistantAuthRequests,
  assistantAccessTokens,
  assistantRefreshTokens,
} from "./assistant_grants.js";
// AgentDash (GH #679): a gated assistant action, read back to the person and
// waiting on confirm_action — single-use, grant-bound, 15-minute handle.
export { assistantActionHandles } from "./assistant_action_handles.js";
// AgentDash: Company Evaluator (Stage 1 shadow) — append-only ledger, stored projections, ingest cursors
export { evaluationEvents } from "./evaluation_events.js";
export { evaluationScorecards } from "./evaluation_scorecards.js";
export { evaluationIngestState } from "./evaluation_ingest_state.js";
// AgentDash: Agent Performance Management gate 2 — operating profiles (revisions,
// application receipts) and the responsibility-mapping history.
export { agentProfiles, agentProfileRevisions, agentProfileApplications } from "./agent_profiles.js";
export { issueResponsibilities } from "./issue_responsibilities.js";
// AgentDash: Agent Performance Management gate 3 — the scheduled occurrence each routine run was dispatched for.
export { routineRunOccurrences } from "./routine_run_occurrences.js";
export { workforceEnrollments } from './workforce_enrollments.js';
export { humanActionHandles } from './human_action_handles.js';
// AgentDash admin powers, part 2: the one batch engine — a batch and its records.
export { batchOperations, batchOperationItems } from "./batch_operations.js";
// AgentDash admin powers: named owner ceilings (apply to many agents; the company default for new agents).
export { agentCeilingTemplates } from "./agent_ceiling_templates.js";
export { fredRegistrations } from './fred_registrations.js';
export { assistantReviewerDelegations } from './assistant_reviewer_delegations.js';
