/**
 * The page's copy of the sharing vocabulary: the `shares.*` method names, the
 * event, the entry types, the link and peer-id shapes, the caps the page checks
 * before it asks, and one sentence per refusal code.
 *
 * The owner is `runtime/src/sharing/types.ts` (core) and, for the tool name,
 * the permission actions and the send words, files-and-wake's canon. There is
 * no import path between them, so
 * `runtime/src/sharing/sharing-vocabulary.ui-parity.test.ts` loads this file
 * by path and fails when a name drifts. A name changes there first.
 *
 * No `@/` imports here: the parity test loads this file from the runtime's
 * side of the repository, where the alias does not resolve.
 *
 * The page branches on codes and never on the runtime's message text, which
 * is English (Player One is used in every language; the page words its own).
 */

/** `readonly` is a read-only copy of a chat for people (the Share dialog's first choice). */
export const SHARE_KINDS = ["files", "agent", "chat", "readonly"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

export const SHARE_ROLES = ["owner", "member"] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];

export const SHARE_STATES = ["asked", "active", "refused", "left", "removed", "ended", "expired"] as const;
export type ShareState = (typeof SHARE_STATES)[number];

export const SHARE_REQUEST_STATES = ["pending", "approved", "refused", "expired"] as const;
export type ShareRequestState = (typeof SHARE_REQUEST_STATES)[number];

export const SHARE_DOCUMENT_STATES = ["on", "off", "dropped"] as const;
export type ShareDocumentState = (typeof SHARE_DOCUMENT_STATES)[number];

export const SHARE_REQUEST_ENTRY_EVENTS = ["requested", "approved", "refused", "expired"] as const;
export type ShareRequestEntryEvent = (typeof SHARE_REQUEST_ENTRY_EVENTS)[number];

/** The four typed system entries (D5). Only `share-request` and `share-notice` draw anything. */
export const SHARE_SYSTEM_ENTRY_TYPES = ["share-announcement", "share-wake", "share-request", "share-notice"] as const;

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
  readonlySignin: "shares.readonly.signin",
} as const;

/** Refused to anything but a person's own page (finding 6); called only from a click. */
export const SHARES_HUMAN_ONLY_RPC_METHODS: readonly string[] = [
  SHARES_RPC_METHODS.create,
  SHARES_RPC_METHODS.join,
  SHARES_RPC_METHODS.requestsAnswer,
  SHARES_RPC_METHODS.wake,
  SHARES_RPC_METHODS.readonlySignin,
];

/** Refused to anything but a person's own page when the call widens (finding 6). */
export const SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS: readonly string[] = [
  SHARES_RPC_METHODS.update,
  SHARES_RPC_METHODS.rosterAlways,
];

export const SHARES_CHANGED_EVENT = "shares.changed";

export const SHARE_JOIN_PATH_PREFIX = "/__a2a__/join/";

/** A share member's peer id is `share:<shareId>:<participantId>`, both uuids. */
export const SHARE_PEER_ID_PREFIX = "share:";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Read from the peer id the runtime stored, never from a name (finding 5). */
export function isSharePeerId(peerId: unknown): boolean {
  if (typeof peerId !== "string" || !peerId.startsWith(SHARE_PEER_ID_PREFIX)) return false;
  const parts = peerId.slice(SHARE_PEER_ID_PREFIX.length).split(":");
  return parts.length === 2 && parts.every((part) => UUID_PATTERN.test(part));
}

/**
 * A document's key in a share (D4 as amended): its basename, NFC, case folded.
 * Two files whose keys match cannot both be in one share; the page checks it
 * before asking and the runtime refuses `name_taken` all the same.
 */
export function shareNameKey(filename: string): string {
  return filename.normalize("NFC").toLowerCase().normalize("NFC");
}

/** The basename of a workspace-relative path, the document's filename in a share. */
export function shareFilenameOf(path: string): string {
  return (path.split("/").pop() ?? "").normalize("NFC");
}

/** A send's note, measured in UTF-8 bytes (A42). */
export const SHARE_NOTE_MAX_BYTES = 4096;
/** A roster holds at most this many members, the owner included (finding 30). */
export const SHARE_MAX_MEMBERS = 50;
/** Pending join requests one share holds before a further ask is decoyed (finding 19). */
export const SHARE_MAX_PENDING_REQUESTS = 100;
/** The agent's tool (files-and-wake's canon). */
export const SHARE_TOOL_NAME = "share";
/** The widening actions the agent's approval card names (D7). */
export const SHARE_PERMISSION_ACTIONS = ["create", "add", "invite", "ask", "awake", "update", "wake-limit"] as const;
/** This copy against a received send, as the runtime compares hashes (D17). */
export const SHARE_SYNC_STATES = ["in_sync", "behind", "diverged", "missing"] as const;
export type ShareSyncState = (typeof SHARE_SYNC_STATES)[number];
/** One `share_sends` row's state. */
export const SHARE_SEND_STATES = ["sent", "fetched", "announced", "fetching", "arrived", "failed", "expired", "refused"] as const;
export type ShareSendState = (typeof SHARE_SEND_STATES)[number];

