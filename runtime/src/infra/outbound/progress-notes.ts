/**
 * A progress note never leaves through a channel.
 *
 * A line an agent starts with `[*]` is a progress note
 * (`shared/text/progress-notes.ts` owns the grammar, the channel skills teach
 * it). The web chat draws it on its progress line, under the reply. No other
 * surface has one, so on Slack, Telegram, WhatsApp, email or any other channel
 * the note would arrive as a stray line in the middle of the message. The agent
 * writes its notes on every turn, wherever the turn came from, so the web chat
 * shows a channel-started turn's progress too (operator ruling, 2026-10-02);
 * this is what keeps them off the channel.
 *
 * It is applied where text leaves for a channel, never per channel:
 * - `auto-reply/reply/dispatch-from-config.ts`, the one path every surface's
 *   inbound turn takes: the turn's replies, before TTS can speak a note, and
 *   every draft streamed before them, so a note never flashes in a preview;
 * - `infra/outbound/deliver.ts`: every other delivery to a channel (a reply
 *   routed to another channel, the message tool's core path, cron, heartbeats,
 *   announcements), none of which can be the web chat;
 * - `infra/outbound/message-action-runner.ts`: the message tool's send, which
 *   a channel plugin may deliver itself without passing `deliver.ts`.
 *
 * Text that is spoken rather than sent is stripped where it is spoken, by the
 * Discord extension's voice channel and the voice-call extension's phone
 * replies, through the plugin SDK's text runtime. A reply that leaves for
 * another installation is stripped by `a2a/projection/public.ts`.
 *
 * The transcript keeps every note. It is written from the run, not from what a
 * channel was sent, so the web chat still shows them when the chat is opened
 * there.
 */

import type { ReplyPayload } from "../../auto-reply/types.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { stripProgressNoteLines, stripProgressNoteLinesFromDraft } from "../../shared/text/progress-notes.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";

/** Only the web chat draws progress notes. */
export function channelShowsProgressNotes(channel: string | null | undefined): boolean {
  return channel === INTERNAL_MESSAGE_CHANNEL;
}

/**
 * The payload as a channel may receive it, or null when nothing would be left
 * to send: a reply that was only notes sends nothing rather than an empty
 * message. The same object when it holds no note.
 *
 * `arriving` is for a draft preview, text still streaming: a half-arrived
 * marker on the last line goes too (`stripProgressNoteLinesFromDraft`).
 */
export function withoutProgressNotes(payload: ReplyPayload, opts?: { arriving?: boolean }): ReplyPayload | null {
  if (typeof payload.text !== "string") {
    return payload;
  }
  const text = opts?.arriving ? stripProgressNoteLinesFromDraft(payload.text) : stripProgressNoteLines(payload.text);
  if (text === payload.text) {
    return payload;
  }
  const visible = { ...payload, text };
  return hasReplyPayloadContent(visible, { trimText: true }) ? visible : null;
}
