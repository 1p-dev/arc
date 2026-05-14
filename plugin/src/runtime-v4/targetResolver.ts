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
import { getContact, getPrimaryContact } from "./contacts.js";
import type {
  AskHumanTarget,
  Contact,
  ContactChannel,
  ResolvedTarget,
} from "./types.js";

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

export interface ResolveAskTargetOptions {
  /** Workspace whose contacts directory is consulted for operator/contact lookups. */
  workspaceId?: string;
  /** Urgency string (defaults to "normal") used to pick among channel rows. */
  urgency?: string;
}

export async function resolveAskTarget(
  _api: OpenClawPluginApi,
  target: AskHumanTarget,
  options: ResolveAskTargetOptions = {},
): Promise<TargetResolutionResult> {
  switch (target.kind) {
    case "session":
      return resolveSession(target);
    case "channel":
      return resolveChannel(target);
    case "operator":
      return resolveOperator(options);
    case "contact":
      return resolveContact(target, options);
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
// kind: "operator" / "contact"
//
// Both flow through the contacts directory. We pick the highest-priority
// channel row that accepts the ask's urgency (empty urgencies array =
// accepts any), then try to resolve to an existing session via the
// OpenClaw conversation binding. Hit → Pattern A. Miss → flag as
// `no_session_for_channel`; auto-mint lands once notifyVia delivery is
// wired up.
// ---------------------------------------------------------------------------

function resolveOperator(options: ResolveAskTargetOptions): TargetResolutionResult {
  if (!options.workspaceId) {
    return missing("target.kind='operator' requires workspaceId on the call (auto-supplied for artifacts; missing here)");
  }
  const operator = getPrimaryContact(options.workspaceId, "operator");
  if (!operator) {
    return {
      ok: false,
      code: "not_yet_implemented",
      message:
        `No primary operator contact exists for workspace ${options.workspaceId}. ` +
        "Add one via the contacts UI / tools before flows can target the operator generically.",
    };
  }
  return resolveContactToTarget(operator, options);
}

function resolveContact(
  target: AskHumanTarget & { kind: "contact" },
  options: ResolveAskTargetOptions,
): TargetResolutionResult {
  const id = target.id?.trim();
  if (!id) return missing("target.id is required when kind='contact'");
  const contact = getContact(id);
  if (!contact) {
    return {
      ok: false,
      code: "invalid_target",
      message: `Contact ${id} not found in the directory.`,
    };
  }
  return resolveContactToTarget(contact, options);
}

function resolveContactToTarget(
  contact: Contact,
  options: ResolveAskTargetOptions,
): TargetResolutionResult {
  const urgency = (options.urgency ?? "normal").toLowerCase();
  const eligible = contact.channels
    .filter((row) => row.urgencies.length === 0 || row.urgencies.includes(urgency))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  if (eligible.length === 0) {
    return {
      ok: false,
      code: "no_session_for_channel",
      message:
        `Contact ${contact.id} (${contact.displayName}) has no channel row accepting urgency='${urgency}'. ` +
        "Add a channel row whose `urgencies` is empty or includes this urgency, then retry.",
    };
  }

  // Walk the eligible rows in priority order, preferring the first
  // one with an active session. This means a low-priority "always
  // available" row (e.g. email) is a Pattern A win even if Telegram
  // is configured but silent.
  let lastReason: string | null = null;
  for (const row of eligible) {
    const probe = tryResolveChannelRow(row, contact);
    if (probe.ok) return probe;
    lastReason = probe.message;
  }

  return {
    ok: false,
    code: "no_session_for_channel",
    message: lastReason
      ?? `None of the eligible channel rows for ${contact.displayName} have an active session.`,
  };
}

function tryResolveChannelRow(row: ContactChannel, contact: Contact): TargetResolutionResult {
  // Auto-mint rows (address="new") can't resolve to Pattern A —
  // they're definitionally a spawn-fresh path. Returning a clear
  // "not yet implemented" makes flows fail loudly until Pattern B/C
  // ships.
  if (row.address === "new") {
    return {
      ok: false,
      code: "not_yet_implemented",
      message:
        `Contact ${contact.id} routes via auto-mint channel ${row.channel}. ` +
        "Pattern B/C (spawn-fresh-mediator) is not yet wired — pin the contact to a persistent channel for now.",
    };
  }

  const ref: ConversationRef = {
    channel: row.channel,
    accountId: row.account ?? "",
    conversationId: row.address,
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
        `Contact ${contact.id} prefers ${row.channel}:${row.address}, but no active session is bound. ` +
        "Open a conversation with the contact (or wire auto-mint) and try again.",
    };
  }
  return {
    ok: true,
    pattern: "A",
    mediatorSessionKey: binding.targetSessionKey,
    resolved: {
      channel: row.channel,
      accountId: row.account ?? undefined,
      address: row.address,
      displayName: contact.displayName,
      contactKind: contact.kind,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function missing(message: string): TargetResolutionResult {
  return { ok: false, code: "missing_field", message };
}
