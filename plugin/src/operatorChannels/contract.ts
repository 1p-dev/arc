/**
 * Operator channel return-path adapters.
 *
 * Per-channel module that knows how to route an inbound operator reply
 * back to its pending operator_requests row. Each adapter owns the
 * quirks of its platform (Telegram binding, email reply-to, SMS body
 * token, etc.) behind a common interface so the central plugin doesn't
 * have to special-case anything.
 *
 * See planning/operator-channel-return-paths/README.md for the full
 * design and rule order (token > binding > latest-pending > give up).
 */

import type { OperatorChannelTarget, OperatorRequest } from "../operatorChannel.js";

// ---------------------------------------------------------------------------
// Inbound event -- channel-agnostic shape the central router hands to
// each adapter. Adapters may also cast to their own richer shape via
// `raw` if they need channel-specific fields.
// ---------------------------------------------------------------------------

export interface OperatorChannelInboundEvent {
  /** Channel id ("telegram", "email", "sms", "in-app", ...). */
  channel: string;
  /** Message body text, if any. */
  content: string;
  /** Platform-native account id (which Telegram bot / email account). */
  accountId?: string;
  /** Platform-native conversation id (chat_id, jid, thread_id, ...). */
  conversationId?: string;
  /** Platform-native sender id (user_id, phone, email address). */
  senderId?: string;
  /** Platform-native message id, useful for quote-reply resolution. */
  messageId?: string;
  /** For quote-reply channels: the id of the message being replied to. */
  replyToMessageId?: string;
  /** True if the inbound is in a group / multi-person context. */
  isGroup?: boolean;
  /** Any platform-specific fields the adapter may need. */
  raw?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Match result
// ---------------------------------------------------------------------------

export type AdapterInboundMatch =
  | { matched: false }
  | {
      matched: true;
      requestId: string;
      answer: string;
      /**
       * Opaque channel-native identifier for whoever replied. Surfaces
       * on the answered row as `answeredFrom` so audit logs show which
       * operator target (when multiple are configured) replied.
       */
      senderRef?: string;
    };

// ---------------------------------------------------------------------------
// Terminal reasons passed to onCancel
// ---------------------------------------------------------------------------

export type AdapterCancelReason = "answered" | "cancelled" | "timed_out";

// ---------------------------------------------------------------------------
// The adapter contract
// ---------------------------------------------------------------------------

export interface OperatorChannelReturnAdapter {
  /**
   * Stable channel id -- must match the `channel` field in the operator
   * config and in outbound/inbound events. Examples: "telegram", "email",
   * "sms", "in-app".
   */
  readonly id: string;

  /**
   * True if the adapter can operate right now (creds configured, gateway
   * wiring ready, etc.). The central router consults this before calling
   * onInbound -- a disabled adapter returns `{matched: false}` without
   * even being asked.
   */
  enabled(): boolean;

  /**
   * Optional setup step called once per successful outbound send.
   *
   * Telegram / WhatsApp / Discord / Signal / Slack / iMessage / LINE /
   * Matrix use this to register a plugin-owned conversation binding so
   * future inbound on the conversation flows through inbound_claim.
   *
   * Email uses it to register a unique reply-to alias.
   *
   * SMS has no setup -- token in body is the binding.
   *
   * In-app has no setup -- UI reads the DB directly.
   *
   * Failures are logged but DO NOT fail the ask -- the prompt was already
   * delivered; the adapter is best-effort.
   */
  onOutbound?(params: {
    request: OperatorRequest;
    target: OperatorChannelTarget;
    /** Recommended TTL for the binding / alias. Adapter may ignore. */
    ttlMs?: number;
  }): Promise<void>;

  /**
   * Inbound matcher. Given a raw inbound event on this adapter's channel,
   * decide whether the event is a reply to one of OUR pending requests.
   *
   * Standard rule order (implement in the adapter as appropriate):
   *   1. Token match -- #OP-<token> in content
   *   2. Quote-reply / thread match -- replyToMessageId on our outbound
   *   3. Binding match -- pre-registered plugin conversation binding
   *   4. Latest-pending fallback -- exactly one pending on this
   *      channel+conversationId within a short window (default 1h)
   *   5. Give up -- return { matched: false }
   *
   * Adapters are free to skip rules that don't apply to their channel.
   */
  onInbound(event: OperatorChannelInboundEvent): Promise<AdapterInboundMatch>;

  /**
   * Cleanup step called when a request becomes terminal. Lets the adapter
   * unbind conversations, release aliases, etc. Called once per channel
   * the request was notified on. Safe to be a no-op.
   */
  onCancel?(params: {
    request: OperatorRequest;
    reason: AdapterCancelReason;
  }): Promise<void>;

  /**
   * Send a short confirmation back to the operator on the same channel
   * they replied from, so they know the reply was received and routed.
   * Called by the router immediately after a successful inbound match.
   * Best-effort -- the operator's flow is already advancing; the ack is
   * UX. Failures are logged, never thrown.
   */
  acknowledgeInbound?(params: {
    request: OperatorRequest;
    event: OperatorChannelInboundEvent;
  }): Promise<void>;
}
