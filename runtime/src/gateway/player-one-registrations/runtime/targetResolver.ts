// Target resolution for ask_human / notify_human.
//
// Pure decision function: takes the flow-author-facing AskHumanTarget
// + options and returns the dispatch decision askHuman should act on.
// No side effects (no DB writes, no subagent spawns) — those happen
// in askHuman after this resolves.
//
// Two outcomes:
//
//   - **pattern: "A"** — there's an active session bound to the
//     destination. mediatorSessionKey is set; askHuman just creates
//     the pending_asks row and (for kind:"channel") optionally sends
//     the greeting.
//
//   - **pattern: "spawn_fresh"** — there's no live session to inject
//     into, but spawning a fresh mediator subagent will satisfy the
//     ask. askHuman calls spawnFreshMediator() to mint the session,
//     then creates pending_asks with the returned mediatorSessionKey.
//
// Errors only when the target itself is malformed (missing fields,
// unknown contact id, etc.) — "no live session" is no longer an
// error because spawn-fresh always works.
//
// SURFACE.md § 7 + CONTACTS.md § 3.

import { resolveConversationBindingRecord } from "../../../bindings/records.js";
import { getContact, getPrimaryContact } from "../../../flowdown/runtime/contacts.js";
import type { AskHumanTarget, Contact, ContactChannel, ResolvedTarget } from "../../../flowdown/runtime/types.js";
import type { ConversationRef, SessionBindingRecord } from "../../../infra/outbound/session-binding-service.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";

// ---------------------------------------------------------------------------
// Public result type
// ---------------------------------------------------------------------------

export type PatternAResolved = {
  pattern: "A";
  /** Pre-existing session that will act as the mediator. */
  mediatorSessionKey: string;
  /** The resolved physical destination — channel, address, accountId etc. */
  resolved: ResolvedTarget;
};

export type SpawnFreshResolved = {
  pattern: "spawn_fresh";
  /**
   * The destination metadata, if known (e.g. for a contact whose
   * preferred channel row has no active session). Used by askHuman as
   * context the spawned subagent might want; absent for kind:"session"
   * targets that didn't supply channel info.
   */
  resolved?: ResolvedTarget;
  /** Diagnostic note explaining why spawn-fresh was chosen. */
  reason: string;
};

export type ResolvedAskTarget = PatternAResolved | SpawnFreshResolved;

export type TargetResolutionError = {
  ok: false;
  code: "missing_field" | "invalid_target";
  message: string;
};

export type TargetResolutionOk = { ok: true } & ResolvedAskTarget;

export type TargetResolutionResult = TargetResolutionOk | TargetResolutionError;

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

export interface ResolveAskTargetOptions {
  /** Workspace whose contacts directory is consulted for operator/contact lookups (legacy; prefer listId). */
  workspaceId?: string;
  /** Contact list whose directory is consulted. Defaults to MAIN_LIST_ID when both this and workspaceId are absent. */
  listId?: string;
  /** Urgency string (defaults to "normal") used to pick among channel rows. */
  urgency?: string;
}

export async function resolveAskTarget(
  _api: PlayerOnePluginApi,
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
        message: `Unknown target kind: ${textFromUnknown((target as { kind?: unknown }).kind)}`,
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
  // can still channel_send because Player One's outbound binding is keyed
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
  if (!channel) {
    return missing("target.channel is required when kind='channel'");
  }
  if (!to) {
    return missing("target.to is required when kind='channel'");
  }

  const resolvedDestination: ResolvedTarget = {
    channel,
    accountId: account || undefined,
    address: to,
  };

  // Build a ConversationRef the Player One resolver understands. accountId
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

  if (binding && binding.status === "active") {
    return {
      ok: true,
      pattern: "A",
      mediatorSessionKey: binding.targetSessionKey,
      resolved: resolvedDestination,
    };
  }

  // No live session → spawn a fresh mediator. The spawned subagent
  // can use channel_send to reach this destination if it decides to
  // involve a human; if not, it'll just call complete_ask from the
  // schema + brief context.
  return {
    ok: true,
    pattern: "spawn_fresh",
    resolved: resolvedDestination,
    reason: `No active session bound to ${channel}:${to}${account ? ` (account=${account})` : ""}; spawning fresh mediator.`,
  };
}

