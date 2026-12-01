<!-- AgentDash: approval-channel-provenance — DO NOT REMOVE OR REORDER THIS BLOCK -->
REST approval approve/reject/override requests may use `channel: "web"`; connector channel names are server-owned provenance and return 403 if supplied through REST. `channel: "assistant"` additionally requires an authenticated assistant grant. Do not retry a denied decision using a different channel; use the authorized human decision path, retaining the current revision and a stable idempotency key.
<!-- /AgentDash: approval-channel-provenance -->
