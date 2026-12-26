/**
 * The sharing vocabulary: every name, list, cap and view shape the other
 * sharing modules, the gateway, the share tool, the UI and the e2e build
 * against (private-repo/1p/plans/shared-documents/details/build-round-spine.md, "Names, fixed"; lanes/core.md,
 * "types.ts").
 *
 * A LEAF: it imports nothing, so the UI parity test, the tool and the wire
 * readers can load it without dragging the service in. The UI mirrors these
 * names exactly in `ui/src/lib/sharing-vocabulary.ts`, pinned by
 * `sharing/sharing-vocabulary.ui-parity.test.ts`; a name changes here first.
 *
 * It stays one file past the usual size on purpose: it is the one vocabulary
 * five lanes and the UI copy read, and a split would give the parity test and
 * every reader two homes to look in.
 */

/**
 * `readonly` is a read-only copy of a chat for people: its rows live in their
 * own table (`share_readonly_copies`, `sharing/readonly/`), never in `shares`,
 * and the service answers them as shares of this kind.
 */
export const SHARE_KINDS = ["files", "agent", "chat", "readonly"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

export const SHARE_ROLES = ["owner", "member"] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];

/**
 * Where a share stands on this instance. `asked` is a member row waiting for
 * the owner's answer; the last five are terminal for that row (a same-owner
 * rejoin resets `refused`, `left` or `removed` to `asked`, keeping the row).
 */
export const SHARE_STATES = ["asked", "active", "refused", "left", "removed", "ended", "expired"] as const;
export type ShareState = (typeof SHARE_STATES)[number];

export const SHARE_REQUEST_STATES = ["pending", "approved", "refused", "expired"] as const;
export type ShareRequestState = (typeof SHARE_REQUEST_STATES)[number];

export const SHARE_DOCUMENT_STATES = ["on", "off", "dropped"] as const;
export type ShareDocumentState = (typeof SHARE_DOCUMENT_STATES)[number];

/** The `v` every share wire body carries. */
export const SHARE_WIRE_VERSION = 1;

/** The verbs of `POST /__a2a__/shares/<shareId>/<verb>` (D1). */
export const SHARE_MEMBER_VERBS = ["roster", "announce", "message", "fetch", "leave"] as const;
export type ShareMemberVerb = (typeof SHARE_MEMBER_VERBS)[number];

/** The four typed system entries of D5, all memory omit. */
export const SHARE_SYSTEM_ENTRY_TYPES = ["share-announcement", "share-wake", "share-request", "share-notice"] as const;
export type ShareSystemEntryType = (typeof SHARE_SYSTEM_ENTRY_TYPES)[number];

/** The gateway methods, keyed for the UI's client (D12, A13, ruling 9). */
export const SHARES_RPC_METHODS = {
  list: "shares.list",
  get: "shares.get",
  create: "shares.create",
  update: "shares.update",
  rotate: "shares.rotate",
  end: "shares.end",
  requestsList: "shares.requests.list",
  requestsAnswer: "shares.requests.answer",
  rosterRemove: "shares.roster.remove",
  rosterAlways: "shares.roster.always",
  join: "shares.join",
  leave: "shares.leave",
  send: "shares.send",
  wake: "shares.wake",
  sendsList: "shares.sends.list",
  /** A read-only copy: a signed-in reader's way in. */
  readonlySignin: "shares.readonly.signin",
} as const;
export type SharesRpcMethod = (typeof SHARES_RPC_METHODS)[keyof typeof SHARES_RPC_METHODS];

/** READ methods; every other `shares.*` method is WRITE (D12). */
export const SHARES_READ_RPC_METHODS: readonly SharesRpcMethod[] = [
  SHARES_RPC_METHODS.list,
  SHARES_RPC_METHODS.get,
  SHARES_RPC_METHODS.requestsList,
  SHARES_RPC_METHODS.sendsList,
  SHARES_RPC_METHODS.readonlySignin,
];

/**
 * Methods only a person's own connection may call (finding 6): anything else
 * is refused `human_confirmation_required` and writes nothing.
 */
export const SHARES_HUMAN_ONLY_RPC_METHODS: readonly SharesRpcMethod[] = [
  SHARES_RPC_METHODS.create,
  SHARES_RPC_METHODS.join,
  SHARES_RPC_METHODS.requestsAnswer,
  SHARES_RPC_METHODS.wake,
  // A signed-in reader's one-time code is minted for a person's own page only.
  SHARES_RPC_METHODS.readonlySignin,
];

