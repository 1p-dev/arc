# Engram cleanup pass

Once in a while we do this cleanup, not all the time.

The supplied base prompt, `README.md`, `READ.md`, `WRITE.md`, and optional `SUMMARY.md` and `NOTES.md` are present. Use them directly; do not load them again.

For every cleanup: remove stale or empty speculative structure without creating replacement topics; process all admitted work; then reconcile the contracts and final shape from the durable material that remains.

## Initial cleanup

An initial cleanup establishes permanent contracts even if an older `WRITE.md` has no marker. `new engram space, not slept yet` is a provisional compatibility marker, not the authority for this classification.

Choose the smallest useful shape below `memory/` from the space's purpose, owner role and actual content. Travel may need trips or places; business, people or decisions; coding, projects or systems. These are examples, not templates. Never create an empty topical route from an example, old scaffold or stale contract. Remove empty legacy descendants when policy permits.

- Keep `READ.md` as a short recall guide. State what the space remembers and for whom. List the permanent inbox and library intake routes, then only populated durable routes or useful recall cues. An empty topical directory is not a recall route.
- Keep `WRITE.md` as a brief, self-contained saving instruction. Name the exact inbox and library intake routes, explain the useful shape of an incoming note, and include only rules supported by established content or an explicit operator contract. When Engram establishes an unclassified fallback, record its exact route separately for Engram's filing. Saving agents use intake routes; Engram decides final filing. A compatibility writer skill supplements rather than replaces these local routes.

Later Sleep passes evolve the folders and `WRITE.md` as notes reveal recurring subjects or better boundaries.

On the first successful cleanup, remove the marker when present once both contracts accurately describe the space. Retain it after an incomplete pass.

## Small cleanup

- Put loose files in an obvious durable home. Otherwise use the unclassified route in `WRITE.md`, or create one in an existing writable curated zone and record it there. Use `memory/unclassified/` only when policy permits; an explicit-zone space may need `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots remain even when empty. Never probe or delete one. Retain `memory/user/`, for example; policy may allow deleting its empty `obsolete/` descendant.
- Delete only empty, unprotected descendant directories, one exact directory at a time. After each deletion, check its parent and continue upwards while each parent is empty and unprotected. Stop at the first non-empty or protected parent, and before the Memory Space root, Fold-indexed root or a configured zone root.
- Tidy `NOTES.md`, your memory for maintaining the space. Keep useful guidance and brief dated decisions or unresolved work; trim stale items and routine logs.
- Create or correct `SUMMARY.md`. Keep it to one or two accurate sentences describing the space and its contents; agent search shows the complete text.

After cleanup and inbox processing, reconcile `READ.md` and `WRITE.md` with the structure that actually remains. Remove every route that no longer points to useful content or permanent intake, include newly established routes, and keep both contracts brief.

## Completion

Cleanup and inbox processing share one run. Do not call `memory_system_sleep_complete` after cleanup alone; call it exactly once after both finish.

In that final call, report cleanup separately from normal progress. Set `cleanup_completed` to `true` only when maintenance finished safely. Set it to `false` for blocked or partial cleanup, and state what remains.
