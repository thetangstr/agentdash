import type { Agent } from "@paperclipai/shared";
import { FEATURE_FLAG_KEYS, HIDDEN_FEED_ACTIVITY_ACTIONS, IMPORTANT_SYSTEM_ACTIVITY_ACTIONS } from "@paperclipai/shared";
import type { CompanyUserProfile } from "./company-members";
import { issueStatusLabel } from "./issue-status-label";

type ActivityDetails = Record<string, unknown> | null | undefined;

type ActivityParticipant = {
  type: "agent" | "user";
  agentId?: string | null;
  userId?: string | null;
};

type ActivityIssueReference = {
  id?: string | null;
  identifier?: string | null;
  title?: string | null;
};

interface ActivityFormatOptions {
  agentMap?: Map<string, Agent>;
  userProfileMap?: Map<string, CompanyUserProfile>;
  currentUserId?: string | null;
  /**
   * The row's actor is the agent the row is about (`isAgentRowAboutItself`):
   * the verb then says "its" and stands alone, and the row adds no name.
   */
  aboutItself?: boolean;
}

/** Refusal rows whose actor and subject can be one agent: its own access rules refused it. */
const SELF_REFUSAL_ACTIONS = new Set(["authz.refused", "access.would_refuse"]);

/**
 * An agent's refusal row about itself: the actor is the agent the row names.
 * "Builder was refused a project by the access rules of Builder" said the
 * name twice; the row reads "Builder was refused a project by its access
 * rules" instead. A refusal another party caused (contact refused by an
 * agent's inbound rules) keeps naming the agent whose rules refused it.
 */
export function isAgentRowAboutItself(event: {
  action: string;
  actorType: string;
  actorId: string;
  entityType: string;
  entityId: string;
}): boolean {
  return (
    SELF_REFUSAL_ACTIONS.has(event.action) &&
    event.actorType === "agent" &&
    event.entityType === "agent" &&
    event.actorId === event.entityId
  );
}

/**
 * AgentDash (Scan 3, lane J): machinery events a non-technical owner should
 * not have to read. "environment lease acquired" and "agent harness preflight
 * passed" filled the feed, attributed to whichever agent or person triggered
 * them (the preflight one read as the CEO's own action). They are hidden from
 * the default feeds and, when shown, are relabelled and attributed to System.
 * The list lives in packages/shared so this and the server feed stay in step.
 */
const SYSTEM_PLUMBING_ACTIONS = new Set<string>(HIDDEN_FEED_ACTIVITY_ACTIONS);

export function isSystemPlumbingActivity(action: string): boolean {
  return SYSTEM_PLUMBING_ACTIONS.has(action);
}

export { IMPORTANT_SYSTEM_ACTIVITY_ACTIONS };

/**
 * AgentDash (c4 trust): every action the server writes must land here — a
 * dotted name rendered raw ("agent.stewardship_assigned") reads as a system
 * glitch to a non-technical owner. `activity-format.test.ts` keeps a catalogue
 * of every server-written action and asserts none reach the `.replace`
 * fallback at the bottom of `formatActivityVerb`.
 */