/** Methods that need a person's connection only when the call widens (finding 6). */
export const SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS: readonly SharesRpcMethod[] = [
  SHARES_RPC_METHODS.update,
  SHARES_RPC_METHODS.rosterAlways,
];

/** `shares.changed { shareId?, sessionKey?, rev }`, ids and numbers only (D30). */
export const SHARES_CHANGED_EVENT = "shares.changed";

/** The share link (D1): GET answers one neutral body; `<token>/ask` asks. */
export const SHARE_JOIN_PATH_PREFIX = "/__a2a__/join/";
/** Member to member verbs (D1). */
export const SHARE_MEMBER_PATH_PREFIX = "/__a2a__/shares/";
/** A roster member's peer id is `share:<shareId>:<participantId>` (D2). */
export const SHARE_PEER_ID_PREFIX = "share:";
/** The A2A session-input principal and channel a member's words arrive under (D10). */
export const SHARE_INPUT_CHANNEL = "share";
/**
 * The `sourceTool` of an Always wake's input: the member's provenance, so the turn runs as
 * theirs (L1), marked as the wake so the chat draws no row for it (operator, 2026-10-27).
 */
export const SHARE_WAKE_SOURCE_TOOL = "share-wake";

/** Refusal codes a `shares.*` RPC answers as `{ ok: false, code, message }` (A24). */
export const SHARE_RPC_REFUSALS = [
  "share_not_found",
  "share_conflict",
  "share_not_live",
  "authority_refused",
  "human_confirmation_required",
  "kind_not_supported",
  "agent_not_eligible",
  "not_built",
  "not_owner",
  "not_member",
  "name_taken",
  "document_unknown",
  "document_cap",
  "tab_not_found",
  "not_a_file",
  "no_workspace",
  "unsafe_path",
  "protected_path",
  "secret_path",
  "outside_workspace",
  "hard_link",
  "no_access",
  "too_large",
  "link_unavailable",
  "link_unreadable",
  "own_share",
  "owner_unreachable",
  "no_public_address",
  "bad_answer",
  "duplicate_share_tag",
  "request_not_found",
  "request_answered",
  "request_expired",
  "roster_full",
  "cannot_remove_owner",
  "member_not_found",
  "share_chat_paused",
  "harness_chat_no_wake",
  // The fold's kinds keep today's tokens (A24): a public link's ...
  "not_sandboxed",
  "already_open",
  "not_open",
  "invalid_settings",
  "no_origin",
  "unknown_publication",
  "not_local",
  "identity_unavailable",
  // ... and a chat invite's, the host's join refusals among them.
  "not_hosted_chat",
  "invalid_invite",
  "bad_join_link",
  "join_no_grant",
  "join_unconfirmed",
  "already_in_conversation",
  "join_invalid",
  "join_revoked",
  "join_expired",
  "join_used_up",
  "join_chat_gone",
] as const;
export type ShareRpcRefusal = (typeof SHARE_RPC_REFUSALS)[number];

/** Refusal reasons the share wire answers (A7, A24). Files-and-wake's codes are the second group. */
export const SHARE_WIRE_REFUSALS = [
  "not_on_roster",
  "self_peer",
  "share_ended",
  "share_expired",
  "not_owner",
  "bad_roster",
  "bad_body",
  "bad_address",
  "hop_limit",
  "rate_limited",
  "busy",
  "key_mismatch",
  "wrong_origin",
  "bad_signature",
  "identity_unavailable",
  "document_unknown",
  "document_off",
  "unsafe_path",
  "too_large",
  "document_cap",
  "name_taken",
  "invalid_details",
  "invalid_offer",
  "no_copy",
  "no_sent_copy",
  "send_conflict",
] as const;
export type ShareWireRefusal = (typeof SHARE_WIRE_REFUSALS)[number];

