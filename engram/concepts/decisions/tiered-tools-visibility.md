---
created: 2026-05-11
updated: 2026-12-30
---
# Tiered Tools Visibility

API tool schemas are tiered like skills. Force-loaded tools ship full schemas every turn, hinted tools render as a compact prompt table, and discoverable tools are found through `tools_search` and loaded with `tools_load`.

## Architecture

- The outer gate remains persistent permission in `agent-groups.ts`.
- The inner gate decides which allowed tools expose schemas on a specific turn: the decision is `runtime/src/agents/tools/policy/visibility.ts` and the per-agent ceiling it filters by is `allowlist.ts` beside it; `turn-visibility.ts` beside them gathers the per-turn inputs (the `tools` phase of the prompt builder's `before_prompt_build` hook hands them over as `toolVisibilityInputs`) and calls the decider.
- The runtime has a two-phase `before_prompt_build` hook: an early tools phase for per-turn tool filters, and the existing context phase for prompt context.
- Session promotions are keyed by `sessionKey`.
- Toolsets let agents promote a related group by name.

## Kernel

Every active agent keeps the discovery kernel force-loaded: `context_search`, `skills_search`, `skills_load`, `tools_search`, and `tools_load`, plus file tools and role-specific essentials.

## Owner-only tool gate

On top of the visibility tiers sits an owner-only gate. `applyOwnerOnlyToolPolicy` (`runtime/src/agents/tool-policy.ts`) strips high-authority tools from any run whose `senderIsOwner` is false. A tool declares itself owner-only with its own `ownerOnly: true` flag (`webhook-tool.ts`, `connections-tool.ts`, plus gateway/cron/nodes/channel-pairing, and plugin tools such as `fold_indexing` and `oc_vault_manage`). The question "is this NAME owner-only" has one owner, `runtime/src/agents/tools/policy/owner-only.ts`: a static seed of the seven names the gateway itself declares (`whatsapp_login, cron, gateway, nodes, connections, channel_pairing, webhook`) plus every name a tool declares with the flag, learned where the flag is read (the dispatch gate above and the boot probe `recordPluginTool` in the tool catalogue), held on `resolveGlobalSingleton` so the plugin loader's second graph shares it. Names match after `normalizeToolName` strips the `oc_` prefix (so `oc_cron`->`cron`, `oc_nodes`->`nodes`). `tools_load` (the gateway's `agents/tools/policy/tools-load.ts`, registered by the plugin), the not-found classifier (`not-found.ts`) and the alias-target check all read that set directly; the tool catalogue carries no owner-only flag of its own. When it fires you see the `tiered-tools-visibility: ... stripped for non-owner sender` log line, and the loaded-but-not-dispatchable tools return "Tool not found".

On a model with `compat.supportsDeferredToolUniverse`, an inside non-owner turn in the operator's own local chat keeps the agent's policy-permitted owner-only tools declared in `deferredToolDefs` as refusing stubs (`wrapOwnerOnlyToolRefusal` throwing `PlatformRefusalError` with `code: "owner_only"`) so the deferred list and any earlier `tool_reference` blocks stay byte-identical across turns. The stubs never enter `runTools`, `effectiveTools`, `allowedToolNames`, `loadableToolNames`, `sessionLoaded`, or live attach; outside turns, trusted-contact relays, sandboxed agents, group/contact chats, voice, guests, apps, and hosted chats keep the stripped non-owner request.

### Owner authority is a property of the session, not the caller (fixed 2026-08-08)

Owner authority used to be derived purely from the calling client. `resolveSenderIsOwnerFromClient` in `runtime/src/gateway/server-methods/agent.ts` read `operator.admin` scope off the client, with one narrow Sentry escape hatch. The plugin's synthetic client (`createSyntheticOperatorClient` in `runtime/src/gateway/server-plugins.ts`) is `role: "operator"` but only carries `WRITE_SCOPE`, so every platform-initiated re-entry into a session (job-completion callbacks, needs-input prompts, announce turns) resolved `senderIsOwner === false` and had the owner-only tools stripped mid-conversation. This flapped the tool set on `main`'s own operator chat (`agent:main:aa:<uuid>`): `oc_cron` present when the operator typed, gone one turn later on a job callback, while force-loaded `nano-follow-through` kept demanding a scheduled state check. Surfaced on a customer tenant as an agent asking Player One to build a "platform-managed deployment executor" that the platform already provided in full. See an internal note (section "owner authority lost on platform initiated turns") for the full incident.

