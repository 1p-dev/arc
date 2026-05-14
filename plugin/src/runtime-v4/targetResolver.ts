// Target resolution for ask_human / notify_human.
//
// Translates the flow-author-facing AskHumanTarget shape into a concrete
// (channel, address, mediator session) tuple that the runtime can act
// on. SURFACE.md § 7 + CONTACTS.md § 3 define the rules.
//
// **v1 scope.** Only Pattern A is wired (inject into an existing
// session). The two persistent-conversation paths are:
//
//   1. `kind:"session"` — the caller knows the sessionKey directly.
//      Most useful for flows that fire ask_human from within an active
//      operator conversation (the session that produced the trigger).
//
//   2. `kind:"channel"` — the caller knows the channel + recipient
//      address. We look up the OpenClaw conversation binding to find
//      the bound session. Hit → Pattern A. Miss → return an error so
//      the artifact branches; auto-mint (Pattern B/C) lands once
//      Contacts is online.
//
// `kind:"operator"` and `kind:"contact"` both depend on the contacts
// directory (CONTACTS.md). Until that ships they return a clear
// "not_yet_implemented" error so the artifact can branch deterministically.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type {
  ConversationRef,
  SessionBindingRecord,
} from "openclaw/plugin-sdk/conversation-runtime";
import { resolveConversationBindingRecord } from "openclaw/plugin-sdk/conversation-runtime";
import type { AskHumanTarget, ResolvedTarget } from "./types.js";

// ---------------------------------------------------------------------------
// Public result type
// ---------------------------------------------------------------------------

export type ResolvedAskTarget = {
  /** The resolved physical destination (channel, address, etc.). */
  resolved: ResolvedTarget;
  /** Session that will act as the mediator for this ask. */
  mediatorSessionKey: string;
  /**
   * Which mediator pattern was selected. v1 only emits "A".
   * Patterns B/C land with auto-mint + spawn-fresh in a later layer.
   */
  pattern: "A";
};

export type TargetResolutionError = {
  ok: false;
  code:
    | "not_yet_implemented"
    | "no_session_for_channel"
    | "missing_field"
    | "invalid_target";
  message: string;
};

export type TargetResolutionOk = { ok: true } & ResolvedAskTarget;

export type TargetResolutionResult = TargetResolutionOk | TargetResolutionError;

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

export async function resolveAskTarget(
  _api: OpenClawPluginApi,
  target: AskHumanTarget,
): Promise<TargetResolutionResult> {
  switch (target.kind) {
    case "session":
      return resolveSession(target);
    case "channel":
      return resolveChannel(target);
    case "operator":
      return notYetImplemented(
        "Target kind 'operator' requires the contacts directory (CONTACTS.md). "
          + "Until that lands, pass {kind:'session'} (with the operator's sessionKey) or "
          + "{kind:'channel', channel, to} for a destination you know already has an active session.",
      );
    case "contact":
      return notYetImplemented(
        "Target kind 'contact' requires the contacts directory (CONTACTS.md), not yet wired. "
          + "Pass {kind:'channel'} or {kind:'session'} as a workaround.",
      );
    default:
      return {
        ok: false,
        code: "invalid_target",
        message: `Unknown target kind: ${(target as { kind?: unknown }).kind}`,
      };
  }
}

// ---------------------------------------------------------------------------
// kind: "session"
// ---------------------------------------------------------------------------

function resolveSession(target: AskHumanTarget & { kind: "session" }): TargetResolutionResult {
  const sessionKey = target.sessionKey?.trim();
  if (!sessionKey) {
    return missing("target.sessionKey is required when kind='session'");
  }
  // We can't infer channel/address from a sessionKey alone (it's an
  // opaque routing handle). Carry minimal resolved info; the mediator
  // can still channel_send because OpenClaw's outbound binding is keyed
  // on the session, not the address grammar.
  return {
    ok: true,
    pattern: "A",
    mediatorSessionKey: sessionKey,
    resolved: {
      channel: "session", // pseudo-channel marker; v4 dispatcher doesn't need a real channel here
      address: sessionKey,
    },
  };
}

// ---------------------------------------------------------------------------
// kind: "channel"
// ---------------------------------------------------------------------------

function resolveChannel(target: AskHumanTarget & { kind: "channel" }): TargetResolutionResult {
  const channel = target.channel?.trim();
  const to = target.to?.trim();
  const account = target.account?.trim();
  if (!channel) return missing("target.channel is required when kind='channel'");
  if (!to) return missing("target.to is required when kind='channel'");

  // Build a ConversationRef the OpenClaw resolver understands. accountId
  // is required on the type but the resolver accepts empty string when
  // the channel doesn't multiplex multiple accounts.
  const ref: ConversationRef = {
    channel,
    accountId: account ?? "",
    conversationId: to,
  };
  let binding: SessionBindingRecord | null = null;
  try {
    binding = resolveConversationBindingRecord(ref);
  } catch {
    binding = null;
  }

  if (!binding || binding.status !== "active") {
    return {
      ok: false,
      code: "no_session_for_channel",
      message:
        `No active session bound to ${channel}:${to}${account ? ` (account=${account})` : ""}. ` +
        "Pattern A requires an existing host session for the destination. "
        + "Auto-mint (Pattern B/C) is gated on the contacts directory + upstream channel work — "
        + "for now, target a destination that already has a live session.",
    };
  }

  return {
    ok: true,
    pattern: "A",
    mediatorSessionKey: binding.targetSessionKey,
    resolved: {
      channel,
      accountId: account || undefined,
      address: to,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function missing(message: string): TargetResolutionResult {
  return { ok: false, code: "missing_field", message };
}

function notYetImplemented(message: string): TargetResolutionResult {
  return { ok: false, code: "not_yet_implemented", message };
}
