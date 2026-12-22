# Sidekick mode change writes one system entry into the sessions that used that computer

Date: 2026-09-06
Area: runtime gateway, Sidekick, typed system entries
Plan: an internal plan, "What the agent may do here" (operator ruling 2026-09-06)

## What shipped

A Sidekick computer that changes mode now tells the conversations that were driving it, instead of leaving them to find out from a refusal.

- `runtime/src/infra/node-usage.ts` (new) -- a last-used stamp per computer and session. In-memory, held on `globalThis` through `resolveGlobalSingleton` for the reason `node-shell-runs.ts` is (the plugin loader can evaluate a module twice), pruned to a 30 minute window, capped at 200 sessions per computer and 100 computers. `recordNodeUse` drops a call with no session key rather than recording it under a synthetic one: an internal or CLI-driven invoke is not a chat.
- `runtime/src/agents/bash-tools.exec-host-node-shell.ts` -- stamps the use just before the `shell.run` invoke. Other `node.invoke` callers (the nodes tool, and the Observe/Control verbs once they are tracked) need the same one-line call; `nodes-tool.ts` was owned by another lane on 2026-09-06 and was left alone.
- `runtime/src/gateway/sidekick-mode-entry.ts` (new) -- `announceSidekickModeChange` writes `Sidekick on <computer> switched to <Mode>` (plus `; shell sessions closed` when the computer closed any) into every session that used that computer inside the window. Type `sidekick-mode-changed`, `rollupKey` `sidekick-mode:<nodeId>`, `modelContextLimit: 1`.
- `runtime/src/gateway/server-node-events.ts` -- the `sidekick.mode.changed` case calls it after it updates the registry caps.
- `runtime/src/infra/sidekick-node-prompt.ts` -- `sidekickComputerName` / `sidekickComputerNameForNodeId` are now the one place a computer is named to the model, so the entry and the standing line cannot disagree.

## Decisions worth keeping

**Passive, not a turn.** `appendSystemEntry`, never `deliverSystemSessionInput`. A person flipping the tray menu is not asking the agent for anything; the entry is context for the next turn, not a reason to start one. That also keeps it out of `ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES`, which only classifies turn-starting types.

**The registry decides whether anything changed, not the companion.** `updateNodeCaps` is the one place that sees the capability list before and after, so the previous mode is read inside that callback. An event reporting the mode the computer is already in writes nothing, which is what makes a companion re-sending its state on reconnect harmless. The payload's own `previousMode` is the fallback for a node the registry does not have.

**Keyed at one, so the model sees only the current mode.** A session that watches a computer go Observe, Control, Off over an afternoon keeps all three entries in its transcript and shows the model the last one.

## Incidental finding

`runtime/src/infra/sidekick-node-prompt.ts` was committed with two NUL bytes in it (inside the two template strings of the `buildSidekickNodeContext` sort comparator), which is why `git diff` rendered that file as binary. Almost certainly a heredoc write from an earlier agent. The edit above removed both lines, so the file is text again. Worth checking other recently written files the same way: `wc -c` against `tr -d '\000' | wc -c`, since `grep -c $'\x00'` in bash matches an empty pattern and silently reports every line.
