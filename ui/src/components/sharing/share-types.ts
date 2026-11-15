/**
 * The shares core answers (`runtime/src/sharing/types.ts`, the views in
 * `views.ts`), as the page reads them: one reader per type turns `unknown`
 * into the type or drops the row, once, where the answer enters.
 *
 * Every string a peer chose (a name, an installation, a host, a share name, a
 * filename) is already bounded by the runtime and is still only data here:
 * it is drawn through `PeerText` and never decides anything.
 */

import {
  READONLY_WAITING_PARTS,
  SHARE_DOCUMENT_STATES,
  SHARE_KINDS,
  SHARE_REQUEST_STATES,
  SHARE_ROLES,
  SHARE_STATES,
  type ReadonlyWaitingPart,
  type ShareDocumentState,
  type ShareKind,
  type ShareRequestState,
  type ShareRole,
  type ShareState,
} from "@/lib/sharing-vocabulary";
import {
  readAgentShareSlot,
  readChatShareSlot,
  type A2aChatInviteRow,
  type A2aOpenPublicationRow,
} from "@/lib/a2a-connections";
import {
  asRow,
  readBoolean,
  readCount,
  readFinite,
  readId,
  readOneOf,
  readRows,
  readString,
  readStringOrNull,
  type Row,
} from "./wire-read";

export type SharePresence = "running" | "idle" | null;

export type ShareMemberView = {
  participantId: string;
  /** What Always keys on (A23). */
  senderKey: string;
  displayName: string;
  installation: string;
  agentName: string;
  host: string;
  isOwner: boolean;
  isSelf: boolean;
  joinedAt: number | null;
  lastActiveAt: number | null;
  presence: SharePresence;
  /** A path this instance serves (D25), set only after approval (finding 14). */
  avatarUrl: string | null;
  /** Owner side: the member acked the current roster (finding 20). */
  reached: boolean;
};

export type ShareDocumentView = {
  /** The document's key in the share (D4 as amended). */
  filename: string;
  state: ShareDocumentState;
  /** This instance's own copy; tabs match it by exact equality only. */
  local: { workspaceId: string; path: string } | null;
};

export type ShareView = {
  shareId: string;
  kind: ShareKind;
  role: ShareRole;
  state: ShareState;
  name: string;
  sessionKey: string | null;
  askedFromSessionKey: string | null;
  ownerDisplayName: string | null;
  ownerInstallation: string | null;
  /** What "Waiting for <owner host>" names while asked (Q3). */
  ownerHost: string;
  expiresAt: number | null;
  hasLink: boolean;
  showPresence: boolean;
  members: ShareMemberView[];
  documents: ShareDocumentView[];
  pendingRequests: number;
  rev: number;
  /** The agent the share is bound to; for a public link, the agent anyone may talk to (fold). */
  agentId?: string;
  createdAt?: number | null;
  /** A public link's terms and counters, when the share is one (fold, A16). */
  agent?: A2aOpenPublicationRow;
  /** A chat invite's uses and expiry, when the share is one (fold, A16). */
  chat?: A2aChatInviteRow;
  /** A read-only copy's settings and counters, when the share is one (`kind: "readonly"`). */
  readonlyCopy?: ReadonlyCopySlot;
};

/** A read-only copy of a chat: when it was taken, what it holds and how often it was read. Never its link. */
export type ReadonlyCopySlot = {
  takenAt: number | null;
  messages: number;
  views: number;
  lastViewedAt: number | null;
  includeToolDetails: boolean;
  operatorLabel: "name" | "operator";
  /** Live follows the chat after each turn; false is a snapshot until Update copy. */
  live: boolean;
  /** Anyone with the link, or only people signed in to this instance. */
  access: "anyone" | "signed_in";
  includeFiles: boolean;
  /** The files picked for preview, or null for the chat's own file tabs as they change. */
  files: Array<{ workspaceId: string; path: string }> | null;
  /** What a Copy's settings show readers that its snapshot does not yet, each waiting for Update copy. */
  waitingFor: ReadonlyWaitingPart[];
};

export function readReadonlyCopySlot(value: unknown): ReadonlyCopySlot | null {
  const row = asRow(value);
  if (!row) return null;
  return {
    takenAt: readFinite(row.takenAt),
    messages: readCount(row.messages),
    views: readCount(row.views),
    lastViewedAt: readFinite(row.lastViewedAt),
    includeToolDetails: readBoolean(row.includeToolDetails),
    operatorLabel: row.operatorLabel === "operator" ? "operator" : "name",
    live: row.live === true,
    access: row.access === "signed_in" ? "signed_in" : "anyone",
    includeFiles: row.includeFiles === true,
    files: Array.isArray(row.files)
      ? row.files.flatMap((item) => {
          const file = asRow(item);
          const workspaceId = file ? readId(file.workspaceId) : null;
          const path = file ? readId(file.path) : null;
          return workspaceId && path ? [{ workspaceId, path }] : [];
        })
      : null,
    waitingFor: Array.isArray(row.waitingFor)
      ? READONLY_WAITING_PARTS.filter((part) => (row.waitingFor as unknown[]).includes(part))
      : [],
  };
}

