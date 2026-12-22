# `teammate_send` is every agent's messaging tool by default; a session that starts others keeps `teammate`

**Date:** 2026-11-11. **Ruling (Frank, through the agent-profiles session, 16:50 CET; recorded in an internal plan):** "we can prefer teammate send for most cases, and inform via nano-skill or whatever to use teammate for full options". With it (17:00 CET): `teammate_send` gains `teammate`'s two sends across instances, about 100 tokens, a local `agentId` still refused on send. The decision left who counts as a manager to the Arc session's unified-role work; this is that work's part B. Part A: `2026-11-11-unified-role-core-and-arcteam.md`.

## The choice is the session's, not the policy's

The brief proposed making `holdsTeammateSendInstead(policy)` true for every non-manager, so that `teammate` left their policies (a deny), the floor yielded, and a `tools_load` of `teammate` was refused. That was not built, because a policy cannot tell a manager from a worker:

- An arc's manager and its workers are often sessions of ONE agent (test arc 7: `general` for the manager and both workers). Arc managers start workers with `teammate` start, so a deny in the worker group would have taken their only way to staff a team.
- `delegate` and every "start a helper" path is `teammate` start, used from the operator's own chats with any worker-group agent. A deny would have taken it from all of them.
- Frank's own words keep `teammate` loadable ("use teammate for full options"), and the force-loaded tool list he worded says "To start, stop or list teammates, load `teammate`."

What was built instead:

- **Every group that holds `teammate` holds both.** `TEAMMATE_SEND_TOOL_NAME` is in `MAIN_EXTRA_TOOLS`, `COORDINATOR_TOOLS` and `WORKER_TOOLS` (`agents/tools/policy/agent-groups-access.ts`), after `TOOLS_COMMUNICATION`, which is unchanged so the `teammates` toolset is too. The first draft gave it to the worker group alone; the review pointed out that the force-loaded `nano-tool-list` tells every agent, main included, to message with `teammate_send`, which main could then not load. Support, engram and passthrough are unchanged. `TOOL_CONFIG_VERSION` 19 to 20 (`registry/agent-tool-config.ts`): the re-resolve writes every stored policy again; no stored override list changes. (The reviewer noted the boot sweep re-resolves group templates anyway; the step is kept for the record and because the brief asked for one.) The coding profile still denies `teammate` and stores `alsoAllow: ["teammate_send"]` (now redundant with the group, kept so that `holdsTeammateSendInstead` and its stored shape are unchanged).
- **Which one a session takes** is `teammateToolOfSession` / the pure `chooseTeammateTool` in `agents/team-chat/reply-tool.ts`, in this order: an agent that holds the send-only form in teammate's place (a coder) takes `teammate_send`; an agent that holds only one takes that one; a session that has already loaded one keeps it (so nothing makes it load the other beside it); otherwise a session that starts others takes `teammate` and every other session `teammate_send`. "Starts others" (`sessionStartsTeammates`) is a manager by role (`isManagerRole`, part A) or a chat no other session started (no `spawnedBy` and no `parentSessionKey`: the main chat, the operator's own chats, a cron or job chat). It reads the session row with `SessionStore.get` (`resolveDefaultSessionStorePath`), the read `getLoadedTools` uses, and any failure keeps `teammate`.
- **Where the choice is read:**
  - the reply route of every incoming team message (`teamChatReplyTool`, now given `toSessionKey`; the four guidance builders are unchanged);
  - a toolset that names both (`spareTeammateToolOfToolsets` in `tools/policy/teammate-tools.ts`, which asks for the choice lazily, only when the toolsets name both), in `tools_load` (`tools-load.ts`) and in `attachTools` (`search/hydrate/attach.runtime.ts`, which the start's `tools` hand-over and `pins` use). The spare is dropped only when the toolsets name both, the agent holds both, and the call does not name the spare by itself. An agent holding one loads that one by the gate as before, and one holding neither is told of both. Both callers pass the load ceiling they gate on, so the choice and the gate read one allowlist;
  - a shared chat's reminder (`buildA2aSharedChatReminder`, `a2a/conversation/hosted-turn.ts`): `teammate_send(to="<handle>", ...)` when the agent holds it (`teammateSendToolOfAgent`), else `teammate(action="send", ...)`. Read from the agent's policy alone, so every shared chat of one agent still carries the same bytes;
  - `job_run` and `run_start`'s next step (`teammateNextTool` in `tools/jobs/job-run.ts`): a send names the tool the session takes (`teammate_send` with `sessionKey` and `message` only); a start names `teammate`, the one tool that starts a chat, unless the agent holds the send-only form in its place (a coder), which is told to hand the start on. `run_start` now gets the caller's context (`core-tools-install.ts`).
- **`holdsTeammateSendInstead` is unchanged** and still true only for a policy that denies `teammate` and grants `teammate_send`. One consequence of the group change: an agent that denies `teammate` on its Tools tab now holds `teammate_send` in its place (the group grants it), where before the floor brought `teammate` back.
- **A known gap, documented in `teammate-tools.ts`:** `teammate_send` is on the runtime floor only for the held-in-place shape. An instance allowlist (global, provider or `tools.subagents.tools.allow`) that names `teammate` and not `teammate_send` would leave an agent that holds both with `teammate` alone in its runs while its reply route still names `teammate_send`. No default instance has one.
- **The Tools-tab question:** denying `teammate_send` on any agent brings `teammate` back (from the group, and through the floor for a coder, as before). An ordinary agent is never left with neither. Chosen so that an agent can always answer a teammate; no change was needed for it.
- `tools_load({ tools: ["teammate"] })` by a worker session loads it (the full options). Only a coder is refused, with "use teammate_send, which this agent holds in its place", as before.

## `teammate_send` takes `agentId` and `to`

`agents/tools/teammate-send-tool.ts`: the schema is `sessionKey`, `label`, `agentId`, `to`, `message`, `replyTo`. Exactly one target, or none at all inside a chat another instance started (no address means its starter, as for `teammate`). A local `agentId` is refused in teammate_send's own words ("agentId names an agent on a connected instance, and researcher is an agent here: name its session by sessionKey or label. To open a new chat with it, load teammate."); a remote one goes to `teammate`'s remote arm. `to` goes through as it is, and the hosted-peer arm decides as it does for `teammate` (pinned by a parity test). `agentId` and `to` carry `teammate`'s bounds (1 to 64 characters; the review found them missing). Size ceiling 700 to 1,160 characters (`teammate-send-tool.test.ts`). The catalogue row and the judge-facing summary name the two new targets.

## Text

- `nano-tool-list` line 19, Frank's wording: "`teammate_send`: message a teammate, or answer one. To start, stop or list teammates, load `teammate`."
- `job-worker`: `NO_REPLY` is never sent through `teammate_send`, and a worker asks its coordinator with `teammate_send` (task workers have `spawnedBy`, so they take it).
- `arc` toolset description: "(teammate, or teammate_send for a session that starts none)".
- `arc-worker`: the result goes up with `teammate_send` (or `teammate`, if that is the one it holds). `arc-common`: a message to a session is `teammate_send({ label, message })`; a manager and the main chat send with `teammate`. `arc-coding` already said `teammate_send`.

## Tests

`agents/team-chat/reply-tool.test.ts` (the rule, the receiver's row, the guidance a coder, a worker and a manager get, the shared-chat send), `tools/policy/tools-load.teammate-pair.test.ts` (the arc toolset into a worker session, a manager and a top-level chat of one agent; teammate by name for the full options), `tools/teammate-send-tool.test.ts` (agentId and to), `a2a/conversation/hosted-turn.test.ts`, `session-hand-over-apply.test.ts` and `pins-tool.store.test.ts` (a started session with no policy loads `teammate_send` from `arc`), `agent-profiles/coding-profile.test.ts` and `creation.test.ts`, `platform-tests/unit/agent-tool-allowlist-reader.test.ts` (in the worker group alone; a worker's Tools-tab deny of either leaves the other), `agent-created-with-profile.test.ts`, `agent-tool-reachability-inventory.test.ts` (its exception for `teammate_send` is gone: a group grants it now), the `tool-registry-advertised-list` and `tool-registry-catalogue` snapshots.

## Open

- Frank's line 19 says "To start, stop or list teammates, load `teammate`"; stopping and listing are `oc_subagents`. Kept in his words, as the brief asked; worth a word with him.
- In a hosted shared chat of an agent that holds both, the reply route reads the session (a hosted key has no `spawnedBy`, so it names `teammate`) while the reminder reads the agent (`teammate_send`). Both are loadable; only the wording differs.
- A worker session that loads a toolset naming `teammate` alone (`job-admin`, `sessions`) after `arc` carries both.

- `docs/technical/reference/tools.md` is generated and was not regenerated.
- The loop-stop text for a direct call without loading (`failure-loop-tracker.ts`) still says to ask the operator for `teammate` when a coder calls it repeatedly (unchanged from the first `teammate_send` note).
- Not verified live on dev-host.

## Curation follow-up

No quick corrections were made. Obvious related Engram files: an internal note (its "no tool group names `teammate_send`" and "TOOL_CONFIG_VERSION did not move" no longer hold), an internal note (the worker group's communication tools, version 20), an internal note (the reply route names the tool the session takes).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