const ACTIVITY_ROW_VERBS: Record<string, string> = {
  // AgentDash admin powers (part 2): the batch engine's own rows. An applied
  // record's row is the route's own (for example "updated"), carrying details.batch.
  "batch.completed": "finished a batch change",
  "batch.interrupted": "recorded an interrupted batch change",
  "batch.item_refused": "was refused a batch change to",
  "batch.item_failed": "could not apply a batch change to",
  "batch.item_unknown": "has an unconfirmed batch change on",
  "batch.item_applied_differently": "had a batch change land differently than previewed on",
  "batch.item_reconciled": "recorded what happened to a batch change on",
  // AgentDash admin powers (part 5): the code itself is never in the row.
  "batch.confirm_code_shown": "showed the confirm code for a batch change prepared by their assistant",
  // AgentDash admin powers (part 4): the admin audit and the two switched reads.
  "audit.exported": "exported the audit log of",
  "agent.directives_read_by_admin": "read, as an admin, the directives of",
  "run.content_read_by_admin": "read, as an admin, the transcript of a run on",
  // AgentDash admin powers (part 3b): the new single-record routes.
  "label.updated": "updated a label",
  "routine.deleted": "deleted a routine",
  "ceiling_template.created": "created a ceiling template",
  "ceiling_template.updated": "updated a ceiling template",
  "ceiling_template.deleted": "deleted a ceiling template",
  // Agent lifecycle and configuration
  // AgentDash: Agent Performance Management gate 2 — V2 access (shadow logs, outside-profile changes)
  "access.policy_changed": "changed the access rules of",
  "access.would_refuse": "would have been denied access under rules not yet enforced",
  "agent.accountability_changed": "changed accountability for",
  "agent.approved": "approved",
  "agent.budget_updated": "updated budget for",
  "agent.config_rolled_back": "rolled back the configuration of",
  "agent.connect_code_created": "created a connect code for",
  "agent.connect_code_redeemed": "redeemed a connect code for",
  "agent.created": "created",
  "agent.deleted": "deleted",
  "agent.directives_pushed": "pushed operating directives to",
  "agent.governance_ceiling_updated": "updated the governance ceiling on",
  "agent.governance_change_rejected": "rejected a governance change on",
  "agent.governance_configuration_clamped": "narrowed the governance settings of",
  "agent.governance_request_updated": "updated a governance request on",
  "agent.governance_harness_request_clamped": "narrowed a harness request on",
  "agent.harness_preflight_failed": "found a setup problem on",
  "agent.harness_preflight_passed": "confirmed this agent can run:",
  "agent.hire_created": "created a hire for",
  "agent.hired": "hired",
  "agent.instructions_bundle_updated": "updated the instruction files of",
  "agent.instructions_file_deleted": "deleted an instruction file on",
  "agent.instructions_file_updated": "updated an instruction file on",
  "agent.instructions_path_updated": "changed where instructions live for",
  "agent.key_created": "created API key for",
  "agent.key_revoked": "revoked an API key for",
  "agent.memory_written": "saved a memory for",
  "agent.paused": "paused",
  "agent.permissions_updated": "updated permissions for",
  "agent.resumed": "resumed",
  "agent.runtime_session_reset": "reset session for",
  "agent.secret_activity": "worked with a secret on",
  "agent.skills_synced": "synced skills for",
  "agent.ssh_environment_pinned": "put on an SSH environment:",
  "agent.ssh_run_launched": "started a run over SSH for",
  "agent.ssh_run_refused": "refused a run over SSH for",
  "agent.terminated": "terminated",
  "agent.token_ceiling_paused": "paused after hitting the token ceiling on",
  "agent.token_ceiling_updated": "updated the token ceiling for",
  "agent.updated": "updated",
  "agent.updated_from_join_replay": "replayed a setup change on",
  "agent.visible_activity": "recorded activity on",
  "agent_api_key.claimed": "claimed an API key",
  "agent_fact.answer_discarded": "discarded an answer to a question",
  "agent_fact.answer_held": "held an answer to a question",
  "agent_fact.answer_released": "released an answer to a question",
  "agent_fact.answered": "answered a question",
  "agent_fact.asked": "asked a question",
  "agent_fact.declined": "declined a question",
  "agent_fact.escalated": "escalated a question to a person",
  // AgentDash: Agent Performance Management gate 2 — operating profiles
  "agent_profile.applied": "applied a profile change to",
  "agent_profile.application_failed": "could not finish applying a profile change to",
  "agent_profile.application_refused_stale": "stopped an out-of-date profile change for",
  "agent_profile.application_started": "started applying a profile change to",
  "agent_profile.application_step": "applied part of a profile change to",
  "agent_profile.draft_saved": "saved a profile draft for",
  "agent_profile.proposed": "asked for approval of a profile change for",
  "agent_profile.withdrawn": "withdrew a profile change for",
  // AgentDash: Agent Performance Management gate 5 — briefs and hires with a profile
  "agent_profile.bound": "bound a draft profile to",
  "agent_brief.created": "started a brief",
  "agent_brief.submitted": "sent a brief to the performance manager",
  "approval.comment_added": "commented on an approval request",
  "approval.redacted": "redacted an approval request",
  "approval.requester_wakeup_failed": "could not notify the requester of",
  "approval.requester_wakeup_queued": "queued a notification for the requester of",
  "asset.created": "added an asset",
  "assistant.gated_action": "performed a gated action with an assistant grant",
  "authz.refused": "was denied access",
  "board_api_key.created": "created a board API key",
  "board_api_key.revoked": "revoked a board API key",
  "bridge.endpoint_capability_added": "gave a local machine new access",
  "bridge.endpoint_enrolled": "connected a local machine",
  "bridge.endpoint_revoked": "disconnected a local machine",
  "bridge.task_completed": "finished a local task",
  "bridge.task_created": "created a local task",
  "bridge.task_declined": "declined a local task",
  "bridge.work_file_downloaded": "downloaded a file through a local machine from",
  "bridge.work_file_text_read": "read a file's text through a local machine from",
  "bridge.work_request_accepted": "accepted the result of",
  "bridge.work_requested": "requested through a local machine",
  "budget.hard_threshold_crossed": "hit the hard budget limit",
  "budget.incident_resolved": "resolved a budget incident",
  "budget.policy_upserted": "updated the budget policy",
  "budget.soft_threshold_crossed": "crossed the soft budget limit",
  "company.agent_access_enforcement_changed": "changed how agent access rules are checked",
  "company.archived": "archived",
  "company.branding_updated": "updated the company branding",
  "company.budget_updated": "updated budget for",
  "company.created": "created company",
  "company.feedback_data_sharing_updated": "changed the feedback data-sharing setting on",
  "company.imported": "imported",
  // AgentDash: Agent Performance Management gate 4 — the performance manager
  "company.performance_manager_changed": "changed the performance manager",
  "company.skill_created": "created a company skill",
  "company.skill_deleted": "deleted a company skill",
  "company.skill_file_updated": "updated a company skill file",
  "company.skill_update_installed": "installed a skill update",
  "company.skills_imported": "imported company skills",
  "company.skills_scanned": "scanned for available skills",
  "company_member.access_updated": "updated a member's access",
  "company_member.archived": "archived a member",
  "company_member.permissions_updated": "updated a member's permissions",
  "company_member.updated": "updated a member",
  "connection.created": "connected an integration",
  "connection.hubspot_connected": "connected HubSpot",
  "connection.hubspot_rotated": "rotated the HubSpot credential",
  "connection.hubspot_write_requested": "asked to write to HubSpot",
  "connection.revoked": "disconnected an integration",
  "connection.sharepoint_connected": "connected SharePoint",
  "connector_send.failed": "could not deliver a connector send",
  "connector_send.outcome_unknown": "cannot confirm a connector send was delivered",
  "connector_send.reconciled": "reconciled a connector send",
  "connector_send.refused": "refused a connector send",
  "connector_send.succeeded": "delivered a connector send",
  "connector_send.undelivered_reported": "reported a connector send undelivered",
  "cost.recorded": "recorded cost for",
  "cost.reported": "reported cost for",
  "deliverable.corrected": "corrected a deliverable",
  "deliverable.defined": "defined a deliverable",
  "deliverable.presented": "presented a deliverable",
  "deliverable.sent_back": "sent a deliverable back for changes",
  "deliverable.shipped": "shipped a deliverable",
  "environment.created": "created an environment",
  "environment.deleted": "deleted an environment",
  "environment.lease_acquired": "prepared a workspace for a run",
  "environment.lease_released": "cleaned up a run's workspace",
  "environment.probed": "checked a run environment",
  "environment.probed_unsaved": "checked a run environment",
  "environment.updated": "updated an environment",
  "evaluation.contract_declared": "declared an evaluation contract",
  "evaluation.correction_filed": "filed an evaluation correction",
  "evaluation.correction_noted": "noted an evaluation correction",
  "evaluation.agent_card_snapshot": "stored a performance card for",
  "evaluation.agent_recommendation_created": "recommended a change for",
  "evaluation.agent_recommendation_decided": "recorded a decision on a recommendation for",
  "evaluation.disposition_recorded": "recorded an evaluation disposition",
  "evaluation.finding_noted": "noted an evaluation finding",
  "evaluation.ingest_run": "ingested an evaluation run",
  "evaluation.principal_provisioned": "provisioned an evaluation principal",
  "evaluation.review_items_synced": "synced evaluation review items",
  "evaluation.scorecard_snapshot": "took a scorecard snapshot",
  "execution_workspace.runtime_restart": "restarted a workspace command on",
  "execution_workspace.runtime_run": "ran a workspace command on",
  "execution_workspace.runtime_start": "started a workspace command on",
  "execution_workspace.runtime_stop": "stopped a workspace command on",
  "execution_workspace.updated": "updated a workspace",
  "feature_flag.updated": "changed a feature flag",
  "finance_event.reported": "recorded a charge",
  "github_connection.connected": "connected GitHub",
  "github_connection.credential_issued": "issued a GitHub credential",
  "github_connection.disconnected": "disconnected GitHub",
  "github_connection.rotated": "rotated the GitHub credential",
  "gmail.draft": "drafted an email",
  "gmail.list": "listed emails",
  "gmail.read_thread": "read an email thread",
  "gmail.search": "searched email",
  "gmail.send": "sent an email",
  "goal.created": "created",
  "goal.deleted": "deleted",
  "goal.updated": "updated",
  "goal_created_from_onboarding": "created a goal during onboarding",
  "heartbeat.cancel_failed": "could not stop a run",
  "heartbeat.cancelled": "cancelled heartbeat for",
  "heartbeat.completed": "finished a run",
  "heartbeat.invoked": "started a run for",
  "heartbeat.output_stale_detected": "detected a stalled run",
  "heartbeat.output_stale_escalated": "escalated a stalled run",
  "heartbeat.watchdog_decision_recorded": "recorded a decision on a stalled run",
  "heartbeat.watchdog_snoozed": "snoozed run monitoring",
  "hermes_provider.configured": "configured the local model provider",
  "hire_hook.error": "a hire hook hit an error",
  "hire_hook.failed": "a hire hook failed",
  "hire_hook.succeeded": "a hire hook ran",
  "human_channel.binding_revoked": "revoked a messaging-channel pairing",
  "human_channel.binding_verified": "verified a messaging-channel pairing",
  "human_channel.message_received": "received a message on a channel",
  "inbox.cadence_changed": "changed the inbox cadence",
  "inbox.dismissed": "dismissed an inbox item",
  "inbox.work_assigned": "assigned work from the inbox",
  "instance.admin_self_serve_bootstrap": "claimed the instance admin role",
  "instance.mcp_signup": "signed up through MCP onboarding",
  "instance.settings.experimental_updated": "updated experimental settings",
  "instance.settings.general_updated": "updated instance settings",
  "instance.settings.issue_graph_liveness_auto_recovery_run": "ran issue-graph auto-recovery",
  "instructions_backfilled": "backfilled instruction files for",
  "instructions_refreshed": "refreshed instruction files for",
  "invite.openclaw_prompt_created": "created an agent invite prompt",
  "invite.revoked": "revoked an invite",
  "issue.admin_force_release": "force-released the checkout lock on",
  "issue.agent_handoff": "handed to another agent",
  "issue.agent_handoff_refused": "was stopped at the hand-off limit on",
  "issue.agent_handoff_returned": "sent back",
  "issue.agent_request_roots": "noted which requests this belongs to on",
  "issue.requester_changes_requested": "asked for changes on",
  "issue.approval_linked": "linked an approval to",
  "issue.approval_unlinked": "unlinked an approval from",
  "issue.approvers_updated": "updated approvers on",
  "issue.assistant_reviewed": "recorded a delegated assistant review on",
  "issue.assignment_wakeup_requested": "requested a wake-up for the assignee of",
  "issue.attachment_added": "attached file to",
  "issue.attachment_removed": "removed attachment from",
  "issue.blockers.updated": "updated blockers on",
  "issue.blockers_updated": "updated blockers on",
  // AgentDash (co-worker send-back): the person's reply from their own session.
  "issue.bridge_reply_sent": "sent a reply from their own session on",
  "issue.checked_out": "checked out",
  "issue.checkout_lock_adopted": "adopted the checkout lock on",
  "issue.child_created": "created a sub-issue of",
  "issue.comment.created": "commented on",
  "issue.comment_added": "commented on",
  "issue.comment_cancelled": "cancelled a queued comment on",
  "issue.commented": "commented on",
  "issue.created": "created",
  "issue.deleted": "deleted",
  "issue.document_created": "created document for",
  "issue.document_deleted": "deleted document from",
  "issue.document_restored": "restored a document on",
  "issue.document_updated": "updated document on",
  "issue.document_upserted": "updated a document on",
  "issue.feedback_vote_saved": "saved feedback on an AI output on",
  "issue.harness_liveness_escalation_created": "escalated a stalled run on",
  "issue.inbox_archived": "archived",
  "issue.inbox_unarchived": "unarchived",
  "issue.productivity_review_continuation_held": "held a productivity review on",
  "issue.productivity_review_created": "opened a productivity review on",
  "issue.productivity_review_updated": "updated a productivity review on",
  "issue.read_marked": "marked as read",
  "issue.read_unmarked": "marked as unread",
  "issue.recovery_budget_cleared": "reset recovery attempts on",
  "issue.recovery_budget_exhausted": "ran out of recovery attempts on",
  "issue.relations.updated": "updated references on",
  "issue.released": "released",
  "issue.responsibility_mapped": "linked a responsibility to",
  "issue.review_picked_up": "picked up a delegated review of",
  "issue.reviewer_delegated": "delegated the review of",
  "issue.reviewer_delegation_revoked": "revoked an assistant review delegation for",
  "issue.reviewers_updated": "updated reviewers on",
  "issue.task_recovery_authorized": "authorized a recovery attempt on",
  "issue.task_recovery_permit_consumed": "used a recovery attempt on",
  "issue.task_recovery_permit_denied": "was denied a recovery attempt on",
  "issue.task_recovery_permit_superseded": "replaced a recovery attempt on",
  "issue.thread_interaction_accepted": "accepted a suggestion on",
  "issue.thread_interaction_answered": "answered a question on",
  "issue.thread_interaction_cancelled": "withdrew a request on",
  "issue.thread_interaction_created": "asked for input on",
  "issue.thread_interaction_expired": "a request expired on",
  "issue.thread_interaction_rejected": "declined a suggestion on",
  "issue.touched": "touched",
  "issue.tree_hold_effect_unresolved": "could not resolve a held action on",
  "issue.tree_hold_run_interrupted": "interrupted a run held by",
  "issue.tree_hold_wakeup_deferred": "deferred a wake-up for",
  "issue.tree_restore_wakeup_requested": "requested a wake-up to restore",
  "issue.updated": "updated",
  "issue.work_product_created": "added a deliverable to",
  "issue.work_product_deleted": "removed a deliverable from",
  "issue.work_product_updated": "updated a deliverable on",
  "join.request_replayed": "requested to join again",
  "join.requested": "requested to join",
  "label.created": "created a label",
  "label.deleted": "deleted a label",
  "model_key.requested": "requested a model key",
  "onboarding.member_advanced": "moved onboarding forward",
  "onboarding.member_completed": "finished onboarding",
  // AgentDash: preparation and request receipts never claim work completed.
  "fred.registered": "registered the built-in guide",
  "fred.setup_completed": "prepared the setup for",
  "fred.brief_saved": "saved the adoption brief on",
  "fred.discovery_requested": "requested discovery work on",
  "plugin.config.updated": "updated a plugin's settings",
  "plugin.disabled": "disabled a plugin",
  "plugin.enabled": "enabled a plugin",
  "plugin.installed": "installed a plugin",
  "plugin.uninstalled": "uninstalled a plugin",
  "plugin.upgraded": "upgraded a plugin",
  "profile.block_drift": "found its operating-profile instructions out of date on",
  "project.access_replaced": "updated access to",
  "project.created": "created",
  "project.deleted": "deleted",
  "project.updated": "updated",
  "project.workspace_created": "added a workspace to",
  "project.workspace_deleted": "removed a workspace from",
  "project.workspace_runtime_restart": "restarted a workspace command on",
  "project.workspace_runtime_run": "ran a workspace command on",
  "project.workspace_runtime_start": "started a workspace command on",
  "project.workspace_runtime_stop": "stopped a workspace command on",
  "project.workspace_updated": "updated a workspace on",
  "queue_state_changed": "updated the review queue on",
  "routine.created": "created a routine",
  "routine.run_triggered": "triggered a routine run",
  "routine.trigger_created": "created a routine trigger",
  "routine.trigger_deleted": "deleted a routine trigger",
  "routine.trigger_secret_rotated": "rotated a routine trigger secret",
  "routine.trigger_updated": "updated a routine trigger",
  "routine.updated": "updated a routine",
  "secret.created": "created a secret",
  "secret.deleted": "deleted a secret",
  "secret.rotated": "rotated a secret",
  "secret.updated": "updated a secret",
  "sidebar_preferences.project_order_updated": "reordered projects",
  "steward_webhook.registered": "registered a webhook",
  "steward_webhook.revoked": "revoked a webhook",
  "verdict_escalated": "escalated a verdict to a person on",
  "verdict_escalation_payload_invalid": "ignored an invalid verdict escalation",
  "verdict_recorded": "recorded a review verdict on",
  "workspace.persistence_recovery_cleared": "cleared a workspace recovery",
  "workflow_recommendation.accepted": "accepted a workflow suggestion",
  "workflow_recommendation.declined": "declined a workflow suggestion",
  "workflow_recommendation.raised": "raised a workflow suggestion",
  // Verdict service rows (underscore actions predate the dotted convention)
  "dod_set": "set the definition of done on",
  "escalated_to_human": "asked a person to review",
  "human_decision_recorded": "recorded a person's decision",
  "metric_updated": "updated a metric",
  "reviewer_assignment_retired": "retired a reviewer assignment",
  "reviewer_hire_provision_failed": "could not provision a reviewer hire",
  "reviewer_hire_requested": "requested a reviewer hire",
  "reviewer_hire_throttled": "delayed a reviewer hire",
};

