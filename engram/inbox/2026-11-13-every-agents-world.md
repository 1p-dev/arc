# Every agent's world: what the whole system shares, in nano-common-router

2026-11-13, for v4.0.25. Frank: "dont go into heavy detail, but it helps them understand their world/context", "work out what's in the whole system, and make those short lines" ("you have a journal, you can check work going on below you or from colleagues"). Commit: `55fc37759c`.

## What is everywhere, checked against the code

- `NANO_BASELINE` (`runtime/src/agents/agent-profiles/layers.ts`) is force-loaded by the main, coordinator and worker profiles (`table.ts`), every worker kind included (`worker-kinds.ts` builds each kind's list from it, the `coder` kind too), and by an agent with no kind (`UNKEYED_FORCE_LOADED_SKILLS`). The coding profile loads `NANO_CODING` instead (no `nano-common-router`), and customer-facing agents `SANDBOX_FORCE`.
- The three tool groups those profiles use, main (`MAIN_EXTRA_TOOLS`), coordinator and worker (`agent-groups-access.ts`), each include `TOOLS_ANY_ACTIVE` (journal, pins, lock, timer, todo, save_memory, compaction, team_list and more), `TOOLS_COMMUNICATION` (teammate) and `TOOLS_OC_SESSION_INSPECT` (oc_subagents, the tree), loadable on demand; the lean kernel attaches only context_search, tools_load and skills_load.
- Shared, as against a session's own: the journal (read your branch, your tree, all, or a team; write your own session's entries), the tree (`oc_subagents` list `below`, `above`, `beside`, with each session's status line), teammates, pins (yours or a session below you), memory (context_search over the project's memory spaces; save_memory), locks (one pool for the installation). Timers and todo are a session's own and already in nano-misc and nano-tool-list; teams are in nano-team.

## Where the lines went

- `nano-common-router` "Your world": one line per shared tool, no how-to. Body 332 to 999 bytes on every call for those profiles; `nano-common-router.test.ts` pins each line and a 1,100-byte ceiling.
- `arc-common` "Your world in an arc": only what an arc adds, the ombudsman, the arc-repo, the directives pinned at a session's start and the model plan in `managers.md`.
- `arc-manager` "Your world as a manager": starting and briefing, models from the plan, a deadline on everything handed down, stop and halt (`arc-stopping`), reading the journal and the tree below at the resolution needed. Placed apart from the journal-scale lane's edits to the same file.

## Open

- A coding agent sees none of these lines (Frank kept its base prompt minimal, 2026-11-10). In an arc, `arc-coding` treats a coding worker as "a worker like any other here: its task is pinned, it journals, it shows in the tree"; a harness writes no journal, and its manager journals its start and result for it.