/**
 * One sentence per refusal code the runtime can answer: core's
 * `SHARE_RPC_REFUSALS` and `SHARE_WIRE_REFUSALS`, the codes fold's kinds and
 * files-and-wake's sends add to them, and the outcomes the page words. The
 * parity test fails when a runtime code has no sentence here.
 */
const SENTENCES: Readonly<Record<string, string>> = {
  share_not_found: "That share is not here any more.",
  share_conflict: "Another share already uses that id here, so this one was refused.",
  share_not_live: "That share has ended or expired.",
  authority_refused: "That needs your approval first.",
  human_confirmation_required: "Only you, on your own page, can do that.",
  kind_not_supported: "This kind of share is not available yet.",
  agent_not_eligible: "That agent cannot take a share.",
  not_built: "This part of sharing is not available on this instance yet.",
  not_owner: "Only the share's owner can do that.",
  not_member: "This instance is not a member of that share.",
  name_taken: "A file with that name is already in the share.",
  document_unknown: "That file is not in the share.",
  document_cap: "The share holds as many files as it can.",
  tab_not_found: "That tab is closed.",
  not_a_file: "Only a file can be shared.",
  no_workspace: "That file is not in a workspace this chat can reach.",
  unsafe_path: "That file's path cannot be shared.",
  protected_path: "That file is protected and cannot be shared.",
  secret_path: "That file may hold secrets and cannot be shared.",
  outside_workspace: "That file is outside the workspace.",
  hard_link: "That file is a hard link and cannot be shared.",
  no_access: "This chat's agent cannot read that file.",
  too_large: "The file is larger than 64 MiB, the most a share takes.",
  link_unavailable: "This link cannot be shown. New link makes a new one.",
  link_unreadable: "That is not a share link.",
  own_share: "That link is for a share this instance owns.",
  owner_unreachable: "The share's owner could not be reached.",
  no_public_address: "This instance has no public address another instance can reach.",
  bad_answer: "The share's owner answered with something that could not be read.",
  duplicate_share_tag: "This share collides with one already here, so it was refused.",
  request_not_found: "That request is not here any more.",
  request_answered: "That request was already answered.",
  request_expired: "That request expired.",
  roster_full: "This share holds 50 members, the most it can.",
  cannot_remove_owner: "The owner cannot be removed from their own share.",
  member_not_found: "That member is not in the share any more.",
  share_chat_paused: "This chat is in the bin, so the share is paused.",
  harness_chat_no_wake:
    "This chat runs on a coding harness, so a share starts no turn here. Files are taken in with your next message; a member's words are yours to pass on.",
  not_on_roster: "That instance is not in the share.",
  self_peer: "That is this instance.",
  share_ended: "The share has ended.",
  share_expired: "The share has expired.",
  bad_roster: "The share's member list could not be checked.",
  bad_body: "The request could not be read.",
  bad_address: "That address cannot be used.",
  hop_limit: "The agents passed messages back and forth too many times in a row.",
  rate_limited: "Too many requests at once. Try again in a minute.",
  busy: "The other side is busy. Try again later.",
  key_mismatch: "That instance's key does not match the one the share holds.",
  wrong_origin: "The request came from an address the share does not hold.",
  bad_signature: "The request's signature did not check out.",
  identity_unavailable: "This instance's identity is not available.",
  document_off: "That file is turned off in the share.",
  invalid_details: "The change's details could not be read.",
  invalid_offer: "The file offer could not be read.",
  no_copy: "There is no copy of that file there.",
  no_sent_copy: "That member has not sent that file yet.",
  send_conflict: "Another send of that file is on its way.",
  // The agent and chat kinds' codes (fold, LOG.md alert of 2026-10-26).
  not_sandboxed: "That agent has to run in a sandbox before it can be shared.",
  already_open: "That agent already has a public link.",
  not_open: "That agent has no public link.",
  invalid_settings: "Those settings could not be used.",
  no_origin: "This instance has no public address to put in a link.",
  unknown_publication: "That agent is not published.",
  not_local: "That agent is not on this instance.",
  not_hosted_chat: "This chat cannot have an invite link.",
  invalid_invite: "That invite could not be read.",
  bad_join_link: "That is not a link to join a chat.",
  join_no_grant: "This instance has no access to that agent, so it cannot join the chat.",
  join_unconfirmed: "The other side has not confirmed the join yet.",
  already_in_conversation: "This instance is already in that chat.",
  join_invalid: "That invite is not valid.",
  join_revoked: "That invite was withdrawn.",
  join_expired: "That invite has expired.",
  join_used_up: "That invite has been used as many times as it allows.",
  join_chat_gone: "That chat is not there any more.",
  // Outcomes and refusals files-and-wake answers (lanes/files-and-wake.md, RPCs).
  share_not_in_chat: "That share is not part of this chat.",
  share_inactive: "That share is not active.",
  share_document_unknown: "That file is not in the share.",
  share_document_off: "That file is turned off in the share.",
  share_document_ineligible: "That file cannot be shared.",
  share_document_too_large: "The file is larger than 64 MiB, the most a share takes.",
  share_member_unknown: "That member is not in the share.",
  share_no_recipients: "Nobody in the share can take it.",
  turn_running: "A turn is already running.",
  nothing_waiting: "Nothing is waiting.",
  unreachable: "Could not be reached. It will be tried again.",
  // The page's own: a malformed request, and a gateway that is not there.
  invalid_request: "That request could not be sent.",
  not_connected: "Not connected. Try again when the connection is back.",
  connection_lost: "No answer came back. It may still have happened; check before trying again.",
  timeout: "No answer came back. It may still have happened; check before trying again.",
};

