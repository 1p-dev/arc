> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Progress notes never reach a channel (2026-10-02)

Lane `{notes}` for orchestrator `{a80}`, on `lane/notes`. Operator report: in Slack the operator saw "[*] I'll check what you're saying yes to before acting." A `[*]` line is a progress note, which only the web chat draws (on its progress line under the reply, `ui/src/lib/progress-entries.ts`). Operator: notes must never reach Slack, Telegram or any other channel, and "the channel skill should inform the agent".

## Why it happened

- `nano-narration` (force-loaded on every turn of every active agent, `NANO_BASELINE` in `runtime/src/agents/prompt-config/config.ts`) said "On the web UI put the sentence on its own line starting with `[*]` ... Elsewhere, the plain sentence." The agent had no way to tell which it was in, and a chat used on the web and then on a channel shows it `[*]` lines in its own history.
- Slack has no channel skill. `agents/prompt/skill-injections.ts` force-loads `channel-${gatewayChannel}`, and only `channel-telegram`, `channel-whatsapp`, `channel-email` (plus `channel-webchat` and the voice pair) exist, so Slack, Discord, Signal, Matrix, Teams and the rest load nothing and the miss is silent. `nano-narration` is the only skill guaranteed to reach them.
- Nothing in the runtime removed notes from channel deliveries. Only the A2A projection did (`a2a/projection/public.ts`).

## What was built

- **Skills.** `nano-narration` now says the marker belongs to the web chat alone, that you are there when `channel-webchat` is loaded this turn, and that every other channel gets no `[*]` line even when earlier turns of the chat used them. `channel-telegram`, `channel-whatsapp` and `channel-email` say it again; `channel-voice` says a note never goes inside a say block. `platform-tests/unit/progress-note-channel-skills.test.ts` holds every `runtime/assets/skills/channel-*` skill (bar webchat and remote-live-voice) to carrying the rule, so a new channel skill must say it too.
- **Runtime net, `runtime/src/infra/outbound/progress-notes.ts`.** `channelShowsProgressNotes` (only `webchat`) and `withoutProgressNotes(payload, { arriving })`, which strips through the grammar owner `shared/text/progress-notes.ts` and answers null when nothing is left (a notes-only reply sends nothing, not an empty message). Applied where text leaves for a channel, not per channel:
  - `auto-reply/reply/dispatch-from-config.ts`, the path every surface's inbound turn takes (channels that skip `dispatchInboundMessage` still call `dispatchReplyFromConfig`). The decision is the reply's channel (`shouldRouteToOriginating ? originatingChannel : currentSurface`). Tool, block and final payloads are stripped on entry, before TTS (so a voice note never speaks a note) and before `routeReply`; `onPartialReply` is wrapped so draft previews (Telegram lanes, Slack and Discord draft edits, Feishu cards) never show one.
  - `infra/outbound/deliver.ts` `normalizePayloadsForChannelDelivery`: every other delivery (routed replies, followups, cron, heartbeats, announcements, the message tool's core path). Its target is never the web chat (`DeliverableMessageChannel` excludes it).
  - `infra/outbound/message-action-runner.ts` `handleSendAction`: the message tool's send, because Telegram, Slack and Discord plugins deliver `send` themselves through `handleAction` and never reach `deliver.ts`. A notes-only message hits the existing "send requires text or media" error.
- **Drafts.** `stripProgressNoteLinesFromDraft` reads text still arriving as the ui does: a last line of only `[` or `[*` is a marker arriving and is held back, so it never flashes in a preview and vanishes at the next edit. The parity test now pins this against the ui's `splitProgressNotes`.

## Gotchas

- **Strip before TTS, not at the dispatcher.** Wrapping the `ReplyDispatcher` looked like the single point, but `maybeApplyTtsToPayload` runs before the dispatcher and would still synthesise the note into a voice reply on a channel with auto-TTS.
- **Do not let a notes-only payload reach the dispatcher as empty text.** `normalizeReplyPayload` would skip it as `empty`, Telegram's `onSkip` counts that as a non-silent skip, and with nothing else delivered Telegram sends "No response generated. Please try again." Dropping it before the dispatcher behaves like `NO_REPLY`.
- **Typing still runs on notes.** The partial strip sits downstream of `handlePartialForTyping` in `agent-runner-execution.ts`, so a channel shows typing while the agent narrates, which is the point of a note.
- The transcript keeps every note: it is written from the run, and the delivery mirror (`params.mirror.text`) is untouched, so the web chat still draws them when the chat is opened there.

## Not done

- ACP harness replies (`dispatch-acp-delivery.ts`) are not stripped on the dispatcher path; those agents do not carry `nano-narration`. Routed ACP replies still pass `deliver.ts`.
- No `channel-slack`, `channel-discord` or `channel-signal` skill was written; `nano-narration` carries the rule there. Whether those channels should get their own skill is an operator decision.
- On a voice call the voice-bot speaks only `[[e:say]]` text (`SayFilterProcessor`), so a note there is spoken only if it sits inside a say block. Covered by the `channel-voice` line, not by the runtime.

## Current retrieval

- [progress notes and channels](../../../concepts/projects/progress-notes-and-channels.md)
- an internal note
