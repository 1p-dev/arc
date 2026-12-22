# A coding harness as a worker in the arc tree: teammate start with harness, and a stop that cuts its turn

Built on 2026-11-15 for an internal plan (phase 4 of Arc's build order), on top of the 4.0.25 harness work (`manager_respond`, cancel and send, harness chats under their starter).

## What a manager can do now

- **Start:** `teammate({ action: "start", harness: "claude" | "codex" | ..., cwd: "<worktree>", label, title, message })`. The code is `runtime/src/agents/team-chat/start-harness.ts`, branched from `runtime/src/agents/tools/teammate-tool.ts` before the team-chat runtime is reached. It calls `spawnAcpDirect` (`runtime/src/agents/acp-spawn.ts`) with `inTree: true`: mode `session`, a persistent chat under its starter, never bound to the starter's channel thread and never delivering to it (a manager woken from Telegram would otherwise have had its harness's answers sent to Telegram, since `resolveAcpSpawnBootstrapDeliveryPlan` delivers inline for session mode whenever the requester has a channel and a `to`). The arc place (arcTeam, role, worker by default) is written by `afterCreate`, inside the spawn's rollback, before the first turn.
- **Who may:** a turn from inside the installation (`isTurnFromInside`, the pins rule), from a session that may call `sessions_spawn`: its agent's allowlist holds `oc_sessions_spawn` (null allowlist means no policy) and, for a subagent key, the subagent policy (the depth loop guard) allows `sessions_spawn`. The Sonnet review found the second half missing in the first cut: a leaf subagent keeps `teammate` while losing `sessions_spawn`.
- **Refused beside harness:** agentId, skills, tools, auto, effort, pinnedFiles, pinnedText, compaction, team, among, sessionKey, a manager role; cwd is required.
- **Model:** a model named for a harness is a pin on it, so it goes through the teammate start's own gate, `startOutsideRouting` (`runtime/src/agents/tools/teammate-outside-routing.ts`, built the same day by the cron-and-arc-start lane: inside an approved arc the manager's handed-down brief counts as being told, through `resolveAgentModelChoice` with `instruction: "pins"`, and a told start holds one grant while it runs), and then the pin writer's own check, `resolveAgentNotRoutablePinRefusal`, decides (`takeHarnessModel` in `start-harness.ts`). The first cut had its own copy of the gate; reusing the wrapper is what "don't write a second check" meant. The yes is spent before the spawn (`spendAgentNotRoutablePinGrant`), so two parallel starts cannot share one (the review's finding), and a failed spawn costs it. The model rides `AcpInitializeSessionInput.model` into the session's runtime options, so `/acp model`'s slot carries it and the advertised-model notice applies.
- **Hear from it:** `manager_respond` (4.0.25) and the parent relay of its last message, both unchanged.
- **Prompt again:** `teammate` send by label, unchanged; a message mid-turn cuts the turn and is sent at once (4.0.25).
- **Stop:** `oc_subagents` kill, a branch stop, a halt and `worker_cancel` now cut a harness's running turn: `killSubagentRun` calls `cancelGatewayHarnessTurn` (`gateway/session-run-stop.ts`), which the gateway registers as `AcpSessionManager.cancelTurnForStop` (`server.impl.ts`), so `subagent-control.ts` did not gain an import of the ACP manager. The harness keeps its session and is halted like any session; the halt lifts on its manager's next message through the generic lifecycle-start lift in `server-chat.ts`. `skippedAcp`, `cascadeSkippedAcp`, `harnessSkipped` and the "skipped" kill status are gone.
- **The run view** (`buildSpawnedSessionRunView`) reads a harness whose row has `acp.state === "running"` as active, since a harness has no embedded run. `killSubagentRun` asks the harness cut before its ended check, because the row's state can trail the turn.

## Gotchas

- A harness's turn never shows in `isEmbeddedPiRunActive`; a test that seeds embedded runs for every row must leave the harness out, or the old skip tests pass for the wrong reason.
- `teammate_send` hard-codes `action: "send"` and filters unknown keys, so `harness` cannot reach the start branch through it.

## Not built (see the task file)

The harness MCP's `journal` and `lock` tools, Fold's tools for a harness (its own task), the harness's finer states in the tree, a running harness across a gateway restart, and the live check on dev-host.
