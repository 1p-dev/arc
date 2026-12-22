---
created: 2026-10-19
updated: 2026-11-11
---
# Progress notes belong to the web chat and never reach a channel

A progress note is a line that starts with `[*]`. Agents write one before tool work so the operator sees motion, and only the web chat draws it (its progress line under the reply, `ui/src/lib/progress-entries.ts`). Operator ruling, 2026-10-02: notes never reach Slack, Telegram or any other channel, and the channel skill tells the agent so. The agent writes notes on every turn and the runtime removes them before text leaves for a channel.

## Two layers

- **Skills tell the agent.** The rules ride the channel skills, which load with the surface each turn is read on (`resolveTurnSurface` in `runtime/src/routing/turn-surface.ts`); no nano skill carries them (Frank, 2026-11-10). `channel-webchat` holds the narration rules in full under "Progress notes": the acknowledgement note that opens an operator turn, a note before each call the person would care about, at most four calls in a row without one, private pre-flights left without a note. `channel-telegram`, `channel-whatsapp`, `channel-email`, `channel-slack`, `channel-discord`, `channel-signal` and `channel-msteams` each carry one line: narrate only in `[*]` progress notes, which Player One removes before the message goes to that channel while the web chat shows them on its progress line. A known channel with no skill of its own (iMessage, Matrix, Google Chat, Zalo) loads `channel-other`, which is that one line (the fallback is in `agents/prompt/skill-injections.ts`). `channel-voice` says a note never goes inside a say block (the voice-bot speaks only `[[e:say]]` text through `SayFilterProcessor`). `platform-tests/unit/progress-note-channel-skills.test.ts` holds every `runtime/assets/skills/channel-*` skill (bar webchat and remote-live-voice) to carrying the line, so a new channel skill must say it too. A turn that loads no channel skill carries no narration rule: a channel with no skill, and a helper's chat (`:subagent:`) no person has written in, which reads as nobody's surface.
- **The runtime strips them.** `runtime/src/infra/outbound/progress-notes.ts` has `channelShowsProgressNotes` (only `webchat`) and `withoutProgressNotes(payload, { arriving })`, which strips through the grammar owner `shared/text/progress-notes.ts` and answers null when nothing is left (a notes-only reply sends nothing, not an empty message). It is applied where text leaves for a channel, not per channel:
  - `auto-reply/reply/dispatch-from-config.ts`, the path every surface's inbound turn takes. The decision is the reply's channel (`shouldRouteToOriginating ? originatingChannel : currentSurface`). Tool, block and final payloads are stripped on entry, before TTS and before `routeReply`; `onPartialReply` is wrapped so draft previews (Telegram lanes, Slack and Discord draft edits, Feishu cards) never show one.
  - `infra/outbound/deliver.ts` `normalizePayloadsForChannelDelivery`: every other delivery (routed replies, followups, cron, heartbeats, announcements, the message tool's core path). Its target is never the web chat.
  - `infra/outbound/message-action-runner.ts` `handleSendAction`: the message tool's send, because Telegram, Slack and Discord deliver `send` themselves through `handleAction` and never reach `deliver.ts`. A notes-only message hits the existing "send requires text or media" error.
- **Drafts.** `stripProgressNoteLinesFromDraft` reads text still arriving as the UI does: a last line of only `[` or `[*` is a marker arriving and is held back, so it never flashes in a preview. A parity test pins this against the UI's `splitProgressNotes`.

## Gotchas

- Strip before TTS, not at the dispatcher: `maybeApplyTtsToPayload` runs before the dispatcher and would still synthesise the note into a voice reply on a channel with auto-TTS.
- Never let a notes-only payload reach the dispatcher as empty text. `normalizeReplyPayload` would skip it as `empty`, Telegram's `onSkip` counts that as a non-silent skip, and with nothing else delivered Telegram sends "No response generated. Please try again." Dropping it before the dispatcher behaves like `NO_REPLY`.
- Typing still runs on notes: the partial strip sits downstream of `handlePartialForTyping` in `agent-runner-execution.ts`, so a channel shows typing while the agent narrates.
- The transcript keeps every note (it is written from the run, and the delivery mirror `params.mirror.text` is untouched), so the web chat draws them when the chat is opened there. Only the A2A projection stripped notes before (`a2a/projection/public.ts`).
- Not stripped: ACP harness replies on the dispatcher path (`dispatch-acp-delivery.ts`; those harnesses run as separate processes and never get Player One's prompt, the channel skills included, and routed ACP replies still pass `deliver.ts`), and a note inside a say block on a voice call.

## Related

- an internal note, [[chat-rendering-and-audio]]
- Design record for the progress line: an internal plan
- Source record: [progress notes never reach channels](../../events/2026/10/2026-10-02-progress-notes-never-reach-channels.md)
