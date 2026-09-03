/**
 * A caller's words as an ordinary user turn.
 *
 * Operator ruling, 2026-09-03: a phone turn is an ordinary turn on
 * `/v1/chat/completions`, exactly as the browser call's utterance and a
 * Telegram sender's message are. The caller's identity travels the way every
 * other channel sender's does, in the untrusted-sender envelope
 * `buildInboundUserContextPrefix` builds (auto-reply/reply/inbound-meta.ts),
 * prefixed to the stored user message. The helper is used, never modified.
 *
 * Two things follow for free, which is the point of using the existing path:
 *
 *   - `chat-sanitize.ts` strips the envelope from every display surface and
 *     stamps the sender on the stored entry as `senderLabel`
 *     (`extractInboundSenderLabel` reads the block's `label`), so the UI reads
 *     a caller the same way it reads a Telegram sender;
 *   - the label itself is `resolveSenderLabel`'s, so a caller cannot invent
 *     one: the envelope is built here from the call's own metadata, and the
 *     caller's words sit after it as plain text.
 *
 * The name is "Caller" and the number is the remote party's, so the label
 * reads `Caller (+442079460123)`, and `Caller` alone when the number was
 * withheld.
 */
import { buildInboundUserContextPrefix } from "../../auto-reply/reply/inbound-meta.js";
import { resolveSenderLabel } from "../../channels/sender-label.js";

/** The sender name every phone caller wears. The number, when there is one, follows it. */
export const TELEPHONY_SENDER_NAME = "Caller";

export type TelephonyCallerTurn = {
  /** The run's message: the untrusted-sender envelope, then the caller's words. */
  body: string;
  /** The caller's words alone, as spoken. */
  words: string;
  /** What `chat-sanitize` will stamp on the stored entry, and what the UI shows. */
  senderLabel: string | null;
};

/**
 * One caller utterance as the turn that runs. `from` is the remote party's
 * number (`telephonyRemoteParty`); it is absent when the caller withheld it.
 */
export function buildCallerTurn(params: { words: string; from?: string }): TelephonyCallerTurn {
  const sender = { name: TELEPHONY_SENDER_NAME, ...(params.from ? { e164: params.from } : {}) };
  const envelope = buildInboundUserContextPrefix({
    SenderName: sender.name,
    ...(sender.e164 ? { SenderE164: sender.e164 } : {}),
  });
  return {
    body: [envelope, params.words].filter(Boolean).join("\n\n"),
    words: params.words,
    senderLabel: resolveSenderLabel(sender),
  };
}
