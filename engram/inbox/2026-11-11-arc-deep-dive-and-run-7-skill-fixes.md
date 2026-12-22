# Arc: the operator's deep dive, and the skill fixes from test arc 7 (2026-11-11)

Skills only. Run report: `.local/arc-build/arc-run-7.md` (not tracked).

## The operator's deep dive

Frank, 2026-11-11: "we need a way for the main ceo chat to be able to jump into a discussion with a coding session or whatever, for realtime changes.. if work is happening live the operator is able to talk directly to any session and that session talks back into the main chat - the session's manager is notified- this is just skill work"; "the manager would be notified by the main session at the start and end of the adjustments - not for each adjustment"; "the managers should stay out of it for the time being, or can write to the CEO also - that's allowed"; "the main has to initiate it, but managers can suggest it - because sometimes lots of questions or planning need to be done direct with the operator".

- `arc-common` has the paragraph every session keeps: the operator may deep-dive into any session through the main chat, only the main chat starts one, the session answers the main chat directly, and its manager hears at the start and, at the end, what changed.
- `arc-deep-dive` (`runtime/assets/skill-data/arc-deep-dive/`, a child of `arc-manager`) is the main chat's how-to: find the session in the tree (`oc_subagents` `list` with `below`), relay the operator's words as theirs with `teammate` send, show each answer, tell the manager twice, and keep the detail out of its own notes.
- `arc-manager` has one line (bring the task and the plan in step afterwards; a manager may suggest a deep dive), `arc-worker` one (the result to the manager says what the operator changed), and `arc-router` routes to the skill.
- No code is needed: a `teammate` reply goes to the session that sent the message, so a session two levels down answers the main chat without a new route, and an ancestor may message any session below it under default settings.

## From test arc 7

- **A stop is only a stop** (Frank: "only stop"). The run's main chat answered "stop the arc, we're done" by having both teams closed, which moved the finished pack under `teams/closed/`. `arc-stopping` now says a stop closes, moves and reverts nothing, and that closing is a separate act that waits for the operator to ask; `arc-close-team` no longer reads a stop or a cancel as a reason to close. The skills also keep "stop" and "halt" apart: "halt" is only the `kill`.
- **A stopped task's journal status.** The journal's statuses are `active`, `waiting`, `blocked`, `completed` and `failed` (`JOURNAL_STATUSES`, `runtime/src/journal/fields.ts`); there is none for stopped or canceled, and the run's workers wrote `completed`. The skills now say `waiting` with a note that starts "stopped". A status of its own would be a runtime change.
- **Staffing.** `arc-setup` asks in one message: a short menu of the agents that fit (test and unrelated ones left out), the recommendation, and the directive proposed for the main chat.
- **Context.** The run's main chat reached 165k tokens per call in 12 minutes, mostly from skills. Three causes, and what the skills can do about each:
  - It loaded unrelated skills in the same call as each arc skill. `arc-common` now has "Let in only what you are about to use": a skill by name, when its job starts, one at a time, never one already held. `arc-router` and `arc-manager` say the same where the main chat reads them first.
  - `arc-manager` and `arc-common` were in it twice. A skill pin is `skills_load` with `persistent`: the text is in the prompt from the session's next run and on every turn after (`runtime/src/agents/pins/pins-loaded.ts`, `skills/tools/load.ts`), and the `pins` result carries no text. So a `skills_load` beside the pin is always a second copy. `arc-setup` now pins the two without loading them, asks the operator its first questions, and lets the run end.
  - It began with a 44,511-character `context_search`. That is `nano-loop`'s default first call for every agent, outside Arc's skills. `arc-router`'s description now says to load it by name, which is as far as a skill reaches.

## Also

- "Keep what you write trim" was in `arc-manager` and `arc-worker` word for word; it is in `arc-common` once.
- Left open, Frank's to answer: where a finished non-code product lives when its team closes, and whether arc sessions save to their agents' memory.
