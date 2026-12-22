# The `compaction` tool: an agent reads and changes its own or a lower session's compaction settings

**Date:** 2026-11-13. Plan: an internal plan, task 5.2 (section 07, decisions in `decisions/2026-nov/07-agents.md`, both left as recommended by Frank).

## What was built

- **The tool** is `compaction` (`runtime/src/agents/tools/compaction-tool.ts`), in `TOOLS_ANY_ACTIVE`, in no toolset, never force-loaded or hinted (`TOOL_CONFIG_VERSION` 22 to 23). `action: "read" | "set" | "clear"`, `target` (a session key or label, omitted for the caller's own session), the three fields of the one shape (`compactionSettingsFields()` in `compaction-settings-param.ts`, shared with 5.3's creation parameter), and `fields` for `clear` (omitted clears all three, which is `compaction: null` on the patch). Replaced the same day by six flat fields, after models sent the untyped `trigger` as JSON text: `2026-11-13-compaction-tool-flat-fields-and-its-guide.md`.
- **Read** is `sessions.compaction.get` through `callGateway`, answered as `{ status, action, sessionKey, ...CompactionSettingsRead }`. **Set and clear** write `sessions.patch { key, compaction, initiatedBy: "agent" }`, then read. The target session gets the usual "Compaction settings changed by the agent: ..." system event.
- **Reach** (`compaction-tool-target.ts`): own session, or a session below at any depth. The name goes through `resolveDescendantSubagentTarget` (the oc_subagents kill and steer resolver) and the key is then proved by `isSessionAncestor` on the stored links. A leaf sub-agent (`controlScope !== "children"`, from `resolveSubagentController`) may act only on itself. An ACP key (`isAcpSessionKey`) is refused. Not found and outside the tree give the same sentence, so there is no oracle for sessions outside the tree.
- **Turns** (`agents/tools/inside-turn.ts`, `readInsideTurnRefusal`): the pins rule, extracted so pins and compaction read one implementation. `reach` for a sandboxed session, a remote peer's turn, an a2a chat or a tool with no run facts (`resolveSubagentReach`); `outside` for a channel contact, a hook or cron run or an HTTP API app (`isTurnFromInside`). Both refuse every action, the read included.
- **The skill line** is in `config-agents` (the compaction section of the agents' configuration skill), which used to tell agents to call `sessions.patch` directly. Moved the same day into a skill of its own, `compaction-settings`, the tool's guide.

## What was not obvious

- **An out-of-range value over RPC never reaches the applier.** `sessions.patch` validates its params against the protocol schema first (`assertValidParams`), so an RPC with `trigger: { percent: 0 }` answers `invalid sessions.patch params: ...` in ajv's wording. The tool checks the value with `applyCompactionSettingsPatch` before it calls the gateway, as 5.3's parameter does, so the agent gets the writer's own sentence ("invalid compaction.trigger (use ...)").
- **`sessions.patch` creates a row for a key it does not know.** That is how a spawn makes its child. The tool can only patch its own run's key or a key the stored links prove below it, so it never creates a session, but anything else that calls the writer with a key from a model must prove the key first.
- **A store-only test has an empty chat catalogue,** so label matching (which reads the catalogue's listing) cannot be exercised there; exact keys take the stored-link path. Labels are covered by oc_subagents' resolver tests.
- The gateway handlers can be driven in a tool test without a server: call `sessionsHandlers["sessions.patch"]` with a context of `loadGatewayModelCatalog`, `getSessionEventSubscriberConnIds` (an empty set) and `broadcastToConnIds`, and rethrow a refusal as an error with `gatewayCode`, which is what `callGateway` does.

## Live check owed (5.9)

On the dev host, in a chat from inside the installation: `tools_load({ tools: ["compaction"] })`, then `compaction({ action: "set", trigger: { percent: 50 } })`. The row's `compaction` is `{ trigger: { percent: 50 } }`, the next turn carries "Compaction settings changed by the agent", the read shows `effective.source.trigger: "session"`, and the chat settings modal shows 50%. A manager sets `idle: { enabled: true }` on a worker it started: the worker's row has it and the worker's next turn is told. Log lines: `evt=compaction-settings-changed` with `caller`, `session`, `action` and `fields`; a refusal is `evt=compaction-settings-refused` with `reason` (`reach`, `outside`, `leaf`, `not_below`, `ambiguous`, `harness`). A Telegram contact's turn asking for it gets `status: "forbidden"`.

Related: `2026-11-13-compaction-settings-at-creation-and-the-stored-last-turn.md`, `2026-11-13-compaction-settings-read-and-report-facts.md`, an internal note.