const FALLBACK_SENTENCE = "That did not work.";

/** One sentence per refusal code; an unknown code reads as a plain failure, never as its token. */
export function shareRefusalSentence(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(SENTENCES, code) ? SENTENCES[code] : FALLBACK_SENTENCE;
}

/** Whether the page has its own words for a code (the parity test reads this). */
export function hasShareRefusalSentence(code: string): boolean {
  return Object.hasOwn(SENTENCES, code);
}

const LINK_MAX_CHARS = 2048;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,256}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a value is a share link the page may draw and copy: one line, at
 * most 2048 characters, `https:` (`http:` only to a loopback host, finding 22),
 * no credentials and no fragment, the join prefix and one token segment, and
 * at most one query parameter, `agent` with a value (the chat kind). The runtime's
 * `parseShareLink` is the authority; this is the page's guard on what it shows.
 */
export function isShareJoinLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > LINK_MAX_CHARS) return false;
  if (/\s/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) return false;
  if (url.username || url.password || url.hash || value.includes("#")) return false;
  if (!url.pathname.startsWith(SHARE_JOIN_PATH_PREFIX)) return false;
  if (!TOKEN_SHAPE.test(url.pathname.slice(SHARE_JOIN_PATH_PREFIX.length))) return false;
  const params = [...url.searchParams.entries()];
  // A chat invite names its host agent; an `agent` with no value is no link the runtime reads.
  return params.length === 0 || (params.length === 1 && params[0][0] === "agent" && params[0][1] !== "");
}

/**
 * What a read-only Copy's settings show that its snapshot does not yet, each
 * waiting for Update copy (`runtime/src/sharing/readonly/types.ts`,
 * `READONLY_WAITING_PARTS`; pinned by the parity test).
 */
export const READONLY_WAITING_PARTS = ["operator_name"] as const;
export type ReadonlyWaitingPart = (typeof READONLY_WAITING_PARTS)[number];

/** A read-only copy's page (`runtime/src/sharing/readonly/types.ts`, `READONLY_ROUTE_PREFIX`). */
export const READONLY_COPY_PATH_PREFIX = "/__a2a__/read/";
const READONLY_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Whether a value is a read-only copy's link the page may draw and copy: one
 * line, `https:` (`http:` only to a loopback host), no credentials, query or
 * fragment, the copy prefix and one token segment.
 */
export function isReadonlyCopyLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > LINK_MAX_CHARS || /\s/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) return false;
  if (url.username || url.password || url.hash || url.search || value.includes("#") || value.includes("?")) return false;
  if (!url.pathname.startsWith(READONLY_COPY_PATH_PREFIX)) return false;
  return READONLY_TOKEN_SHAPE.test(url.pathname.slice(READONLY_COPY_PATH_PREFIX.length));
}

/** UTF-8 length, for the note cap (A42). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
