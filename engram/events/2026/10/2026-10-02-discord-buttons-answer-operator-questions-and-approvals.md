> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Discord buttons answer operator questions and exec approvals (lane/discord, 2026-10-02)

Search terms: `payload-send.ts`, `sendDiscordPayload`, `resolveDiscordPayloadComponents`, `discordOutbound`, `discordPlugin.outbound.sendPayload`, `operatorTargetAddress`, `isConfiguredOperatorChannelTarget`, `discordPress`, `pressFeedback`, `hasCoreInteractiveHandler`, `plugins/interactive-core.ts`, `resolveRuntimeOwnedCustomId`, `handleRuntimeOwnedDiscordButton`, `withoutComponents`, `IsComponentsV2`, components v2, `occomp:cid=`, component registry 30 minutes, `user:<id>`, bare Discord id reads as a channel, `channel-discord`, `channel-signal`.

The Slack lane's findings (#904, lane/b904) checked on Discord. Discord is not configured on any test instance: code and tests only, nothing verified live.

## What was wrong

- **No buttons.** The Discord channel plugin's outbound (`extensions/discord/src/channel.ts`, what the gateway's `deliverOutboundPayloads` loads) had no `sendPayload`, so a payload with `interactive` or `channelData.discord.components` went out as its text alone. `discordOutbound` (`outbound-adapter.ts`), which drew them, was reached only by tests. Same shape as Slack's. The message tool's own send (`actions/handle-action.ts` -> `runtime.messaging.ts sendMessage`) already put the text above the buttons (as the component spec's text).
- **The operator was never reached.** The operator channel's Discord field is `user_id` (Alerts page, "Discord user ID"), sent bare. `normalizeDiscordOutboundTarget` turns a bare numeric id into `channel:<id>`, so the alert went to a channel that does not exist (by reading; not seen live), and its session copy would have been `discord:channel:<id>`, apart from the DM session `agent:main:discord:default:direct:<id>`. The operator's DM arrives as conversation `user:<id>` (`hooks/message-hook-mappers.ts deriveConversationId`), which never matched the configured bare id, so neither a typed answer nor a press counted.
- **Presses.** No runtime handler for `discord:opr` / `discord:exa`; a press fell through to an inbound (`dispatchDiscordComponentEvent`, `PressedMessageId` set) whose conversation never matched. Discord component buttons were also keys into an in-memory registry (`components-registry.ts`, 30-minute TTL, consumed on press, lost on restart), so a press on an operator question (open 24 h) said "This component has expired."
- **Settling.** Every message with buttons from `buildDiscordComponentMessage` is components v2 (a Container). v2 messages take no `content`: carbon's `serializePayload` throws and Discord refuses it. So `respond.clearComponents({ text })` (content + no components) could not settle a pressed v2 message.

## Fix (four commits on lane/discord)

- `extensions/discord/src/payload-send.ts` is the one owner of a payload with components: text above as a text display, first media with the components, further media as messages of their own; null for a payload with nothing to draw, which the caller sends as text and media. The plugin's `outbound.base.sendPayload` and `discordOutbound.sendPayload` both use it.
- `operatorTargetAddress(channel, target)` in `channels/operator/registry.ts` owns the address a target is reached at (first address field, as before; a bare-digit Discord `user_id` becomes `user:<id>`). Used by the outbound sender in `setup.ts`, the delivery record's fallback and `isConfiguredOperatorChannelTarget` (which now also accepts the address form). Slack and LINE are untouched: Slack's inbound DM is the bare `U…` id, and LINE does not read `user:`.
- `setup.ts` registers runtime-owned `discord` handlers for `opr` and `exa` through the shared `pressOperatorChoice` / `pressExecApprovalChoice`. `discordPress`: conversation as Discord names it (`user:<id>` DM, else `channel:<id>`), notice as an ephemeral `followUp` (the dispatcher acknowledges before the handler runs, and `reply` after acknowledge edits `@original`), settle via `clearComponents({ text })`.
- Durable buttons: a button whose value has a runtime-owned handler (`hasCoreInteractiveHandler`, new light module `plugins/interactive-core.ts`, exported through `player-one/plugin-sdk/interactive-runtime`) gets the value itself as its custom id (opr <= 71 chars, exa <= 81, Discord allows 100) and no registry entry. Carbon routes the unknown key `opr`/`exa` to the wildcard `DiscordComponentButton`, which hands it to `handleRuntimeOwnedDiscordButton` (DM allowlist and guild-member gates, then `dispatchPluginDiscordInteractiveEvent`).
- `clearComponents` on a v2 message (`interaction.message.flags & IsComponentsV2`) redraws the text as a lone text display.
- Skills `channel-discord` and `channel-signal` (the prompt builder asks for `channel-<name>`), with the `[*]` progress-line rule worded for lane/notes' `progress-note-channel-skills.test.ts`.

## Gotchas

- **`player-one/plugin-sdk/plugin-runtime` from Discord extension code closes a cycle**: plugin-runtime -> `plugins/commands.ts` -> `channels/plugins/target-parsing.ts` -> `extensions/discord/api.js`. Importing it from `components.ts` (or statically from `monitor.test.ts`) made the monitor test's `vi.mock("player-one/plugin-sdk/plugin-runtime")` stop applying to `agent-components.ts`: eight dispatch tests failed with the real dispatcher. Hence the light `interactive-core.ts`, and the tests import `registerCoreInteractiveHandler` from `src/plugins/interactive.js` directly.
- The vault seam budget grew by that one module (3540 -> 3541, noted in `budgets/vault.json`).
- heavy.sh refuses whole-project `pnpm tsgo`; use `npx oxlint --type-aware --type-check <files>`.

## Open

- **Settling from elsewhere** (answered in the app, another channel, expiry): the gateway's `editChannelMessage` goes through Discord's `edit` action, which PATCHes `content` (refused on a v2 message) and, for an operator delivery, is addressed to `user:<id>`, which `resolveDiscordChannelId` rejects (it needs the DM channel id). So the message keeps live buttons; a later press gets the ephemeral mark and redraws it. Fix would be a v2-aware edit (fetch flags, redraw components) and DM-channel resolution in the edit action, not done blind.
- `channels.discord.agentComponents.enabled: false` drops the wildcard button, so no press works at all, yet the message tool still advertises `interactive`, so Player One still sends buttons there.

## Item 4 (msfix)

Discord queues no per-message "Discord DM from <name>: ..." system event; its `enqueueSystemEvent` calls are reactions (`listeners.ts`), Discord system messages such as pins (`message-handler.preflight.ts`) and the legacy agent button/select classes (`agent-components.ts`). Those ride msfix's generic typed `system-events` entry. Signal queues only reactions. Feishu builds a "DM from" label but only logs it.

## Current retrieval

- [channel buttons and presses](../../../concepts/projects/channel-buttons-and-presses.md)
- [operator channel](../../../concepts/projects/operator-channel.md)
