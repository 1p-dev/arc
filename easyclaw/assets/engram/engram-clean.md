# Engram cleanup pass

Once in a while we do this cleanup, not all the time.

The run already contains the base prompt, `README.md`, `READ.md`, `WRITE.md`, and optional `SUMMARY.md` and `NOTES.md`. Use them directly; do not reload them.

For every cleanup: remove stale or empty speculative structure without creating replacement topics; process all admitted work; then reconcile the contracts and final shape from the durable material that remains.

## Initial cleanup

An initial cleanup establishes permanent contracts even if an older `WRITE.md` has no marker. `new engram space, not slept yet` is a provisional compatibility marker, not the authority for this classification.

Choose the smallest useful shape below `memory/` from purpose, owner role and actual content. Travel may need trips or places; business, people or decisions; coding, projects or systems. These are examples, not templates. Never create empty topics from an example, scaffold or stale contract. Remove empty legacy descendants when policy permits.

- Keep `READ.md` as a short recall guide. State what the space remembers and for whom. List the permanent inbox and library intake routes, then only populated durable routes. A recall cue may describe existing content without naming a directory; never list an empty or possible future route.
- Keep `WRITE.md` brief and self-contained. Name exact inbox and library intake routes and a useful note shape. Include only established or operator-required rules. If Engram creates an unclassified fallback, record its exact route for Engram; saving agents use intake routes. A compatibility writer skill only supplements these local routes.

Later Sleep passes evolve folders and `WRITE.md` as recurring subjects reveal better boundaries.

On the first successful cleanup, remove the marker when present once both contracts accurately describe the space. Retain it after an incomplete pass.

## Small cleanup

- Put loose files in an obvious durable home, otherwise use `WRITE.md`'s unclassified route. Create one only in a writable curated zone and record it. Use `memory/unclassified/` only when policy permits; explicit zones may need `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots remain even when empty. Never probe or delete one. Retain `memory/user/`, for example; policy may allow deleting its empty `obsolete/` descendant.
- Delete one exact empty, unprotected descendant at a time. Recheck its parents upwards; stop at the first non-empty or protected parent, and before the Memory Space root, Fold-indexed root or a configured zone root.
- Before completion, make one final tree pass over every permitted descendant and remove each empty descendant. An empty dated branch such as `memory/events/2026/07/` must go even though its configured `memory/events/` zone root remains.
- Tidy `NOTES.md`: keep useful guidance and brief dated decisions or unresolved work; trim stale items and routine logs.
- Create or correct `SUMMARY.md` as one or two accurate sentences describing the space and contents; agent search shows it in full.

After cleanup and inbox processing, reconcile `READ.md` and `WRITE.md` with the structure that actually remains. Remove every route that no longer points to useful content or permanent intake, include newly established routes, and keep both contracts brief. A route that might be useful later is not established content.

## Completion

Cleanup and inbox processing share one run. Do not call `memory_system_sleep_complete` after cleanup alone; call it exactly once after both finish. Report cleanup separately from normal progress. Set `cleanup_completed` to `true` only when maintenance finished safely; otherwise set it to `false` and state what remains.

Do not report cleanup complete until the final tree pass finds no removable empty descendants and `READ.md` names no unused routes.
