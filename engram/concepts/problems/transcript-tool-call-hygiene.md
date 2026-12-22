---
created: 2026-06-10
updated: 2026-06-23
---
# Transcript Tool-Call Hygiene

Provider replay sanitizers must preserve coherent tool-call/result pairs even when a tool is not available in the current run.

## Rules

- Validate tool-call names structurally, not by current registry membership. Drop blank, malformed, or provider-illegal names, but keep well-formed unknown names so the paired error tool result can teach the model to self-correct.
- Registry membership is run-relative. Filtering persisted transcript data against a run's allowed tools can permanently destroy information and orphan later tool results.
- Pairing is the provider invariant. If a tool call is stripped while its result remains, repair drops the result and the next provider call can end on an assistant prefill turn.
- For Anthropic-compatible policies, strip trailing assistant turns without tool
  calls only at the per-LLM-call wrapper, where the messages array is the exact
  provider payload.
- Do not run trailing-assistant stripping at attempt-start history sanitisation.
  At that stage the new user prompt may not be appended yet, so the previous
  assistant reply is a normal tail and stripping it deletes valid history.
- Payload-shape guards that depend on "what is last" belong at the last possible
  stage. Earlier stages cannot know what later code will append.
- Keep transcript hygiene docs in sync with `sanitizeSessionHistory` and replay sanitizer changes.

## Tool Availability Drift

Many "unknown tool" errors are not hallucinations. Skills can instruct agents to call tools that are real globally but absent from that agent's dispatchable surface. `tools_load` should validate and advertise against the agent's allowed tool surface, not only the global plugin registry.

When a tool failure carries `errorContext.kind`, use it to distinguish missing from unsupported, policy, transient, and config errors. The old "not found" string heuristics should remain only as a fallback for results without the structured envelope.

## Related

- an internal note
- [[skill-and-tool-surface-management]]
- an internal note

## History

- 2026-06-10: Created after unknown-tool calls were stripped from transcripts, orphaned their tool results, and caused Anthropic assistant-prefill 400 failures. Corrected the trailing-assistant strip placement to per-call wrappers only.
- 2026-06-23: Added structured tool-error context as the preferred availability-drift classifier.
