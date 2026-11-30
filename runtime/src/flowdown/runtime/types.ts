// Flow Runtime v4 — internal type definitions.
//
// Companion to private-repo/1p/plans/runtime/PLAN.md. Keep this file the
// canonical TypeScript shape for v4 events, matchers, asks, and
// pending-state rows. Other v4 modules import from here.

import type { TeamChatDisplayMode } from "../../infra/team-chat-display.js";
import type { NotificationChannelDeclaration } from "../../notifications/contract.js";

// ---------------------------------------------------------------------------
// Events on the bus
// ---------------------------------------------------------------------------

export type FlowEvent = {
  /** ULID assigned by the dispatcher. */
  id: string;
  /** Dotted event type, e.g. "ask.completed", "channel.message", "timer.fired". */
  type: string;
  /** Origin label, e.g. "channel:telegram", "internal:mediator", "webhook:wh_abc". */
  source: string;
  /** Present for ask completions/timeouts/failures, webhook callbacks, ask-timer fires. Absent for raw inbounds. */
  correlationId?: string;
  /** Event-specific payload. Shape depends on `type`. */
  payload: Record<string, unknown>;
  /** ISO8601 timestamp the event was published. */
  when: string;
};

// ---------------------------------------------------------------------------
// Matcher union — what `rt.await({match})` accepts.
// ---------------------------------------------------------------------------

export type EventMatcher =
  | { kind: "correlation"; id: string }
  | {
      kind: "channel_message";
      channel?: string;
      accountId?: string;
      conversationId?: string;
      from?: string;
      text?: string;
      textRegex?: string;
    }
  | { kind: "webhook"; correlationId: string }
  | { kind: "timer"; at: string /* ISO8601 */ }
  | { kind: "any_of"; matchers: EventMatcher[] };

// ---------------------------------------------------------------------------
// Ask kinds + target shape (for ask_human)
// ---------------------------------------------------------------------------

export type AskKind = "agent" | "human" | "flow";

export type AskHumanTarget =
  | { kind: "operator" }
  | { kind: "contact"; id: string }
  | { kind: "channel"; channel: string; to: string; account?: string }
  | { kind: "session"; sessionKey: string };

/** Resolved target after directory lookup; what the mediator binds against. */
export type ResolvedTarget = {
  channel: string;
  accountId?: string;
  /** The destination address: chat_id, email, `session:<id>`, or the minted session id after auto-mint. */
  address: string;
  /** Display name if resolved via contact, for mediator personalisation. */
  displayName?: string;
  /** Contact kind if resolved via contact, so mediator can branch on customer vs operator vs team. */
  contactKind?: string;
  /**
   * Resolved contact id when the destination came from a contact lookup.
   * Used by the dispatcher to match inbound replies from a contact's
   * other channel addresses to a pending ask whose resolved address is
   * a different channel-address on the same contact.
   */
  contactId?: string;
  /** True if this destination was minted on demand (web:new); the artifact may not have known the session id at ask time. */
  ephemeral?: boolean;
};

// ---------------------------------------------------------------------------
// Pending asks — backing storage for in-flight ask_human / ask_agent / ask_flow.
// ---------------------------------------------------------------------------

export type PendingAskStatus =
  | "open"
  | "in_conversation"
  | "thinking"
  | "completed"
  | "timed_out"
  | "cancelled"
  | "failed";

export type PendingAsk = {
  correlationId: string;
  kind: AskKind;
  ownerRunId: string;
  /** Optional source-side step name for diagnostics. */
  ownerStep: string | null;
  /** Set for kind="human"; identifies the mediator session that may touch/extend/complete. */
  mediatorSessionKey: string | null;
  /** Target JSON (ResolvedTarget for human, opaque for agent/flow). */
  target: Record<string, unknown>;
  goal: string | null;
  /** JSON Schema the result payload must validate against. */
  schema: Record<string, unknown>;
  status: PendingAskStatus;
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  idleDeadline: string; // ISO8601
  hardDeadline: string;
  extendedByMs: number;
  lastActivityAt: string;
  /** Set when status is terminal; the typed result for completed, null otherwise. */
  resultPayload: Record<string, unknown> | null;
  /** Set when status is failed/timed_out/cancelled; null on completed. */
  failureReason: string | null;
  /** Opaque metadata echoed back on the ask.completed event. */
  metadata: Record<string, unknown> | null;
  createdAt: string;
  completedAt: string | null;
};