const KIB = 1024;
const MIB = 1024 * KIB;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The signed ask's body cap, declared and read (D16). */
export const SHARE_ASK_MAX_BODY_BYTES = 8 * KIB;
/** Each verb's body cap on the member route. */
export const SHARE_VERB_MAX_BODY_BYTES: Readonly<Record<ShareMemberVerb, number>> = {
  roster: 64 * KIB,
  announce: 320 * KIB,
  message: 64 * KIB,
  fetch: 4 * KIB,
  leave: 4 * KIB,
};
/** A roster holds at most this many members, the owner included (finding 30). */
export const SHARE_MAX_MEMBERS = 50;
/** A roster lists at most this many documents. */
export const SHARE_MAX_DOCUMENTS = 200;
/** Pending join requests one share holds before a further ask is decoyed. */
export const SHARE_MAX_PENDING_REQUESTS = 100;
/** Pending join requests from one vouched client address on one share (finding 19). */
export const SHARE_MAX_PENDING_PER_CLIENT_ADDRESS = 5;
/** Accepted member requests per sender key per minute (finding 8). */
export const SHARE_MEMBER_REQUESTS_PER_MINUTE = 60;
/** Asks per asker key per minute on the join route. */
export const SHARE_ASKS_PER_KEY_PER_MINUTE = 10;
/** A send's note (A42). */
export const SHARE_NOTE_MAX_BYTES = 4 * KIB;
/** A member's words in one `message`. */
export const SHARE_MESSAGE_MAX_BYTES = 32 * KIB;
/** One document (D16). */
export const SHARE_DOCUMENT_MAX_BYTES = 64 * MIB;
/** A send's details (D16). */
export const SHARE_DETAILS_MAX_BYTES = 256 * KIB;
/** Who the asker says sent it the link (U18). */
export const SHARE_CLAIMED_SENDER_MAX_CHARS = 120;
/** A filename's UTF-8 length (finding 26). */
export const SHARE_FILENAME_MAX_BYTES = 256;
/** A new share's expiry when the creator names none; `null` means none. */
export const SHARE_DEFAULT_EXPIRY_DAYS = 30;
/** A local `asked` row the owner never answered is dropped after this. */
export const SHARE_ASK_LOCAL_EXPIRY_MS = 30 * DAY_MS;
/** Owed roster pushes back off from here, doubling (finding 20). */
export const SHARE_PUSH_BACKOFF_BASE_MS = 10 * MINUTE_MS;
/** ...to at most one a day, for as long as the share lives (finding 3). */
export const SHARE_PUSH_BACKOFF_MAX_MS = DAY_MS;
/** An owed leave is given up after this. */
export const SHARE_LEAVE_GIVE_UP_MS = 7 * DAY_MS;
/** A refusal to an unapproved asker is tried this many times, then forgotten (finding 21). */
export const SHARE_REFUSAL_MAX_ATTEMPTS = 2;
/** Presence is coalesced and debounced per share and sender over this window (findings 8, 24). */
export const SHARE_PRESENCE_COALESCE_MS = 5_000;
/** The share's join bell rings again at most once per this quiet period (finding 19). */
export const SHARE_REQUEST_BELL_QUIET_MS = 10 * MINUTE_MS;
/** The expiry sweep's period (D14). */
export const SHARE_SWEEP_INTERVAL_MS = 10 * MINUTE_MS;

/**
 * Who is asking the sharing service to act (D8, finding 6). Widening accepts
 * a person's own connection or an approved decision; narrowing also accepts a
 * non-person operator connection and the share chat's own agent.
 */
export type ShareAuthority =
  | {
      kind: "operator";
      /**
       * `personDriven`: a person's own page. `owner`: the owner's own connection, by the rule that makes a message typed on it
       * the operator's; only the owner's press acts with the owner's rights.
       */
      connection: { personDriven: boolean; owner?: boolean };
    }
  /** `approvedByOperator`: the operator approved it on the card, and gave the link it is about in their own message. */
  | { kind: "decision"; requestId: string; approvedByOperator?: boolean }
  | { kind: "agent"; agentId: string; sessionKey: string };

/** What an instance says about the person behind it, as data (peer text, bounded on read). */
export type ShareProfile = {
  displayName: string;
  installation: string;
  avatarPath?: string;
  avatarVersion?: string;
};

/** The agent that takes a share on the asker's side, as data. */
export type ShareAgentFacts = { name: string };

/** The key fingerprint a request card shows: the first sixteen characters of the key id in groups of four (A18). */
export function shareKeyFingerprint(keyId: string): string {
  const head = keyId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16);
  return head.match(/.{1,4}/g)?.join(" ") ?? "";
}

export type ShareMemberView = {
  participantId: string;
  /** The member's instance key id: what Always keys on. */
  senderKey: string;
  displayName: string;
  installation: string;
  agentName: string;
  host: string;
  isOwner: boolean;
  isSelf: boolean;
  joinedAt: number;
  lastActiveAt: number | null;
  presence: "running" | "idle" | null;
  avatarUrl: string | null;
  /** Owner side: the member acked the current roster. */
  reached: boolean;
};

export type ShareDocumentView = {
  filename: string;
  state: ShareDocumentState;
  /** This instance's own copy, or null when it holds none. */
  local: { workspaceId: string; path: string } | null;
  /** The participant id that added it. */
  addedBy: string;
  /** The hash this copy was last in step with. */
  baseSha256: string | null;
};

