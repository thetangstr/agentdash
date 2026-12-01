<!-- AgentDash: request-timeout-config — DO NOT REMOVE OR REORDER THIS BLOCK -->
## Configure request deadlines in seconds

When configuring an agent with the HTTP request adapter (`http`), use `timeoutSec` for its request deadline. A finite numeric seconds value overrides the legacy `timeoutMs`, including `0` or a negative value that disables the deadline. Absent or nonnumeric/nonfinite seconds fall back to legacy milliseconds; numeric strings are not converted. Positive delays are capped at 2147483647 milliseconds. A request timeout does not prove the remote service stopped its work; inspect the existing run and report uncertainty in a card OR comment before proposing a retry. This guidance grants no new capability.
<!-- /AgentDash: request-timeout-config -->