// ---------------------------------------------------------------------------
// Run waits — backing storage for rt.await registrations.
// ---------------------------------------------------------------------------

export type FlowRunWaitStatus = "open" | "matched" | "timed_out" | "orphaned";

export type FlowRunWait = {
  waitId: string;
  runId: string;
  /** Invocation that registered this wait (informational). */
  invocationId: string;
  /** JSON-serialised EventMatcher. */
  matcher: EventMatcher;
  /** Optional own-timeout in ms; null = bound only by inner ask deadlines or never. */
  timeoutMs: number | null;
  /** Pre-computed wall-clock wake time for timer/any_of-containing-timer matchers; null otherwise. */
  awakeAt: string | null;
  status: FlowRunWaitStatus;
  matchedEventId: string | null;
  createdAt: string;
  resolvedAt: string | null;
};

// ---------------------------------------------------------------------------
// Invocation-side: what an artifact sees on resume.
// ---------------------------------------------------------------------------

export type ResumeEvent = {
  matchedAwait: { kind: EventMatcher["kind"]; id?: string };
  event: FlowEvent;
};

// ---------------------------------------------------------------------------
// Contacts.
// ---------------------------------------------------------------------------

export type ContactKind = "operator" | "team" | "customer" | "external";

/**
 * Top-level contact directory partition. Each list has an id, name,
 * description and owns its own contacts. Address uniqueness is
 * enforced PER LIST so the same email/telegram-id can appear in
 * separate lists (e.g. same person in 'main' and a guest list)
 * without collision. The 'list_main' list is auto-seeded.
 */
export type ContactList = {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
};

/** The Main list, which the orchestration schema seeds on every instance (`player-one-db/orchestration-schema.ts`). */
export const MAIN_CONTACT_LIST_ID = "list_main";

export type Contact = {
  id: string;
  /**
   * The short handle (`c-7kq2`): the one id a model or the Connections page
   * shows for this contact, accepted wherever a contact id is. The row id
   * stays the internal key (`contact-handle.ts`).
   */
  handle: string;
  /** Owning list. Defaults to 'list_main' when not specified. */
  listId: string;
  /**
   * Legacy workspaceId kept for backwards compat with consumers that
   * still read it; new code should use `listId` instead. Always set
   * to "default" today (single-tenant) on writes via this surface.
   */
  workspaceId: string;
  displayName: string;
  kind: ContactKind;
  /**
   * An agent rather than a person. Orthogonal to `kind`, which is the
   * relationship: a remote agent created on first contact is `external` with
   * `isAgent: true`.
   */
  isAgent: boolean;
  /**
   * Present on an agent's own card: the id of the agent, local or imported,
   * whose name, picture and emoji this card holds (`agent-card-names.ts`). The
   * card cannot be deleted, merged or moved out of the main list while it is set.
   */
  agentId?: string;
  /**
   * An agent card's emoji, one emoji (`agent-card-emoji.ts`), shown beside its
   * name. Absent when it has none, and on every other contact.
   */
  emoji?: string;
  /**
   * The contact's picture, as a bare path this instance serves
   * (`/__avatars__/shared/...`). Absent when there is none. Set by the A2A
   * ingress from the speaker's imported picture, by the operator's upload on
   * the Contacts page, and on an agent's card by the agent picture writers
   * (`agent-card-picture.ts`). `contacts_manage` never sets it.
   */
  avatarRef?: string;
  /** Who filed `avatarRef`, present with it. The ingress never replaces an operator's. */
  avatarSource?: ContactAvatarSource;
  /** One line about who this is, shown under the name. Absent when there is none. */
  description?: string;
  isPrimary: boolean;
  /**
   * Present (and true) on the operator's own card: the primary `operator` in
   * the main list, which holds the operator's name, description and picture
   * and can never be deleted (`operator-card.ts`).
   */
  operatorCard?: true;
  /**
   * The operator card only: the operator's time zone, a canonical IANA name
   * (`Europe/Malta`), or absent when not set (`infra/iana-time-zone.ts`).
   */
  timezone?: string;
  /**
   * The operator card only: the language the operator speaks with their
   * agents, an ISO 639-1 code the voice-note transcriber accepts (`mt`), or
   * absent when not set (`infra/speech-language.ts`).
   */
  language?: string;
  /**
   * The operator card only: how the operator's chats draw messages between
   * agents, or absent when not set, which means the default, `show`
   * (`infra/team-chat-display.ts`).
   */
  teamChatDisplay?: TeamChatDisplayMode;
  /**
   * The operator card only: true when the operator lets the app fetch their
   * Gravatar (an email-shaped name). Absent means off, the default
   * (A-1125-41): nothing is sent to gravatar.com.
   */
  gravatar?: true;
  metadata: Record<string, unknown> | null;
  /** Free-form labels for ad-hoc filtering within a list. */
  tags: string[];
  channels: ContactChannel[];
  createdAt: string;
  updatedAt: string;
  /**
   * When the contact was last heard from (ISO 8601): a message of theirs
   * reached an agent here. Kept to the minute (`touchContactLastSeen`), so it
   * may trail the latest message by up to a minute. Absent for a contact
   * nobody has heard from, such as one the operator typed in.
   */
  lastSeenAt?: string;
};