export type ShareRequestView = {
  requestId: string;
  shareId: string;
  shareName: string;
  /** The owner's share chat. */
  sessionKey: string | null;
  displayName: string;
  installation: string;
  agentName: string;
  /** The host of the address the asker gave (finding 20). */
  host: string;
  keyFingerprint: string;
  claimedSender: string | null;
  /** No picture before approval (finding 14). */
  avatarUrl: null;
  state: ShareRequestState;
  createdAt: number;
  expiresAt: number | null;
};

/** Fold's agent-kind and chat-kind views ride on a share view (A16); fold narrows these. */
export type AgentShareViewSlot = Readonly<Record<string, unknown>>;
export type ChatShareViewSlot = Readonly<Record<string, unknown>>;
/** A read-only copy's settings and counters (`sharing/readonly/view.ts`); never its link. */
export type ReadonlyShareViewSlot = {
  takenAt: number | null;
  messages: number;
  views: number;
  lastViewedAt: number | null;
  operatorLabel: "name" | "operator";
  /** Live follows the chat after each turn; false is a snapshot until Update copy. */
  live: boolean;
  /**
   * The chat's shared files the copy offers (its file tabs and the files its
   * agent links), by id and name, each with whether the operator does not
   * share it: hidden from readers and refused, until shared again.
   */
  files: Array<{ id: string; name: string; excluded: boolean }>;
  /**
   * What a Copy's settings show readers that its snapshot does not yet, each
   * waiting for Update copy (`readonly/retake-rule.ts`); empty when nothing waits.
   */
  waitingFor: Array<"operator_name">;
};

export type ShareView = {
  shareId: string;
  kind: ShareKind;
  role: ShareRole;
  state: ShareState;
  name: string;
  sessionKey: string | null;
  askedFromSessionKey: string | null;
  agentId: string;
  ownerDisplayName: string | null;
  ownerInstallation: string | null;
  /** What "waiting for <owner host>" names while asked (Q3). */
  ownerHost: string;
  expiresAt: number | null;
  linkRotatedAt: number | null;
  hasLink: boolean;
  showPresence: boolean;
  rosterNumber: number;
  members: ShareMemberView[];
  documents: ShareDocumentView[];
  pendingRequests: number;
  agent?: AgentShareViewSlot;
  chat?: ChatShareViewSlot;
  readonlyCopy?: ReadonlyShareViewSlot;
  rev: number;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
};

/** A refusal the service answers; never thrown. */
export type ShareRefusal = { ok: false; code: ShareRpcRefusal; message: string };

/** The events a `share-notice` entry names (D5). Files-and-wake adds its own with an alert. */
export const SHARE_NOTICE_EVENTS = [
  "share-created",
  "asked",
  "joined",
  "refused",
  "member-joined",
  // O1 (LOG.md 2026-10-26 23:20): the approval, with whether the member's instance was reached;
  // `member-joined` waits for its first roster ack.
  "member-approved",
  "member-left",
  "member-removed",
  "removed",
  "left",
  "link-rotated",
  "requests-expired",
  "document-on",
  "document-off",
  "document-added",
  "document-dropped",
  "share-ended",
  "share-expired",
  "share-paused",
  // Files-and-wake's (LOG.md alert): Always on or off for a sender, and the chat's daily wake limit.
  "always-on",
  "always-off",
  "wake-limit",
] as const;
export type ShareNoticeEvent = (typeof SHARE_NOTICE_EVENTS)[number];

/** Who a `share-notice` says acted. */
export type ShareNoticeBy = "operator" | "agent" | "owner" | "member" | "system";

/** The events of a `share-request` card's lifecycle, folded by request id (D6). */
export const SHARE_REQUEST_ENTRY_EVENTS = ["requested", "approved", "refused", "expired"] as const;
export type ShareRequestEntryEvent = (typeof SHARE_REQUEST_ENTRY_EVENTS)[number];

export type ShareRequestEntryData = {
  source: "share-request";
  event: ShareRequestEntryEvent;
  requestId: string;
  shareId: string;
  shareName: string;
  asker: {
    displayName: string;
    installation: string;
    agentName: string;
    host: string;
    keyFingerprint: string;
    claimedSender: string | null;
    avatarUrl: null;
  };
  requestedAt: number;
  expiresAt: number | null;
  answeredAt?: number;
  cardOnly: true;
};

export type ShareNoticeEntryData = {
  source: "share-notice";
  event: ShareNoticeEvent;
  shareId: string;
  shareName: string;
  by: ShareNoticeBy;
  member?: { participantId: string; displayName: string; installation: string; agentName: string };
  documents?: Array<{ filename: string }>;
  reason?: string;
};
