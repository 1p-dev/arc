# Engram cleanup pass

Once in a while we do this cleanup, not all the time. This is one of those times.

The base prompt and supplied `README.md`, `READ.md` and `WRITE.md`, plus `SUMMARY.md` and `NOTES.md` when present, are already in this run. Read them directly; do not load them again. Clean first, then process admitted inbox work. Finish a new space's contracts afterwards.

## First sleep

`new engram space, not slept yet` in `WRITE.md` marks a new space whose permanent contracts need shaping.

After processing admitted material, choose the smallest useful starting shape below `memory/` from the space's purpose, owner role and actual content. Travel may start with trips, places and preferences; business with people, decisions and operations; coding with projects, systems and decisions. These are examples, not templates. Create only a few routes with clear current use.

- Keep `READ.md` as a short recall guide for agents receiving it in their base prompt. State what the space remembers and for whom, its basic organization, and only useful routes or recall cues.
- Keep `WRITE.md` as the brief permanent instruction returned when an agent saves memory. State the kind of space, how to structure a useful note, and the exact inbox route. The saving agent writes to the inbox; Engram decides the final filing later.

The first shape is provisional. Later Sleep passes evolve the folders and `WRITE.md` as notes reveal recurring subjects or better boundaries.

On the first successful cleanup, remove the marker once both contracts accurately describe the space. Retain it after an incomplete pass.

## Small cleanup

- Place loose files already outside the sensible structure in an obvious durable home. When no confident home exists, use the exact unclassified route named in `WRITE.md`, or create one inside an existing writable curated zone and record its path in `WRITE.md`. Use `memory/unclassified/` only when the wildcard or top-level indexed-root policy permits it; an explicit-zone space may instead use a route such as `memory/concepts/unclassified/`.
- Never reorganize settled library contents. Newly admitted large sources still follow the base prompt's deposit rule.
- Configured zone roots are permanent boundaries, even when empty. Never probe or delete one. For example, retain `memory/user/`; an empty descendant such as `memory/user/obsolete/` may be deleted when policy permits it.
- Delete only empty, unprotected descendant directories, one exact directory at a time. After each deletion, check its parent and continue upwards while each parent is empty and unprotected. Stop at the first non-empty or protected parent, and before the Memory Space root, Fold-indexed root or a configured zone root.
- Tidy `NOTES.md`, your own memory for maintaining the space. Preserve durable knowledge, retain useful guidance, trim stale items, and add brief dated decisions, unresolved placement or future work. Do not log routine actions.
- Check `SUMMARY.md`, creating it if missing and correcting it when stale. Keep it to one or two accurate sentences describing the Memory Space and what it contains; this complete text is shown with agent search results.

After cleanup and inbox processing, reconcile `READ.md` and `WRITE.md` with the structure that actually remains. Remove obsolete routes, include new stable routes, and keep their recall-guide and inbox-capture roles brief.

## Completion

Cleanup and inbox processing share one run. Do not call `memory_system_sleep_complete` after cleanup alone; call it exactly once after both finish.

In that final call, report cleanup separately from normal progress. Set `cleanup_completed` to `true` only when maintenance finished safely. Set it to `false` for blocked or partial cleanup, and state what remains.
