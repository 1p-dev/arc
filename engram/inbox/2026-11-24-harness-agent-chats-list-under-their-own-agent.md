---
date: 2026-11-24
kind: decision
tags: [sidebar, agent-scope, harness-agents, acp, session_index, rootKey, harnessMode, agentScopeCondition, claude, codex]
topic: a harness chat lists under the agent its key names, not under the agent whose chat started it; replaces D-d1e4a96b9ac9's listing rule
---

# A harness chat lists under its own agent (2026-11-24)

Replaces one part of D-d1e4a96b9ac9 (2026-11-13, the Arc coordinator's default, never answered by the operator): "A persistent harness chat appears in the main (Lead) list under the session that started it". The rest of that decision stands: a persistent harness chat is a chat with a badge, a one-shot task is a helper, and a reply to a teammate is a threaded team-chat message. The "Under which agent" paragraph of an internal note describes the replaced rule.

## Symptom

With the sidebar's agent picker on the main agent, the Today section listed Claude Code chats (keys `agent:arc-coder:acp:<uuid>`, with the harness badge). They were chats of the coding agent `arc-coder`, started by the main agent's chat and later moved under a manager. The operator expected each chat under its own agent, the one in its key (2026-11-24, 07:45).

## Cause

`agentScopeCondition` (`runtime/src/chat-catalog/agent-scope.ts`), the one owner of an agent's scope for `session_index.list` and `sidebar.chats.list`, took a harness chat (`harnessMode` set, `depth > 0`) into the Lead and All views of the agent whose chat started it (`rootKey LIKE 'agent:<agent>:%'`). It was written on 2026-11-13 on the premise that `claude` and `codex` are "not agents the sidebar can select". Harness agents (2026-11-19 to 21) made that false: `arc-coder` is an agent, and `claude` and `codex` are seeded agents (`agent-harness/seed.ts`). A harness agent's chat matched twice, by `agentId` under its own agent and by `rootKey` under its starter's. A move under a manager changes the lead, not the team root, so it stayed under its starter.

## Decision and fix

Each chat lists under the agent its key names. The `rootKey` clause is gone from Lead and All, for `agent:arc-coder:acp:*` and for `agent:claude:acp:*` and `agent:codex:acp:*` alike (the operator's expectation, 2026-11-24, relayed by the UI manager; the runtime manager agreed). The Helpers view keeps its `rootKey` clause, since it is the team a chat started: a one-shot harness task is still a helper of the chat that started it, and the team tree is not touched. The UI is unchanged, since the filter is the gateway's. Pinned by `session-index.agent-scope.test.ts` and `sidebar/store.test.ts`.

What a person sees change: the main agent's Lead and All lists no longer hold the harness chats its chats started. They are under Claude Code, Codex or the harness agent. An open team still draws them under the chat that started it, and the sidebar draws a stand-in row for a root that is not in the picked agent's list (`sidebarTeamAnchor`), so they stay reachable from both ends. The same scope feeds every `session_index.list` read that names an agent (the session-index repair tool is one), which now sees each harness chat once, under its own agent.
