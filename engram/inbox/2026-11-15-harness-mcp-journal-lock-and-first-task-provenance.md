---
date: 2026-11-15
kind: decision
tags: [arc, harness, acp, mcp, player-one-mcp, journal, lock, provenance, inter_session, manager-tag, system-entry, sweeper]
topic: a coding harness journals and takes locks itself through the harness MCP, and its start's directive carries its manager's provenance
---

# A harness's first task is its manager's, and it journals and locks for itself (2026-11-15)

Arc lane for an internal plan, after roll 50 (`.local/arc-build/test-dev-host-54.md`).

## The start's directive carries the manager's provenance

- **Before:** `spawnAcpDirect` (`runtime/src/agents/acp-spawn.ts`) sent the first task to `agent` with no `inputProvenance`. The `agent` method classes an undeclared call from the runtime's own operator-write client as `external_user`, so the harness chat's first bubble was drawn as the operator's, `recordExternalUserActivity` marked the harness chat person-written, and the directive reached the harness untagged. The 2026-11-10 narration-cards note had left it undeclared on purpose only because an `:acp:` key was not a helper surface.
- **Now:** the first task carries `runtimeNoticeInputProvenance("sessions_spawn", requesterInternalKey)` stamped with the spawning turn's origin (`stampInputProvenanceOrigin`), as `subagent-spawn.ts`'s `firstTaskProvenance` does. The UI already draws an `inter_session` user row as a `TeamChatMessageCard` under the source session's name (`UserMessage.tsx`, via `message-converter.ts`'s `interSession`), so nothing changed there.
- **The tag:** in the ACP turn (`commands/agent.ts`), a message with no team-chat record whose provenance is `inter_session` from the harness's starter (`inputFromHarnessManager` in `acp/harness-manager.ts`, same starter as `manager_respond`) is sent as `[From your manager "<label>", ...]\n\n<text>`. That covers the directive and any other runtime path that stamps the manager's key (a steer, `sessions_send`). A runtime stop or reminder names no `sourceSessionKey`, so it is never tagged. `harnessManagerBrief` now says "this task included".

## `journal` and `lock` on the harness MCP

- `runtime/src/mcp-server/tools/session-arc.ts`: each runs the agent tool itself (`createJournalTool`, `createLockTool`) with the credential's session key, so the entry's identity (label, manager, role, divisions) and the lock's holder (session, agent, division) come from the harness's own row, exactly as any worker's. The MCP input schemas are the agent tools' TypeBox schemas converted with zod 4's `z.fromJSONSchema` (through `JSON.parse(JSON.stringify())` to drop TypeBox's symbol keys), so they cannot drift; a test pins that bounds (`exclusiveMinimum`, `maxLength`, enums) survive.
- `lock` is narrowed to `claim`, `release`, `status`. **Why no `wait`:** a queued claim is granted by a typed system entry through session input, and the `agent` command's ACP branch refuses any `inputSystemEntry` ("Live voice cannot start in an ACP coding session"), so a harness that queued would hold a lock nobody told it of. `break` is the operator's.
- **The same refusal hit lock time-out notices:** a harness's expired claim would have queued a notice that failed in its chat as a turn with the live-voice error. `locks/sweeper.ts` now drops a notice owed to an ACP session (`isAcpSessionKey`, `evt=lock-notice-dropped ... reason=harness`). The claim still ends on time for others.
- The standing re-check is shared (`tools/session-standing.ts`); `MCP_SESSION_TOOLS` moved to `tools/session-tools.ts`. Server instructions say what each tool is for (the "short skill" section 05 promised).
- Skills: `arc-coding` (the harness journals and locks itself, claims again rather than waits; checklist asks for the end in the journal), and `acp-router` and `machines` no longer give "a harness has no lock tool" as the reason the starter holds a machine seat.

## Gotchas

- `lock-tool.test.ts` was red on main since `db39d05b5a`: its `arc-team-store` mock lacked `writeArcTeam`, which `team-chat/start-harness.ts` reads at load through the tool registry the test imports. A mock of `arc-team-store` that any registry import can reach needs `importOriginal`.
- Typed system entries (lock wakes, timers, any `deliverSystemSessionInput`) do not reach a harness turn at all. Making the ACP branch take a non-voice system entry as a prompt, written as the system row, would give a harness `lock` `wait` and its time-out notice.

## Live check owed (next roll)

In the test project, from a manager in an approved arc: `teammate` start with `harness: "claude"`, a directive asking it to journal its start, claim lock `lc-test`, journal done, release it. The harness chat's first bubble is the manager's card, not the operator's; `journal({action:"read", scope:"tree"})` from the manager shows the harness's entries under its own session and division; `lock` status during the run shows it held by the harness session; and `mcp__player-one__journal` and `mcp__player-one__lock` are in Claude Code's tool list.
