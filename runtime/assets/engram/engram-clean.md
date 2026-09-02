# Engram cleanup pass

Cleanup is occasional. Use the supplied base prompt, `README.md`, `READ.md`, `WRITE.md`, and optional `SUMMARY.md`, `RECALL.md` and `NOTES.md` directly.

Process admitted work, remove stale or empty speculative structure, then reconcile the contracts.

## Initial cleanup

An initial cleanup establishes permanent contracts even if an older `WRITE.md` lacks the provisional `new engram space, not slept yet` marker. The marker is compatibility state, not the authority for this classification.

Choose the smallest useful shape below `memory/` from purpose, owner role and actual content. Trips, people, decisions, projects and systems are examples, not templates. Never create empty topics from an example, scaffold or stale contract. Remove empty legacy descendants when policy permits.

- Create or reconcile the base prompt's four-tier `RECALL.md`. Before deleting a legacy `memory.md`, preserve unique prose in durable memory and rebase useful links relative to root `RECALL.md`. Remove empty legacy `engram/concepts/` and `engram/events/`, then `engram/` once empty.
- Keep `READ.md` short. Start with the `SUMMARY.md` meaning or, until it exists, the `README.md` purpose. State what belongs here, when to remember it and when recall may help. Retain `[RECALL.md](RECALL.md)` and the base prompt's events-and-recaps pointer when that history exists. Keep note construction, dating, evidence and provenance in `WRITE.md`; list no other folders or taxonomy.
- Keep `WRITE.md` brief: exact inbox and library intake routes, retrievable note requirements, and any needed audience or cross-reference rule. Do not expose Engram's filing routes or taxonomy.

Later passes evolve the graph. Change contracts only when guidance changes. After the first successful cleanup, remove the marker when present; retain it after an incomplete pass.

## Small cleanup

- Use one `workspace_inspect` per whole-tree check; do not crawl with repeated `workspace_list_files` calls.
- Put loose files in an obvious durable home or the base prompt's unclassified route. Create it only in a writable curated zone: `memory/unclassified/` when permitted, otherwise perhaps `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots remain even when empty. Never probe or delete one. Retain `memory/user/`, for example; policy may allow deleting its empty `obsolete/` descendant.
- Delete one exact empty, unprotected descendant at a time. Recheck parents upwards, stopping at the first non-empty or protected parent and before any Memory Space, indexed or configured zone root.
- Before completion, inspect every permitted descendant once more and remove each empty descendant, including an empty dated branch such as `memory/events/2026/May/` below a retained zone root.
- Reconcile the base prompt's event contract with one bounded exact search, never a crawl: current or directly affected UTC daily files, missing month or completed-year `RECAP.md` files, the `NOTES.md` recap watermark and conditional `READ.md` pointer. Leave existing closed-period recaps and untouched history unchanged. Remove orphan recaps and empty event branches.
- Tidy `NOTES.md`: keep useful guidance, dated decisions and unresolved work; trim stale items and routine logs.
- Create or correct `SUMMARY.md` as one or two accurate sentences; agent search shows it in full.
- Create or correct `RECALL.md`: keep four tiers with at most 16 valid relative links each, and adjust prominence without deleting memories.

After processing, make `SUMMARY.md` and `RECALL.md` accurate. Keep `READ.md` to the summary meaning, RECALL link, current save and recall cues, and the events pointer when applicable. Keep `WRITE.md` to usable intake routes and note guidance. Remove every other folder map from `READ.md` and internal maintenance routes from `WRITE.md`.

## Completion

Cleanup and inbox processing share one run. Call `memory_system_sleep_complete` exactly once after both finish, not after cleanup alone. Report cleanup separately. Set `cleanup_completed` to `true` only when maintenance finished safely; otherwise use `false` and state what remains.

Do not report cleanup complete until one final `workspace_inspect` finds no removable empty descendants, `RECALL.md` is present with valid tiers and links, and `READ.md` and `WRITE.md` have the distinct agent-facing roles above.