The fix (option (A) from the 2026-07-01 open decision, generalised from spawn chains to session authority):

- A gateway-computed `ownerAuthority?: boolean` on `SessionEntry` (`runtime/src/config/sessions/types.ts`, line ~98). Sticky-true once an admin-scoped client has driven a turn in that session; deliberately absent from the `sessions.patch` protocol schema so a client cannot set it over RPC.
- The stamp lives in the one post-run store write every ingress path shares: `updateSessionStoreAfterAgentRun` in `runtime/src/agents/command/session-store.ts`, `next.ownerAuthority = true` guarded by `params.senderIsOwner === true` (parity fix 2026-08-09, commit 8f4a4b857, so `/v1/chat/completions` and the openresponses route stamp too). Non-owner runs, including scoped external `ek_` key runs (`senderIsOwner: false`), neither set nor clear it.
- Inheritance stays in the RPC handler only (`agent.ts`, ~line 859): a run inherits the session's `ownerAuthority` when `!clientSenderIsOwner && entry.ownerAuthority === true && inputProvenance.kind !== "external_user"`. It did NOT move with the stamp: the RPC handler is the only ingress that reliably tags every human/external caller `external_user`, so absent provenance there means platform-internal. The HTTP routes set no provenance, so inheriting there would hand owner-only tooling to scoped external requests. The boundary is documented at both sites.

Security property: a non-owner reaching an owner session carries `external_user` provenance and stays on its own authority, so it never inherits owner powers. This is why (A) did not need "is `main` reachable by non-owners?" answered first. Option (B), making `main` always owner-equivalent, was not taken.

Tests: `runtime/src/gateway/server-methods/agent.test.ts` covers stamping on an admin turn, inheritance on a WRITE-scope platform re-entry, refusal for external-user provenance, and no inheritance for a session that never ran as owner. Verified live on dev-host (`0.3.133-dev`): a `/v1/chat/completions` turn stamped `ownerAuthority=1`; pre-fix `openai:*` rows stayed unstamped.

## Lessons

- Empty hinted means empty. Do not auto-fill hinted with every non-force tool; it bloats the prompt.
- The compact `## Available Toolsets` table is the right surface for "what can I pull in".
- Role defaults must infer role from agent id; otherwise Forge-named workers lose lifecycle tools.
- A force-loaded behavioural rule and a tool gate can contradict each other. `nano-follow-through` demanded a scheduled mechanism every turn while the owner-only gate removed the only tool (`oc_cron`) that provides one. Rules that mandate a capability need the capability guaranteed on the turns they apply to.
- Owner authority was a property of the caller when it needed to be a property of the session. Platform-internal work re-enters sessions constantly, and a per-caller check flaps the tool set mid-conversation.
- When an agent asks the platform to build something the platform already has, suspect a capability-discovery or capability-stripping bug, not a feature request. Check what the tool policy did to that run before believing the narrative.

## History

- 2026-05-11: Tiered tools visibility shipped and main API tools dropped from roughly 94 schemas to 14 in live verification.
- 2026-05-11: `tools_promote` renamed to `tools_load`; `skills_promote` folded into `skills_load({ persistent: true })`.
- 2026-08-08: Owner-only tools vanished on platform-initiated turns. Closed the 2026-07-01 open decision with option (A) via session-scoped `ownerAuthority` on `SessionEntry` (commit 2b5bf62b9). See an internal note.
- 2026-08-09: Parity fix moving the `ownerAuthority` stamp into `updateSessionStoreAfterAgentRun` so the HTTP ingress paths stamp too; inheritance deliberately kept in the RPC handler (commit 8f4a4b857).

## Static reachability inventory

A self-invalidating test compares registrations, recursively expanded role policies, toolset advertising and deferred native discovery. `chat_info` is loadable by ordinary trusted active roles; approved run inventory, owner-only webhook and dynamic-tool inspection have explicit homes. UI-only and deprecated compatibility handlers remain classified exceptions, while unresolved Flowdown surfaces and conditional `apply_patch` remain documented follow-ups. See an internal note.
