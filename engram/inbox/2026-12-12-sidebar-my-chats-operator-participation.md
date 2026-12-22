# Sidebar My chats default and per-operator participation (T-1212)

`session_operator_last` in `1p.db` (`runtime/src/player-one-db/session-operator-last-schema.ts`) stores `(operator_id, session_key, last_at, project_id, agent_id)` so the sidebar's new default **My chats** mode (`participated: true` on `sidebar.chats.list`) sorts each signed-in person's chats by when that person last wrote in them, across all projects and all agents or narrowed to any project and/or agent.

## Why `lastExternalUserAt` was not reused directly

`session_index.lastExternalUserAt` is written by non-owner paths (`a2a/conversation/local-chat.ts`, `voice/telephony/chat.ts`, `sharing/chat.ts`, and `agent`/`chat.send` turns without an owner check) and missed real operator turns in fast-voice (`voice/realtime-transcript.ts`) and owner inbound channel DMs (`auto-reply/reply/get-reply-run.ts`). Keeping `lastExternalUserAt` for its existing consumers (`operator-engagement.ts`, `builder-hook.ts`, `passthrough-reaper.ts`, `never-run-chat.ts`) and tracking human participation in `session_operator_last` avoids breaking those invariants while giving per-person isolation via `connectionUser(client)` (`runtime/src/gateway/connection-user.ts`).

## Operator identity, `__owner__` fallback adoption, and writer gates

`runtime/src/sidebar/operator-participation.ts` resolves each WS connection to `connectionUser(client).id` (excluding `role === "software"`). Software callers resolve to `null` on both write and read paths (`resolveSidebarOperatorId`), so `sidebar.chats.list`, `session_index.get`, and `session_index.mark_all_read` return an empty view / `null` / `0` instead of reading `__owner__`.

Pre-auth or non-WS owner writes fall back to `PRIMARY_OWNER_META_KEY` or `__owner__`. Automatic claim and one-time atomic adoption of `__owner__` rows (`ensurePrimaryOwnerAdoptedForClient`, executed through `runPlayerOneDbWrite`, never synchronously inside a bare read) are restricted to `user.isSeedUser === true` or a sole `role === "admin"` in the auth roster. On a multi-admin install without a seed user, neither admin auto-claims `__owner__`, preventing a co-admin who opens the sidebar first from taking the owner's history.

Each ingress path calls an exported pure gate predicate in `operator-participation.ts`:
- `chat.send` (`shouldRecordChatSendParticipation`): `external_user` + `turnOwnerAuthority.source === "connection"`.
- `agent` (`shouldRecordAgentParticipation`): `external_user` + `ownerAuthority.source === "connection"` only (`owner-turn` queued hosted-chat dispatches are excluded because `chat.appendMessage` already recorded the writer's identity).
- `chat.appendMessage` (`shouldRecordHostedChatAppendParticipation`): `hostedOwner`, non-software, and either an authenticated human `connectionUser` or `role === "operator"` with `operator.admin`.
- Inbound external channels in `get-reply-run.ts` (`shouldRecordInboundChannelParticipation`): `senderIsOwner === true`, `ownerAuthoritySource === "connection"`, non-internal channel excluding `email`, `gmail`, `telephony`, `phone`, and excluding `inter_session`/`internal_system`/`remote_peer`. Note: configuring `ownerAllowFrom: ["*"]` treats every channel contact as owner (config-driven), and CLI admin callers (`1p agent` / `gateway call agent`) inherit CLI owner authority.
- Fast-voice (`shouldRecordFastVoiceParticipation`): `role === "user"`, `transport !== "telephony"`, `startedByOrigin === "operator"`.

## Indexes, triggers, fail-closed backfill, and `/` new-chat scope

Four scope indexes on `session_operator_last` (`(operator_id, last_at DESC, session_key)`, `(operator_id, project_id, last_at DESC, session_key)`, `(operator_id, agent_id, last_at DESC, session_key)`, `(operator_id, project_id, agent_id, last_at DESC, session_key)`) plus `idx_session_operator_last_session_key` let `sidebar.chats.list` serve all four scopes via covering index scans with zero temp b-tree (`runtime/src/sidebar/store.query-plans.test.ts`). Triggers on `session_index` keep `project_id` and `agent_id` synchronized on project moves and clean up on delete.

`runtime/src/sidebar/operator-participation-backfill.ts` is strictly fail-closed:
- Boot seed (`seedOperatorParticipationFromIndex`) admits only exact 4-segment `agent:<agentId>:aa:<chatId>` webchat keys, excluding `:voice:`, `:dashboard:`, `:email:`, `:openai*`, `:main`, channels, automation, and CLI probes.
- Async resumable, skippable (`PLAYER_ONE_SKIP_OPERATOR_BACKFILL=1`), 50-row batched transcript catch-up admits explicit `provenance: { kind: "external_user", origin: "operator" }` (excluding `:email:`), pre-origin/pre-provenance lines only on exact `:aa:` keys without untrusted-sender envelopes, and `remoteLiveVoice.speaker === "operator"` lines only when the transcript's `call-started` (`role = 'system'`) record confirms a non-telephony transport (failing closed on `:voice:` keys without one).

In the UI, app-wide `ProjectContext`, route guards (`ui/src/lib/project-routes.ts`), `/` new-chat semantics, and non-visual write guards (`AgentRuntimeProvider`, `ChatModelContext`, `VoiceOrb`) remain unchanged on concrete projects. Only the sidebar list's project axis (`ui/src/lib/sidebar-project-scope.ts`) defaults to `"all"` across all projects until the operator explicitly selects a concrete project in `ProjectSelector`.
