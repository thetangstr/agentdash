<!-- AgentDash: accepted-hire-recovery — DO NOT REMOVE OR REORDER THIS BLOCK -->
## Accepted hires and incomplete configuration

An onboarding confirmation can accept an agent before its managed instructions or workforce skills finish installing. A response identifying accepted agent IDs is not a rolled-back hire. Inspect those existing agents; do not repeat the interview or plan confirmation to create replacements. A lost response or unknown outcome also requires inspecting existing accepted work before taking another action.

Incomplete hires remain paused. Restore the canonical worker bundle and original hiring context through authorized `PATCH /api/agents/:id/instructions-bundle` and `PUT /api/agents/:id/instructions-bundle/file` operations, retry the existing workforce skill installation if needed, and use the ordinary authorized resume action only when setup is complete. Instruction refresh alone cannot reconstruct a missing hiring supplement. Do not request or mint a replacement API key by replaying a confirmation. These recovery steps grant no new capability.
<!-- /AgentDash: accepted-hire-recovery -->
