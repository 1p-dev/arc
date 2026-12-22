> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A teammate's approval card goes to the operator's chat that started it (2026-10-02)

Lane `{apprbubble}` for orchestrator `{a80}`, on `lane/apprbubble` from `origin/lane/rc-284` (`913f14096`). Search terms: `resolveExecApprovalLeadChat`, `exec-approval-lead.ts`, `askSessionKey`, `askLeadChat`, `isTeamChatTarget`, "this run has nobody to ask", teammate approval, lead chat approval.

## The report

A teammate (Dev-host talking to General through `teammate action=start`) hit `exec denied: this command needs an interactive approval on host=gateway and this run has nobody to ask.` while the operator sat in Dev-host's chat. Operator's ask: raise the normal card in the lead chat instead, and let the answer run the teammate's command.

## Why it was refused

`teammate start` creates `agent:<target>:subagent:a2a-<id>` with `spawnedBy` = the starting chat (`createTeamChatSession`, `agents/team-chat/runtime-thread.ts`). Its turns enter through the agent RPC, and `commands/agent.ts` sets `attended: spawnedByKey ? undefined : true`, so every teammate turn is unattended. `processGatewayAllowlist` (`agents/bash-tools.exec-host-gateway.ts`) refuses an unattended run that would ask (`buildUnattendedApprovalRefusal`, `bash-tools.exec-host-shared.ts`).

## What was built

- `resolveExecApprovalLeadChat(operatorDeviceTurn)` in `runtime/src/agents/exec-approval-lead.ts` returns the chat to ask, or nothing. All must hold, and any store that throws answers nothing: the run's key is subagent-shaped and it has `spawnedBy`; no job owns it (`getJobIdForSession`); a team-chat thread targets it (`isTeamChatTarget`, new in `agents/team-chat/thread-store.ts`, indexed on `target_session_key`); its root (`resolveRootSessionKey`) is a chat the browser chat surface minted (`agent:<id>:aa:<id>`, `PASSTHROUGH_OPERATOR_SCOPE` in `agents/policy/system-agents.ts`), has no lead on its own row and was not started by a coding harness (`startedBy`); and `resolveOperatorDeviceDenial` finds nothing (hosted chat or its helpers, sandboxed agent, passed-on work from a stranger, phone caller or hosted turn).
- Why the web-chat key and not `ownerAuthority` (the first build used `ownerAuthority`; the adversarial review via `{a80}` caught it): the shared-token HTTP API (`openai-http.ts`, `openresponses-http.ts`) runs as the owner on `agent:<id>:openai:<uuid>`, `openai-user:<name>` and `openresponses...` keys, `deriveChatKind` reads those as "chat" (only the passthrough agent's keys are "api"), and `agents/command/session-store.ts` stamps `ownerAuthority` after any `senderIsOwner` run, so a teammate started from an API chat would have put its card in a chat nobody watches. `ownerAuthority` also fails the other way: `chat.send` stamps it only after the turn ends, so a brand-new dashboard chat's first turn, the one that starts the teammate, has none yet. The web-chat key is where the operator reads cards and where that chat's own turns already raise theirs; it excludes the main session (heartbeats, cron wakes, boot), cron, flow, webhook, API and channel chats by shape. Runtime-minted `aa:` chats (update walkthrough, onboarding, disk-pressure) are operator-facing and stay in; harness chats are out by `startedBy`.
- The exec tool passes it lazily as `askLeadChat` to the gateway host; it is asked only when a gate would ask and the run is unattended. With an answer, the card is registered with `askSessionKey` = that chat and without the teammate's turn source (so the surface is the lead's web chat and no channel forwarder or chat-button path is chosen from the teammate's channel). The pending result, the wait, the follow-up to the teammate's own chat and the Always write (`addAllowlistEntry(approvals.file, params.agentId, ...)`, the teammate's agent) are the ordinary attended path, unchanged.
- `exec.approval.request` takes `askSessionKey` (schema `gateway/protocol/schema/exec-approvals.ts`, payload `infra/exec-approvals.ts`). The requested and resolved transcript entries go to `askSessionKey || sessionKey`; `sessionKey` stays the teammate's for the node binding, forwarders and audit. Entries raised for another chat are always `cardOnly`, so the lead's model never reads the teammate's command. `askSessionKey` adds no capability: a caller could already name any `sessionKey`.
- The card needed no UI change: it names `data.agentId` (the teammate) and its command, and its Permissions link opens the teammate's tab.

## Deliberately not done

- Subagents (`sessions_spawn`), ACP children and job workers keep today's refusal: the operator asked about teammates, and job workers asking the operator's chat would bring back the 2026-09-07 card storm. Widening to subagents is dropping the `isTeamChatTarget` check; it needs an operator ruling.
- `host: "node"` (the paired computer) still refuses unattended runs (`bash-tools.exec-host-node.ts`); the report was host=gateway.
- A teammate started from the owner's Telegram (or other channel) chat, or from the main session, keeps the refusal: only a web-chat root is asked.
- An API client holding the shared token can name any session key in its header, a web-chat one included; that chat is then a dashboard chat it drives, and is treated as one.
- The lead's card shows requested and resolved; the run's completion follow-up goes only to the teammate's chat.

## Tests

- `runtime/src/agents/bash-tools.exec.approval-id.test.ts`: "asks the operator's chat that started a teammate, and keeps Always for the teammate's agent" (fails on the old gate with the refusal) and "asks no lead chat for a run that can answer, or a command no gate asks about".
- `runtime/src/gateway/server-methods/exec-approval.lead-chat.test.ts`: entries in the lead chat, `cardOnly`, request keeps the teammate's `sessionKey` (fails on the old schema: "unexpected property 'askSessionKey'").
- `runtime/src/agents/exec-approval-lead.test.ts`: the decider's table with the real thread store, the real root walk and the real device decider: a first-turn dashboard chat with no owner stamp (asked), a nested teammate, and owner-stamped API chats (`openai:`, `openai-user:`, `openresponses:`), the main session, cron, webhook and channel roots, a harness chat, a hosted chat (both `a2a:` and an `aa:` key marked hosted), chain and row `passed-on`, a sandboxed teammate, a subagent, a job worker, a root that is itself a helper and an unreadable store (all not asked). Eight of these fail on the `ownerAuthority` version.
- Existing approval suites, `team-chat/runtime.test.ts`, `operator-devices.test.ts` and `plugin-graph-budget.test.ts` pass (18 files).
- Not verified live on dev-host.

## Skills

`delegate` (what the lead agent does when a helper needs an approval) and `player-one-ui` (approval cards).

## Current retrieval

- an internal note
- an internal note