export type ContactRef = Pick<Contact, "id" | "displayName" | "kind" | "listId">;

/**
 * Who filed a contact's picture: the A2A ingress from what a peer showed
 * (`peer`, which is also an imported agent's own picture), the operator's own
 * upload (`operator`, which wins, and which an agent's own `avatar_set` counts
 * as), or the platform's choice for one of its own agents (`platform`: a
 * built-in asset or a pack's picture, which a newer one may replace).
 */
export type ContactAvatarSource = "peer" | "operator" | "platform";

export type ContactChannel = {
  id: string;
  contactId: string;
  /** Owning list (denormalised from the parent contact). */
  listId: string;
  channel: string;
  account: string | null;
  address: string;
  /** Optional human target label (e.g. "work", "personal"). */
  label: string | null;
  /** Optional extra addressing fields beyond primary address/account/label (e.g. Discord guild_id). */
  targetMetadata: Record<string, string> | null;
  /** Explicit 0-based order on the contact card (N-05, D10). */
  position: number;
  /** True for self-registered channels (`in-app`, `push`, etc.) managed by the device/browser. */
  selfRegistered?: boolean;
  /** Live notification channel declaration attached when available. */
  capabilities?: NotificationChannelDeclaration;
  /** Rollback-only legacy column; ignored by routing (D10). */
  urgencies: string[];
  /** Rollback-only legacy column; ignored by routing (D10). */
  priority: number;
  verified: boolean;
  /**
   * Who last set or cleared `verified`: `platform`, `operator` or
   * `agent:<id>`. Null when nobody has decided (how an unverified row starts)
   * or when a caller changed the bit without saying who.
   */
  verifiedBy: string | null;
  /** When `verified` last changed (ISO). Null while nobody has decided. */
  verifiedAt: string | null;
  /** Required when address === "new"; points at another contact_channels.id. */
  notifyVia: string | null;
  createdAt: string;
  updatedAt: string;
};

// ---------------------------------------------------------------------------
// Mediator-only RPCs (separate from artifact-facing rt.* verbs).
// ---------------------------------------------------------------------------

export type MediatorCompleteAskInput = {
  correlationId: string;
  payload: unknown;
};

export type MediatorFailAskInput = {
  correlationId: string;
  reason: string;
  detail?: Record<string, unknown>;
};