// ---------------------------------------------------------------------------
// kind: "operator" / "contact"
//
// Both flow through the contacts directory. We pick the highest-priority
// channel row that accepts the ask's urgency (empty urgencies array =
// accepts any), then try to resolve to an existing session via the
// Player One conversation binding. Hit → Pattern A. Miss → flag as
// `no_session_for_channel`; auto-mint lands once notifyVia delivery is
// wired up.
// ---------------------------------------------------------------------------

function resolveOperator(options: ResolveAskTargetOptions): TargetResolutionResult {
  // listId scopes the lookup; falls back to the seeded MAIN_LIST_ID
  // when omitted. workspaceId on options is accepted-and-ignored for
  // back-compat (workspace scoping removed from contacts 2026-05-17).
  const operator = getPrimaryContact({ listId: options.listId }, "operator");
  if (!operator) {
    const scope = options.listId ? `list ${options.listId}` : "the main list";
    return {
      ok: true,
      pattern: "spawn_fresh",
      reason: `No primary operator contact for ${scope}; spawning fresh mediator with no destination context.`,
    };
  }
  return resolveContactToTarget(operator, options);
}

function resolveContact(
  target: AskHumanTarget & { kind: "contact" },
  options: ResolveAskTargetOptions,
): TargetResolutionResult {
  const id = target.id?.trim();
  if (!id) {
    return missing("target.id is required when kind='contact'");
  }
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

function resolveContactToTarget(contact: Contact, options: ResolveAskTargetOptions): TargetResolutionResult {
  const urgency = (options.urgency ?? "normal").toLowerCase();
  // Keep the legacy per-row urgency + priority filter until N-07 replaces
  // contact routing with contact modes (Round 2 contract §6). Self-registered
  // marker rows (`in-app`, `push`) have no conversation binding and are skipped.
  const eligible = contact.channels
    .filter((row) => !row.selfRegistered && (row.urgencies.length === 0 || row.urgencies.includes(urgency)))
    .toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  // Walk the eligible rows in priority order, preferring the first one with an
  // active session. If we exhaust the list without a hit, fall through to
  // spawn-fresh — carrying the highest-priority eligible row's destination as
  // context.
  for (const row of eligible) {
    const probe = tryResolveChannelRow(row, contact);
    if (probe) {
      return { ok: true, ...probe };
    }
  }

  // No live session for any eligible row → spawn-fresh, with the
  // highest-priority eligible row's destination as context (so the spawned
  // subagent knows where it could reach this person if it decides to). If no
  // row is eligible at all, spawn-fresh with no resolved destination — the
  // subagent works from goal+schema alone.
  const fallback = eligible[0];
  return {
    ok: true,
    pattern: "spawn_fresh",
    resolved: fallback
      ? {
          channel: fallback.channel,
          accountId: fallback.account ?? undefined,
          address: fallback.address,
          displayName: contact.displayName,
          contactKind: contact.kind,
          contactId: contact.id,
        }
      : undefined,
    reason: fallback
      ? `Contact ${contact.id} (${contact.displayName}) has no active session on any eligible channel; spawning fresh mediator with ${fallback.channel}:${fallback.address} as preferred destination.`
      : `Contact ${contact.id} (${contact.displayName}) has no channel row accepting urgency='${urgency}'; spawning fresh mediator with no destination.`,
  };
}

function tryResolveChannelRow(row: ContactChannel, contact: Contact): PatternAResolved | null {
  // Auto-mint rows (address="new") never resolve to Pattern A — they
  // exist precisely to indicate "this contact wants a fresh session
  // per ask". Skip them in the Pattern A walk; the fallthrough at
  // the end of resolveContactToTarget will spawn-fresh.
  if (row.address === "new") {
    return null;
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
    return null;
  }
  return {
    pattern: "A",
    mediatorSessionKey: binding.targetSessionKey,
    resolved: {
      channel: row.channel,
      accountId: row.account ?? undefined,
      address: row.address,
      displayName: contact.displayName,
      contactKind: contact.kind,
      contactId: contact.id,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function missing(message: string): TargetResolutionResult {
  return { ok: false, code: "missing_field", message };
}
