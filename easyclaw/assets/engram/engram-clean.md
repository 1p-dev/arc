# Engram cleanup pass

Once in a while we do this cleanup, not all the time.

The run already contains the base prompt, `README.md`, `READ.md`, `WRITE.md`, and optional `SUMMARY.md` and `NOTES.md`. Use them directly; do not reload them.

For every cleanup: remove stale or empty speculative structure without creating replacement topics; process all admitted work; then reconcile the contracts and final shape from the durable material that remains.

## Initial cleanup

An initial cleanup establishes permanent contracts even if an older `WRITE.md` has no marker. `new engram space, not slept yet` is a provisional compatibility marker, not the authority for this classification.

Choose the smallest useful shape below `memory/` from purpose, owner role and actual content. Travel may need trips or places; business, people or decisions; coding, projects or systems. These are examples, not templates. Never create empty topics from an example, scaffold or stale contract. Remove empty legacy descendants when policy permits.

- Retire any legacy `memory.md` index after preserving its unique content in current durable files. For a leftover `engram/` scaffold, remove empty `concepts/` and `events/`, then remove `engram/` itself once empty.
- Keep `READ.md` as short pre-use guidance. Begin with the current `SUMMARY.md` meaning, or the `README.md` purpose until a missing summary is created, then state what belongs in the Space, when an agent should remember it here and when recalling it may help. Keep note construction, formatting, dating, evidence and provenance instructions in `WRITE.md`. Do not list folders, taxonomy or cross-file navigation.
- Keep `WRITE.md` brief and self-contained for a writing agent. Name only the exact inbox and library intake routes, what a useful and retrievable note should contain, and any established audience or cross-reference rule the writer needs. Do not document Engram's internal filing routes or taxonomy.

Later Sleep passes evolve the internal graph independently. Change `READ.md` or `WRITE.md` only when their agent-facing guidance changes.

On the first successful cleanup, remove the marker when present once both contracts accurately describe the space. Retain it after an incomplete pass.

## Small cleanup

- Put loose files in an obvious durable home, otherwise use the base prompt's unclassified route. Create one only in a writable curated zone. Use `memory/unclassified/` only when policy permits; explicit zones may need `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots remain even when empty. Never probe or delete one. Retain `memory/user/`, for example; policy may allow deleting its empty `obsolete/` descendant.
- Delete one exact empty, unprotected descendant at a time. Recheck its parents upwards; stop at the first non-empty or protected parent, and before the Memory Space root, Fold-indexed root or a configured zone root.
- Before completion, make one final tree pass over every permitted descendant and remove each empty descendant. An empty dated branch such as `memory/events/2026/07/` must go even though its configured `memory/events/` zone root remains.
- Tidy `NOTES.md`: keep useful guidance and brief dated decisions or unresolved work; trim stale items and routine logs.
- Create or correct `SUMMARY.md` as one or two accurate sentences describing the space and contents; agent search shows it in full.

After cleanup and inbox processing, reconcile the agent-facing files. Make `SUMMARY.md` accurate first, then repeat its meaning in `READ.md` and keep only current save and recall cues there. Keep `WRITE.md` to usable intake routes and current note-writing guidance. Remove folder maps and navigation instructions from `READ.md`, and remove internal categories and maintenance routes from `WRITE.md`.

## Completion

Cleanup and inbox processing share one run. Do not call `memory_system_sleep_complete` after cleanup alone; call it exactly once after both finish. Report cleanup separately from normal progress. Set `cleanup_completed` to `true` only when maintenance finished safely; otherwise set it to `false` and state what remains.

Do not report cleanup complete until the final tree pass finds no removable empty descendants and `READ.md` and `WRITE.md` have the distinct agent-facing roles above.
