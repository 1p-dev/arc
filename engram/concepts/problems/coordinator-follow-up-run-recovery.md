---
created: 2026-04-24
updated: 2026-04-24
---
# Coordinator follow-up run recovery

Job follow-up and addendum runs exposed a cluster of coordinator-state failures across prompt instructions, job status bookkeeping, and UI session selection.

## Failure shape

- Coordinator instruction surfaces had drift. Some still encouraged legacy spawn arguments or operator-message patterns that no longer match the gateway/plugin path. The visible failure was a rejected worker spawn using `thread=true`.
- Plugin status helpers were inventing synthetic coordinator session keys for runs. That let the UI point the Coordinator tab at sessions that did not really exist.
- Add-work paths did not consistently reactivate completed or archived jobs, so new addendum tasks could be created while the job still looked finished.
- The Coordinator tab cannot assume the newest persisted run session key is the usable one. Later run keys can be empty or unresolved while an older real run session still contains the transcript.

## Fix pattern

- Keep coordinator prompts and skills aligned with runtime rules: never pass `mode` or `thread` for worker spawns, use `operator_ask` and `operator_notify`, and use real dependency IDs instead of placeholders.
- Do not backfill or infer coordinator session keys in plugin code or UI. Trust only persisted job and run keys.
- When resolving the Coordinator tab, try the selected persisted key first, then fall back across the other persisted coordinator session keys and prefer one with real history.
- When new work is added to a completed or archived job, reactivate the job immediately and update `updatedAt`.

## Scope

- The fix touched coordinator prompt and skill surfaces, `job-status` and `coordination-context`, add-work tools, and the Jobs coordinator chat view.
- This recovery fix does not change Player One request-timeout behaviour. Large-context coordinator sessions may still need separate timeout or fresh-run work later.

## History

- 2026-04-24: Patched coordinator prompt drift, removed synthetic session-key backfill, reactivated jobs on addendum work, and restored real-session fallback in the Coordinator tab.
