/**
 * Who may ask the sharing service to act (D8, security review finding 6).
 *
 * Widening (a share made, a document added or turned on, an expiry extended,
 * a link asked, Always on) accepts a person's own connection or an approved
 * decision card. Narrowing (rotate, end, remove, leave, a lowering update,
 * Always off) also accepts a non-person operator connection and the share
 * chat's own agent. Answering a join request is a person's alone. Anything
 * else fails closed with `authority_refused` before a row is read for writing.
 */

import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import type { ShareAuthority, ShareKind, ShareRefusal } from "./types.js";

export type AuthorityCheck = { ok: true } | ShareRefusal;

const ALLOWED: AuthorityCheck = { ok: true };

function refused(message: string): ShareRefusal {
  return { ok: false, code: "authority_refused", message };
}

function isPerson(authority: ShareAuthority): boolean {
  return authority.kind === "operator" && authority.connection.personDriven === true;
}

/** A person's connection or an approved decision. */
export function requireWidening(authority: ShareAuthority): AuthorityCheck {
  if (isPerson(authority)) {
    return ALLOWED;
  }
  if (authority.kind === "decision" && typeof authority.requestId === "string" && authority.requestId.length > 0) {
    return ALLOWED;
  }
  return refused("Only the operator, or an approved request, can widen a share.");
}

/**
 * Any operator connection, an approved decision, or the agent of the chat the
 * share is bound to (its own `local_session_key`), never another chat's agent.
 * An `agent`-kind share (a public link) has no chat, so the `main` agent or the
 * agent it publishes narrows it from any of their chats (coordinator, 2026-10-26:
 * the published agent is sandboxed and holds no share tool, so the agent that
 * can call the tool is main); a share of another kind is never narrowed by
 * agent id alone.
 */
export function requireNarrowing(
  authority: ShareAuthority,
  share: { localSessionKey: string | null; askedFromSessionKey?: string | null; kind?: ShareKind; agentId?: string },
): AuthorityCheck {
  if (authority.kind === "operator") {
    return ALLOWED;
  }
  if (authority.kind === "decision" && authority.requestId.length > 0) {
    return ALLOWED;
  }
  if (
    authority.kind === "agent" &&
    authority.sessionKey.length > 0 &&
    (authority.sessionKey === share.localSessionKey || authority.sessionKey === share.askedFromSessionKey)
  ) {
    return ALLOWED;
  }
  if (
    authority.kind === "agent" &&
    share.kind === "agent" &&
    authority.agentId.length > 0 &&
    (authority.agentId === DEFAULT_AGENT_ID || authority.agentId === share.agentId)
  ) {
    return ALLOWED;
  }
  return refused("Only the operator or this share chat's own agent can do that.");
}

/** A person's own connection and nothing else: answering a join request (D6). */
export function requirePerson(authority: ShareAuthority): AuthorityCheck {
  return isPerson(authority) ? ALLOWED : refused("Only a person can answer a join request.");
}

/**
 * The service and module exports that only widen, which no share tool module
 * may import (A44; files-and-wake's static guard reads this list). A function
 * that both widens and narrows (`updateShareSettings`, `setChatAlways`) checks
 * its authority per call and is pinned by the behavioural authority test.
 */
export const SHARE_WIDENING_EXPORTS: readonly string[] = [
  "createShare",
  "addShareDocuments",
  "askToJoin",
  "answerShareRequest",
  "deriveShareLink",
  // Fold's arms (D29).
  "createAgentShare",
  "createChatShare",
  "joinChatShare",
  "updateAgentShare",
  // A read-only copy: made, or given a new snapshot, only by a person or a card.
  "createReadonlyShare",
  "updateReadonlyShare",
  "refreshLiveReadonlyCopy",
  // Files-and-wake's module functions behind Always and the daily limit.
  "setShareChatAlways",
  "setShareChatBudgetLimit",
];