const ISSUE_ACTIVITY_LABELS: Record<string, string> = {
  "issue.assistant_reviewed": "recorded a delegated assistant review",
  "issue.review_picked_up": "picked up this delegated review",
  "issue.reviewer_delegated": "delegated this review to an assistant",
  "issue.reviewer_delegation_revoked": "revoked the assistant review delegation",
  "issue.created": "created the issue",
  "issue.updated": "updated the issue",
  "issue.checked_out": "checked out the issue",
  "issue.released": "released the issue",
  "issue.comment_added": "added a comment",
  "issue.comment_cancelled": "cancelled a queued comment",
  "issue.feedback_vote_saved": "saved feedback on an AI output",
  "issue.attachment_added": "added an attachment",
  "issue.attachment_removed": "removed an attachment",
  "issue.bridge_reply_sent": "sent a reply from their own session",
  "issue.agent_handoff": "handed this to another agent",
  "issue.agent_handoff_returned": "sent this back to the agent that handed it over",
  "issue.agent_handoff_refused": "was stopped from handing this to another agent: the request reached its hand-off limit",
  "issue.agent_request_roots": "noted which requests this belongs to",
  "issue.requester_changes_requested": "asked for changes on the delivered result",
  "bridge.work_requested": "asked for this work from their own session",
  "bridge.work_request_accepted": "accepted the result",
  "issue.document_created": "created a document",
  "issue.document_updated": "updated a document",
  "issue.document_deleted": "deleted a document",
  "issue.read_marked": "marked the issue as read",
  "issue.read_unmarked": "marked the issue as unread",
  "issue.inbox_archived": "archived the issue",
  "issue.inbox_unarchived": "unarchived the issue",
  "queue_state_changed": "updated the review queue",
  "issue.work_product_created": "added a deliverable",
  "issue.work_product_updated": "updated a deliverable",
  "issue.work_product_deleted": "removed a deliverable",
  "issue.deleted": "deleted the issue",
  "agent.created": "created an agent",
  "agent.updated": "updated the agent",
  "agent.paused": "paused the agent",
  "agent.resumed": "resumed the agent",
  "agent.terminated": "terminated the agent",
  "heartbeat.invoked": "invoked a heartbeat",
  "heartbeat.cancelled": "cancelled a heartbeat",
  "approval.created": "requested approval",
  "approval.approved": "approved",
  "approval.rejected": "rejected",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** "in_progress" -> "In progress": the board's own status words, not the stored value. */
function statusWords(value: unknown): string {
  return typeof value === "string" ? issueStatusLabel(value) : humanizeValue(value);
}

function humanizeValue(value: unknown): string {
  if (typeof value !== "string") return String(value ?? "none");
  return value.replace(/_/g, " ");
}

function isActivityParticipant(value: unknown): value is ActivityParticipant {
  const record = asRecord(value);
  if (!record) return false;
  return record.type === "agent" || record.type === "user";
}

function isActivityIssueReference(value: unknown): value is ActivityIssueReference {
  return asRecord(value) !== null;
}

function readParticipants(details: ActivityDetails, key: string): ActivityParticipant[] {
  const value = details?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter(isActivityParticipant);
}

function readIssueReferences(details: ActivityDetails, key: string): ActivityIssueReference[] {
  const value = details?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter(isActivityIssueReference);
}

function formatUserLabel(userId: string | null | undefined, options: ActivityFormatOptions = {}): string {
  if (!userId || userId === "local-board") return "Board";
  if (options.currentUserId && userId === options.currentUserId) return "You";
  const profile = options.userProfileMap?.get(userId);
  if (profile) return profile.label;
  return `user ${userId.slice(0, 5)}`;
}

function formatParticipantLabel(participant: ActivityParticipant, options: ActivityFormatOptions): string {
  if (participant.type === "agent") {
    const agentId = participant.agentId ?? "";
    return options.agentMap?.get(agentId)?.name ?? "agent";
  }
  return formatUserLabel(participant.userId, options);
}

function formatIssueReferenceLabel(reference: ActivityIssueReference): string {
  if (reference.identifier) return reference.identifier;
  if (reference.title) return reference.title;
  if (reference.id) return reference.id.slice(0, 8);
  return "issue";
}

function formatChangedEntityLabel(
  singular: string,
  plural: string,
  labels: string[],
): string {
  if (labels.length <= 0) return plural;
  if (labels.length === 1) return `${singular} ${labels[0]}`;
  return `${labels.length} ${plural}`;
}

function formatIssueUpdatedVerb(details: ActivityDetails): string | null {
  if (!details) return null;
  const previous = asRecord(details._previous) ?? {};
  // AgentDash (c4 trust): a comment that reopens a closed issue and the
  // request-changes route both write `issue.updated`; the plain "updated" verb
  // hid what actually happened. The entity name follows the verb, so these
  // read "… reopened ACM-4" / "… requested changes on ACM-6".
  if (details.reopened === true) return "reopened";
  if (details.requestedChanges === true) return "requested changes on";
  if (details.status !== undefined) {
    const from = previous.status;
    return from
      ? `changed status from ${statusWords(from)} to ${statusWords(details.status)} on`
      : `changed status to ${statusWords(details.status)} on`;
  }
  if (details.priority !== undefined) {
    const from = previous.priority;
    return from
      ? `changed priority from ${humanizeValue(from)} to ${humanizeValue(details.priority)} on`
      : `changed priority to ${humanizeValue(details.priority)} on`;
  }
  // AgentDash (c4 trust): reference-only edits rendered as bare "updated"
  // while the added/removed chips appeared unexplained underneath — a stray
  // "Removed references ACM-2 ACM-5" line in the hosted feed.
  if (
    readIssueReferences(details, "addedReferencedIssues").length > 0 ||
    readIssueReferences(details, "removedReferencedIssues").length > 0
  ) {
    return "updated references on";
  }
  return null;
}

function formatAssigneeName(details: ActivityDetails, options: ActivityFormatOptions): string | null {
  if (!details) return null;
  const agentId = details.assigneeAgentId;
  const userId = details.assigneeUserId;
  if (typeof agentId === "string" && agentId) {
    return options.agentMap?.get(agentId)?.name ?? "agent";
  }
  if (typeof userId === "string" && userId) {
    return formatUserLabel(userId, options);
  }
  return null;
}

function formatIssueUpdatedAction(details: ActivityDetails, options: ActivityFormatOptions = {}): string | null {
  if (!details) return null;
  const previous = asRecord(details._previous) ?? {};
  const parts: string[] = [];

  // AgentDash (c4 trust): same special cases as formatIssueUpdatedVerb.
  if (details.reopened === true) parts.push("reopened the issue");
  if (details.requestedChanges === true) parts.push("requested changes");

  if (details.status !== undefined) {
    const from = previous.status;
    parts.push(
      from
        ? `changed the status from ${statusWords(from)} to ${statusWords(details.status)}`
        : `changed the status to ${statusWords(details.status)}`,
    );
  }
  if (details.priority !== undefined) {
    const from = previous.priority;
    parts.push(
      from
        ? `changed the priority from ${humanizeValue(from)} to ${humanizeValue(details.priority)}`
        : `changed the priority to ${humanizeValue(details.priority)}`,
    );
  }
  if (details.assigneeAgentId !== undefined || details.assigneeUserId !== undefined) {
    const assigneeName = formatAssigneeName(details, options);
    parts.push(assigneeName ? `assigned the issue to ${assigneeName}` : "unassigned the issue");
  }
  if (details.title !== undefined) parts.push("updated the title");
  if (details.description !== undefined) parts.push("updated the description");
  if (
    readIssueReferences(details, "addedReferencedIssues").length > 0 ||
    readIssueReferences(details, "removedReferencedIssues").length > 0
  ) {
    parts.push("updated the references");
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * AgentDash (c3 copy): a run stops for a reason the person should read —
 * "cancelled heartbeat" attributed it like a manual kill. The actor is who
 * stopped it; the reason is why ("the issue was marked done"), so a stop that
 * happened as a side effect no longer reads as the person ending the run.
 */
const HEARTBEAT_CANCEL_REASONS: Record<string, (issue: string) => string> = {
  issue_status_done: (issue) => `${issue} was marked done`,
  issue_status_cancelled: (issue) => `${issue} was cancelled`,
  issue_comment_interrupt: () => "a new comment interrupted it",
};

function formatHeartbeatCancelledPhrase(details: ActivityDetails, options: ActivityFormatOptions): string {
  const agentId = typeof details?.agentId === "string" ? details.agentId : null;
  const agentName = (agentId ? options.agentMap?.get(agentId)?.name : null) ?? "the agent";
  const source = typeof details?.source === "string" ? details.source : null;
  // AgentDash (review-1015): name the issue when the audit carries its
  // identifier — "ACM-3 was marked done" beats "the issue was marked done".
  const issue = typeof details?.identifier === "string" && details.identifier ? details.identifier : "the issue";
  const reason = source ? (HEARTBEAT_CANCEL_REASONS[source]?.(issue) ?? humanizeValue(source)) : null;
  return `stopped ${agentName === "the agent" ? "the agent's" : `${agentName}'s`} run${reason ? ` — ${reason}` : ""}`;
}

/** "product-description" -> "product description": document keys are slugs, not words. */
function humanizeDocumentKey(key: string): string {
  return key.replace(/[-_]+/g, " ");
}

/**
 * AgentDash (c3 copy): every deliverable transition the server logs as a
 * work_product_updated reason reads as what happened — "updated a
 * deliverable" hid accepts, change requests, resubmissions, and reopens.
 * The humanised document key names the deliverable when it is not the
 * generic one.
 */
const WORK_PRODUCT_UPDATE_PHRASES: Record<string, (target: string) => string> = {
  issue_accepted: (target) => `accepted ${target}`,
  changes_requested: (target) => `requested changes to ${target}`,
  resubmitted_for_review: (target) => `resubmitted ${target} for review`,
  issue_reopened: (target) => `reopened ${target}`,
};

function formatWorkProductUpdatePhrase(details: ActivityDetails): string | null {
  const reason = typeof details?.reason === "string" ? details.reason : null;
  const phrase = reason ? WORK_PRODUCT_UPDATE_PHRASES[reason] : undefined;
  if (!phrase) return null;
  const key = typeof details?.documentKey === "string" && details.documentKey && details.documentKey !== "deliverable"
    ? details.documentKey
    : null;
  return phrase(key ? `the ${humanizeDocumentKey(key)}` : "the deliverable");
}

function formatAssistantReviewPhrase(details: ActivityDetails): string | null {
  const review = details?.review;
  if (!review || typeof review !== "object" || Array.isArray(review)) return null;
  switch ((review as Record<string, unknown>).outcome) {
    case "accept": return "accepted the result through a delegated assistant";
    case "return": return "requested changes through a delegated assistant";
    case "await_evidence": return "requested more evidence through a delegated assistant";
    default: return null;
  }
}

/**
 * AgentDash (c4 trust): approval rows carried "requested approval" /
 * "rejected" with no object — "Person A rejected" told the owner nothing. The
 * approval's `type` names what was decided.
 */
const APPROVAL_TYPE_OBJECTS: Record<string, string> = {
  hire_agent: "an agent hire",
  approve_ceo_strategy: "a strategy proposal",
  budget_override_required: "a budget override",
  request_board_approval: "a request",
  mandate_violation: "a flagged mandate violation",
  connector_send: "a send request",
  inbound_content_review: "held inbound content",
  deliverable_review: "a deliverable review",
  workflow_recommendation: "a workflow suggestion",
  agent_profile_change: "a profile change",
  verdict_escalation: "a verdict escalation",
  governance_push: "a governance change",
};

function approvalObject(details: ActivityDetails): string {
  const type = typeof details?.type === "string" ? details.type : null;
  return (type && APPROVAL_TYPE_OBJECTS[type]) ?? (type ? `a ${humanizeValue(type)} request` : "an approval request");
}

const APPROVAL_ACTION_VERBS: Record<string, (object: string) => string> = {
  "approval.created": (object) => `requested approval for ${object}`,
  "approval.approved": (object) => `approved ${object}`,
  "approval.rejected": (object) => `rejected ${object}`,
  "approval.revision_requested": (object) => `asked for changes on ${object}`,
  "approval.resubmitted": (object) => `resubmitted ${object} for approval`,
  "approval.emergency_override": (object) => `used an emergency override on ${object}`,
};

/**
 * AgentDash (c4 trust): "updated company" said nothing; the update body is in
 * the row's details, so name what actually changed.
 */
const COMPANY_UPDATE_FIELD_LABELS: Record<string, string> = {
  name: "renamed the company",
  description: "updated the company description",
  status: "changed the company status",
  brandColor: "changed the brand color",
  logoAssetId: "changed the company logo",
  requireBoardApprovalForNewAgents: "changed the hire-approval rule",
  newIssuesStartAsTodo: "changed the default status for new issues",
  agentVisibilityDefault: "changed the default agent visibility",
  adminDirectiveReadEnabled: "changed whether admins can read agent directives",
  adminTranscriptReadEnabled: "changed whether admins can read run transcripts",
  assistantAdminBatchesEnabled: "changed whether admins' own Claude can prepare batch changes",
  assistantBatchMaxRecords: "changed the most records in a batch from Claude",
  feedbackDataSharingEnabled: "changed the feedback data-sharing setting",
  attachmentMaxBytes: "changed the attachment size limit",
  budgetMonthlyCents: "updated the company budget",
  spentMonthlyCents: "updated the company's recorded spend",
};

function formatCompanyUpdatedVerb(details: ActivityDetails): string {
  if (!details) return "updated company settings";
  // Consent bookkeeping fields ride along on the setting change; skip them
  // when naming what the owner did.
  const skip = new Set(["feedbackDataSharingConsentAt", "feedbackDataSharingConsentByUserId", "feedbackDataSharingTermsVersion"]);
  const labels = Object.keys(details)
    .filter((key) => !skip.has(key) && details[key] !== undefined)
    .map((key) => COMPANY_UPDATE_FIELD_LABELS[key])
    .filter((label): label is string => Boolean(label));
  if (labels.length === 1) return labels[0]!;
  if (labels.length > 1) return "updated company settings";
  return "updated the company";
}

/**
 * Readable names for the known feature flags, so the feed says "turned on the
 * co-worker bridge feature" rather than echoing the stored key.
 */
const FEATURE_FLAG_LABELS: Record<string, string> = {
  [FEATURE_FLAG_KEYS.DOD_GUARD]: "definition-of-done guard",
  [FEATURE_FLAG_KEYS.DOCUMENT_ACCESS]: "document access",
  [FEATURE_FLAG_KEYS.COWORKER_BRIDGE]: "co-worker bridge",
};

/** A flag key as words: a known label, else the key without its `_enabled` suffix. */
function featureFlagLabel(flagKey: string): string {
  // Own keys only: a key such as `constructor` must not pick up a built-in.
  if (Object.hasOwn(FEATURE_FLAG_LABELS, flagKey)) return FEATURE_FLAG_LABELS[flagKey]!;
  const words = flagKey.replace(/_enabled$/, "").replace(/_+/g, " ").trim();
  return words || flagKey;
}

function formatFeatureFlagUpdatedVerb(details: ActivityDetails): string | null {
  const flagKey = typeof details?.flagKey === "string" ? details.flagKey : null;
  const enabled = typeof details?.enabled === "boolean" ? details.enabled : null;
  if (!flagKey || enabled === null) return null;
  return `turned ${enabled ? "on" : "off"} the ${featureFlagLabel(flagKey)} feature`;
}

function formatInviteCreatedVerb(details: ActivityDetails): string {
  const inviteType = typeof details?.inviteType === "string" ? details.inviteType : null;
  if (inviteType === "agent") return "created an agent invite";
  const role = typeof details?.humanRole === "string" ? details.humanRole : null;
  return role ? `created a ${humanizeValue(role)} invite` : "created an invite";
}

function formatJoinVerb(action: string, details: ActivityDetails): string {
  const requestType = typeof details?.requestType === "string" ? details.requestType : null;
  const who = requestType === "agent" ? "an agent's join request" : "a join request";
  if (action === "join.approved") return `approved ${who}`;
  if (action === "join.rejected") return `rejected ${who}`;
  return `auto-approved ${who}`;
}

function formatStewardshipVerb(action: string, details: ActivityDetails, options: ActivityFormatOptions): string {
  const agentId = typeof details?.agentId === "string" ? details.agentId : null;
  const agentName = agentId ? options.agentMap?.get(agentId)?.name ?? "the agent" : "the agent";
  if (action === "agent.stewardship_transferred") {
    const to = formatUserLabel(typeof details?.toUserId === "string" ? details.toUserId : null, options);
    return `transferred stewardship of ${agentName} to ${to}`;
  }
  const user = formatUserLabel(typeof details?.userId === "string" ? details.userId : null, options);
  return action === "agent.stewardship_assigned"
    ? `made ${user} the steward of ${agentName}`
    : `ended ${user}'s stewardship of ${agentName}`;
}

/**
 * AgentDash (APM gate 3, P3.4/P3.5): what an enforced refusal by an agent's
 * own access rules (`authz.refused` with reasonCode `ACCESS_POLICY_REFUSED`)
 * kept it from, by V2 dimension. Unknown dimensions fall back to the plain
 * sentence without the object.
 */
const ACCESS_POLICY_DIMENSION_OBJECTS: Record<string, string> = {
  "see.projects": "a project",
  "see.connections": "a connection",
  "do.connections": "an action through a connection",
  "do.skills": "a skill",
  "talk.agents": "contact with another agent",
  "talk.people": "contact with a person",
  "talk.external": "contact outside the company",
  "talk.inbound": "contact",
};

function formatAccessPolicyRefusedVerb(details: ActivityDetails, aboutItself: boolean): string | null {
  if (details?.reasonCode !== "ACCESS_POLICY_REFUSED") return null;
  const dimension = typeof details.dimension === "string" ? details.dimension : "";
  const object = ACCESS_POLICY_DIMENSION_OBJECTS[dimension];
  const rules = aboutItself ? "by its access rules" : "by the access rules of";
  return object ? `was refused ${object} ${rules}` : `was refused ${rules}`;
}

/**
 * Profile rows (`agent_profile.*`) are about a revision, a profile or an
 * application; the row names the agent they belong to instead. A draft for
 * a role nobody holds yet has no agent, and says so.
 */
function formatProfileVerb(action: string, details: ActivityDetails): string | null {
  if (action === "agent_profile.draft_saved" && details?.unbound === true) return "saved a draft profile for a new role";
  return null;
}

function formatDetailAwareVerb(
  action: string,
  details: ActivityDetails,
  options: ActivityFormatOptions,
): string | null {
  if (action === "authz.refused") return formatAccessPolicyRefusedVerb(details, options.aboutItself === true);
  const profileVerb = formatProfileVerb(action, details);
  if (profileVerb) return profileVerb;
  const approvalVerb = APPROVAL_ACTION_VERBS[action];
  if (approvalVerb) return approvalVerb(approvalObject(details));
  if (action === "company.updated") return formatCompanyUpdatedVerb(details);
  if (action === "invite.created") return formatInviteCreatedVerb(details);
  if (action === "feature_flag.updated") return formatFeatureFlagUpdatedVerb(details);
  if (action === "join.approved" || action === "join.rejected" || action === "join.auto_approved") {
    return formatJoinVerb(action, details);
  }
  if (action === "agent.stewardship_assigned" || action === "agent.stewardship_transferred" || action === "agent.stewardship_ended") {
    return formatStewardshipVerb(action, details, options);
  }
  return null;
}

function formatStructuredIssueChange(input: {
  action: string;
  details: ActivityDetails;
  options: ActivityFormatOptions;
  forIssueDetail: boolean;
}): string | null {
  const details = input.details;
  if (!details) return null;

  if (input.action === "issue.blockers_updated") {
    const added = readIssueReferences(details, "addedBlockedByIssues").map(formatIssueReferenceLabel);
    const removed = readIssueReferences(details, "removedBlockedByIssues").map(formatIssueReferenceLabel);
    if (added.length > 0 && removed.length === 0) {
      const changed = formatChangedEntityLabel("blocker", "blockers", added);
      return input.forIssueDetail ? `added ${changed}` : `added ${changed} to`;
    }
    if (removed.length > 0 && added.length === 0) {
      const changed = formatChangedEntityLabel("blocker", "blockers", removed);
      return input.forIssueDetail ? `removed ${changed}` : `removed ${changed} from`;
    }
    return input.forIssueDetail ? "updated blockers" : "updated blockers on";
  }

  if (input.action === "issue.reviewers_updated" || input.action === "issue.approvers_updated") {
    const added = readParticipants(details, "addedParticipants").map((participant) => formatParticipantLabel(participant, input.options));
    const removed = readParticipants(details, "removedParticipants").map((participant) => formatParticipantLabel(participant, input.options));
    const singular = input.action === "issue.reviewers_updated" ? "reviewer" : "approver";
    const plural = input.action === "issue.reviewers_updated" ? "reviewers" : "approvers";
    if (added.length > 0 && removed.length === 0) {
      const changed = formatChangedEntityLabel(singular, plural, added);
      return input.forIssueDetail ? `added ${changed}` : `added ${changed} to`;
    }
    if (removed.length > 0 && added.length === 0) {
      const changed = formatChangedEntityLabel(singular, plural, removed);
      return input.forIssueDetail ? `removed ${changed}` : `removed ${changed} from`;
    }
    return input.forIssueDetail ? `updated ${plural}` : `updated ${plural} on`;
  }

  return null;
}

/**
 * AgentDash admin powers (part 4): the action names the audit page offers in
 * its action picker, from the same catalogue the activity rows use.
 */
export function knownActivityActions(): string[] {
  return Object.keys(ACTIVITY_ROW_VERBS).sort();
}

export function formatActivityVerb(
  action: string,
  details?: Record<string, unknown> | null,
  options: ActivityFormatOptions = {},
): string {
  if (action === "issue.assistant_reviewed") {
    const phrase = formatAssistantReviewPhrase(details);
    if (phrase) return `${phrase} on`;
  }
  if (action === "issue.updated") {
    const issueUpdatedVerb = formatIssueUpdatedVerb(details);
    if (issueUpdatedVerb) return issueUpdatedVerb;
  }

  if (action === "heartbeat.cancelled") {
    return formatHeartbeatCancelledPhrase(details, options);
  }

  if (action === "issue.work_product_updated") {
    const phrase = formatWorkProductUpdatePhrase(details);
    if (phrase) return `${phrase} on`;
  }

  const detailAware = formatDetailAwareVerb(action, details, options);
  if (detailAware) return detailAware;

  const structuredChange = formatStructuredIssueChange({
    action,
    details,
    options,
    forIssueDetail: false,
  });
  if (structuredChange) return structuredChange;

  return ACTIVITY_ROW_VERBS[action] ?? action.replace(/[._]/g, " ");
}

export function formatIssueActivityAction(
  action: string,
  details?: Record<string, unknown> | null,
  options: ActivityFormatOptions = {},
): string {
  if (action === "issue.assistant_reviewed") {
    const phrase = formatAssistantReviewPhrase(details);
    if (phrase) return phrase;
  }
  if (action === "issue.updated") {
    const issueUpdatedAction = formatIssueUpdatedAction(details, options);
    if (issueUpdatedAction) return issueUpdatedAction;
  }

  if (action === "heartbeat.cancelled") {
    return formatHeartbeatCancelledPhrase(details, options);
  }

  if (action === "issue.work_product_updated") {
    const phrase = formatWorkProductUpdatePhrase(details);
    if (phrase) return phrase;
  }

  const structuredChange = formatStructuredIssueChange({
    action,
    details,
    options,
    forIssueDetail: true,
  });
  if (structuredChange) return structuredChange;

  if (
    (action === "issue.document_created" || action === "issue.document_updated" || action === "issue.document_deleted") &&
    details
  ) {
    const key = typeof details.key === "string" ? details.key : "document";
    const title = typeof details.title === "string" && details.title ? ` (${details.title})` : "";
    return `${ISSUE_ACTIVITY_LABELS[action] ?? action} ${key}${title}`;
  }

  return ISSUE_ACTIVITY_LABELS[action] ?? action.replace(/[._]/g, " ");
}
