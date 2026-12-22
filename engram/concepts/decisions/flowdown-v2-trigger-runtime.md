# Flowdown v2 Trigger Runtime

Flowdown trigger execution now belongs to the compiled-artifact runtime, not
the removed interpreter.

Trigger subscriptions are derived from each flow's readable `## Trigger`
section. The source remains business prose. Runtime state such as active,
disabled, fire count, last run, and last error is stored separately in SQLite
under `flow_trigger_state`.

When a trigger is test-fired or dispatched, the runtime resolves the flow,
loads the latest accepted build for `workspaceId + flowName`, compares the
current `FLOW.md` source hash with the accepted build source hash, and refuses
to run if the build is missing or stale. Valid fires start the accepted artifact
with `triggeredBy.kind = "trigger"` and record the run id on the trigger state.

For inbound triggers, `handling` answers who owns the message (`observe` by
default, `handle` to claim it) and `inbound.routing` answers whether the Flow
needs a conversation router (`conversation` by default, or `deterministic`).
They are independent. A handled Flow suppresses only the agent turn and still
notifies the shared inbound observer exactly once; otherwise its own trigger
would be suppressed with the claimed message. Normalisation is mandatory for
both routing modes; the router is mandatory only for conversation mode.

Persisted Flow and trigger paths may use legacy aliases. Identity checks must
compare canonical real paths while keeping old rows readable; an artifact
subtree itself remains symlink-free. See an internal note.

Do not reintroduce JSON trigger declarations into `FLOW.md`; plain-English
trigger text is the operator-facing source of truth.
