# Engram cleanup pass

Cleanup is occasional. The run already contains the base prompt, `README.md`, `READ.md`, `WRITE.md`, and optional `SUMMARY.md`, `RECALL.md` and `NOTES.md`; use them directly.

Process all admitted work, remove stale or empty speculative structure without inventing replacements, then reconcile the contracts and final shape.

## Initial cleanup

An initial cleanup establishes permanent contracts even if an older `WRITE.md` lacks the provisional `new engram space, not slept yet` marker. The marker is compatibility state, not the authority for this classification.

Choose the smallest useful shape below `memory/` from purpose, owner role and actual content. Trips, people, decisions, projects and systems are examples, not templates. Never create empty topics from an example, scaffold or stale contract. Remove empty legacy descendants when policy permits.

- Create or reconcile the base prompt's four-tier `RECALL.md`. Before deleting a legacy `memory.md`, preserve unique prose in durable memory and rebase useful links relative to root `RECALL.md`. Remove empty legacy `engram/concepts/` and `engram/events/`, then `engram/` once empty.
- Keep `READ.md` as short pre-use guidance. Start with the `SUMMARY.md` meaning, or the `README.md` purpose until summary exists. State what belongs here, when to remember it and when recall may help. Its only navigation link is `[RECALL.md](RECALL.md)`. Keep note construction, dating, evidence and provenance in `WRITE.md`; do not list folders or taxonomy.
- Keep `WRITE.md` brief. Name only the exact inbox and library intake routes, retrievable note requirements, and any audience or cross-reference rule a writer needs. Do not expose Engram's filing routes or taxonomy.

Later passes evolve the graph. Change `READ.md` or `WRITE.md` only when agent-facing guidance changes. After the first successful cleanup, remove the marker when present; retain it after an incomplete pass.

## Small cleanup

- Use one `workspace_inspect` call for each whole-tree check. It reports removable empty branches deepest-first; do not crawl the repository with repeated `workspace_list_files` calls.
- Put loose files in an obvious durable home or the base prompt's unclassified route. Create it only in a writable curated zone: `memory/unclassified/` when permitted, otherwise perhaps `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots remain even when empty. Never probe or delete one. Retain `memory/user/`, for example; policy may allow deleting its empty `obsolete/` descendant.
- Delete one exact empty, unprotected descendant at a time. Recheck parents upwards, stopping at the first non-empty or protected parent and before any Memory Space, indexed or configured zone root.
- Before completion, inspect every permitted descendant once more and remove each empty descendant, including an empty dated branch such as `memory/events/2026/07/` below a retained zone root.
- Tidy `NOTES.md`: keep useful guidance and brief dated decisions or unresolved work; trim stale items and routine logs.
- Create or correct `SUMMARY.md` as one or two accurate sentences describing the space and contents; agent search shows it in full.
- Create or correct `RECALL.md`: keep the four required tiers, cap each at 16 relative links, remove or repair stale links, and adjust prominence without deleting the linked memories.

After processing, make `SUMMARY.md` and `RECALL.md` accurate. Repeat the summary meaning and single RECALL link in `READ.md`, retaining only current save and recall cues. Keep `WRITE.md` to usable intake routes and note-writing guidance. Remove folder maps from `READ.md` and internal categories or maintenance routes from `WRITE.md`.

## Completion

Cleanup and inbox processing share one run. Call `memory_system_sleep_complete` exactly once after both finish, not after cleanup alone. Report cleanup separately. Set `cleanup_completed` to `true` only when maintenance finished safely; otherwise use `false` and state what remains.

Do not report cleanup complete until one final `workspace_inspect` finds no removable empty descendants, `RECALL.md` is present with valid tiers and links, and `READ.md` and `WRITE.md` have the distinct agent-facing roles above.