export type ShareRequestView = {
  requestId: string;
  shareId: string;
  shareName: string;
  /** The owner's share chat (A18). */
  sessionKey: string | null;
  displayName: string;
  installation: string;
  agentName: string;
  /** The host of the address the asker gave (finding 20). */
  host: string;
  keyFingerprint: string;
  claimedSender: string | null;
  state: ShareRequestState;
  createdAt: number | null;
  expiresAt: number | null;
};

export function readShareMember(row: Row): ShareMemberView | null {
  const participantId = readId(row.participantId);
  if (!participantId) return null;
  const presence = readOneOf(["running", "idle"] as const, row.presence);
  return {
    participantId,
    senderKey: readString(row.senderKey),
    displayName: readString(row.displayName),
    installation: readString(row.installation),
    agentName: readString(row.agentName),
    host: readString(row.host),
    isOwner: readBoolean(row.isOwner),
    isSelf: readBoolean(row.isSelf),
    joinedAt: readFinite(row.joinedAt),
    lastActiveAt: readFinite(row.lastActiveAt),
    presence,
    avatarUrl: readStringOrNull(row.avatarUrl),
    reached: row.reached !== false,
  };
}

export function readShareDocument(row: Row): ShareDocumentView | null {
  const filename = readId(row.filename);
  if (!filename) return null;
  const local = asRow(row.local);
  const workspaceId = local ? readId(local.workspaceId) : null;
  const path = local ? readId(local.path) : null;
  return {
    filename,
    state: readOneOf(SHARE_DOCUMENT_STATES, row.state) ?? "off",
    local: workspaceId && path ? { workspaceId, path } : null,
  };
}

/** A share view, or null when it lacks its id or names a kind or role the page does not know. */
export function readShareView(row: Row): ShareView | null {
  const shareId = readId(row.shareId);
  const kind = readOneOf(SHARE_KINDS, row.kind);
  const role = readOneOf(SHARE_ROLES, row.role);
  if (!shareId || !kind || !role) return null;
  return {
    shareId,
    kind,
    role,
    // An unknown state draws as ended: nothing to press.
    state: readOneOf(SHARE_STATES, row.state) ?? "ended",
    name: readString(row.name),
    sessionKey: readStringOrNull(row.sessionKey),
    askedFromSessionKey: readStringOrNull(row.askedFromSessionKey),
    ownerDisplayName: readStringOrNull(row.ownerDisplayName),
    ownerInstallation: readStringOrNull(row.ownerInstallation),
    ownerHost: readString(row.ownerHost),
    expiresAt: readFinite(row.expiresAt),
    hasLink: readBoolean(row.hasLink),
    showPresence: row.showPresence !== false,
    members: readRows(row.members, readShareMember),
    documents: readRows(row.documents, readShareDocument),
    pendingRequests: readCount(row.pendingRequests),
    rev: readFinite(row.rev) ?? 0,
    agentId: readString(row.agentId),
    createdAt: readFinite(row.createdAt),
    ...foldedSlots(row, shareId),
  };
}

/** The kinds' own slots, read by their owner's readers; absent when the share is not one of those kinds. */
function foldedSlots(row: Row, shareId: string): Pick<ShareView, "agent" | "chat" | "readonlyCopy"> {
  const readonlyCopy = row.kind === "readonly" ? readReadonlyCopySlot(row.readonlyCopy) : null;
  if (readonlyCopy) return { readonlyCopy };
  const agent = readAgentShareSlot(row.agent, shareId);
  if (agent) return { agent };
  const chat = readChatShareSlot(row.chat);
  return chat ? { chat } : {};
}

export function readShareRequest(row: Row): ShareRequestView | null {
  const requestId = readId(row.requestId);
  const shareId = readId(row.shareId);
  if (!requestId || !shareId) return null;
  return {
    requestId,
    shareId,
    shareName: readString(row.shareName),
    sessionKey: readStringOrNull(row.sessionKey),
    displayName: readString(row.displayName),
    installation: readString(row.installation),
    agentName: readString(row.agentName),
    host: readString(row.host),
    keyFingerprint: readString(row.keyFingerprint),
    claimedSender: readStringOrNull(row.claimedSender),
    // An unknown state offers no buttons.
    state: readOneOf(SHARE_REQUEST_STATES, row.state) ?? "expired",
    createdAt: readFinite(row.createdAt),
    expiresAt: readFinite(row.expiresAt),
  };
}

/** One share from an answer that carries it under `share`. */
export function readShareFrom(answer: unknown): ShareView | null {
  const share = asRow(asRow(answer)?.share);
  return share ? readShareView(share) : null;
}

/** Whether a share bound to or asked from a chat is live there (the pill shows). */
export function isShareLive(share: ShareView): boolean {
  return share.state === "asked" || share.state === "active";
}

/** Whether a share belongs to a chat: bound to it, or asked from it. */
export function shareBelongsToChat(share: ShareView, sessionKey: string): boolean {
  return share.sessionKey === sessionKey || share.askedFromSessionKey === sessionKey;
}
