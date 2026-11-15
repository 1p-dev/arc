/**
 * The `shares.*` calls, as one client surface (private-repo/1p/plans/shared-documents/,
 * lanes/ui-chat.md "Vocabulary and wire").
 *
 * Every answer is `{ ok: true, ... }` or `{ ok: false, code, message }` (A24);
 * an error frame (a malformed param) carries no share code. `call()` throws
 * `ShareRpcError` for both, with the answer's `code`, `invalid_request` for a
 * frame, or the gateway's own no-answer reason, and the page words it with
 * `shareRefusalSentence(code)`, never with the runtime's text.
 *
 * The person-only methods (`SHARES_HUMAN_ONLY_RPC_METHODS`) are called from a
 * click on this page and from nowhere else.
 */

import { asRow, readRows } from "@/components/sharing/wire-read";
import {
  readShareFrom,
  readShareRequest,
  readShareView,
  type ShareRequestView,
  type ShareView,
} from "@/components/sharing/share-types";
import {
  readCopyState,
  readSendOutcomes,
  readSendView,
  readWakeState,
  type ShareChatWakeState,
  type ShareCopyState,
  type ShareSendOutcome,
  type ShareSendView,
} from "@/components/sharing/share-sends-types";
import { SHARES_RPC_METHODS as M, shareRefusalSentence } from "@/lib/sharing-vocabulary";

export type SharesGateway = {
  request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>;
};

export class ShareRpcError extends Error {
  /** The runtime's refusal code, or the page's own. Branch on this, never on the message. */
  readonly code: string;
  /** What the runtime sent, for a log a person asks for; never drawn. */
  readonly raw: string;

  constructor(code: string, raw: string) {
    super(shareRefusalSentence(code));
    this.name = "ShareRpcError";
    this.code = code;
    this.raw = raw;
  }
}

/** The code a thrown value carries, for a caller that words or branches on it. */
export function shareErrorCode(error: unknown): string {
  if (error instanceof ShareRpcError) return error.code;
  const reason = asRow(error)?.reason;
  return typeof reason === "string" ? reason : "unknown";
}

async function call(gateway: SharesGateway, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  let res: { ok: boolean; payload?: unknown; error?: unknown };
  try {
    res = await gateway.request(method, params);
  } catch (error) {
    // The gateway's own "no answer" (not connected, lost, timed out).
    throw new ShareRpcError(shareErrorCode(error), error instanceof Error ? error.message : String(error));
  }
  if (!res || !res.ok) {
    const message = asRow(res?.error)?.message;
    throw new ShareRpcError("invalid_request", typeof message === "string" ? message : `${method} failed`);
  }
  const answer = asRow(res.payload);
  if (!answer || answer.ok !== true) {
    const code = typeof answer?.code === "string" ? answer.code : "unknown";
    throw new ShareRpcError(code, typeof answer?.message === "string" ? answer.message : code);
  }
  return answer;
}

function shareOrThrow(answer: unknown): ShareView {
  const share = readShareFrom(answer);
  if (!share) throw new ShareRpcError("bad_answer", "the answer carried no share");
  return share;
}

/** A link the runtime answered, as a string or null; the caller checks it with `isShareJoinLink`. */
function linkOf(answer: Record<string, unknown>): string | null {
  return typeof answer.link === "string" ? answer.link : null;
}

export async function listShares(
  gateway: SharesGateway,
  params: { sessionKey?: string } = {},
): Promise<{ shares: ShareView[]; wake: ShareChatWakeState; readonlyCopies: ShareView[] }> {
  const answer = await call(gateway, M.list, params);
  return {
    shares: readRows(answer.shares, readShareView),
    wake: readWakeState(answer.wake),
    // A chat's read-only copies ride beside its shares (the runtime's `shares.list { sessionKey }`).
    readonlyCopies: readRows(answer.readonlyCopies, readShareView).filter((share) => share.kind === "readonly"),
  };
}

export async function getShare(
  gateway: SharesGateway,
  shareId: string,
): Promise<{ share: ShareView; requests: ShareRequestView[]; link: string | null; linkUnavailable: boolean }> {
  const answer = await call(gateway, M.get, { shareId });
  return {
    share: shareOrThrow(answer),
    requests: readRows(answer.requests, readShareRequest),
    link: linkOf(answer),
    linkUnavailable: answer.linkUnavailable === true,
  };
}

/** A public link's opening terms (fold): the three limits an operator chooses and the two browser-facing settings. */
export type AgentShareTerms = {
  dailyAllowance?: number | null;
  turnsPerConversation?: number | null;
  retentionDays?: number | null;
  originAllowlist?: string[];
  visitorNotice?: string;
};

export async function createShare(
  gateway: SharesGateway,
  params:
    | { sessionKey: string; kind: "files"; name?: string; documents: Array<{ tabId: string }>; expiresInDays: number | null }
    | { sessionKey: string; kind: "chat"; expiresInDays: number | null; maxUses: number | null }
    | { kind: "agent"; publicationId?: string; agentId?: string; terms?: AgentShareTerms }
    | ({ sessionKey: string; kind: "readonly"; expiresInDays: number | null } & ReadonlyCopySettings),
): Promise<{ share: ShareView | null; link: string | null }> {
  const answer = await call(gateway, M.create, params);
  return { share: readShareFrom(answer), link: linkOf(answer) };
}

export type ShareUpdatePatch = {
  documents?: Array<{ filename: string; state: "on" | "off" }>;
  addTabs?: Array<{ tabId: string }>;
  expiresInDays?: number | null;
  name?: string;
  showPresence?: boolean;
  /** A public link's change (fold): any cap, the allowlist, the notice, the tool switch, suspend or resume. */
  agent?: Record<string, unknown>;
};

export async function updateShare(gateway: SharesGateway, shareId: string, patch: ShareUpdatePatch): Promise<ShareView> {
  return shareOrThrow(await call(gateway, M.update, { shareId, ...patch }));
}

/** How a read-only copy is taken and opened: what it shows, whether it follows the chat, who may open it, its files. */
export type ReadonlyCopySettings = {
  includeToolDetails: boolean;
  operatorLabel: "name" | "operator";
  live: boolean;
  access: "anyone" | "signed_in";
  includeFiles: boolean;
  /** The files picked for preview, or null for the chat's own file tabs as they change. */
  files: Array<{ workspaceId: string; path: string }> | null;
};

/** A file of the chat a copy may offer for preview. */
export type ReadonlyFileCandidate = {
  workspaceId: string;
  path: string;
  name: string;
  source: "tab" | "attachment" | "agent";
  /** Open in the chat's tabs now: offered when nothing is picked. */
  inPanel: boolean;
};

/** The chat's files a read-only copy may offer: its tabs, its attachments and the files its agent wrote. */
export async function listReadonlyFiles(gateway: SharesGateway, sessionKey: string): Promise<ReadonlyFileCandidate[]> {
  const answer = await call(gateway, M.readonlyFiles, { sessionKey });
  return readRows(answer.files, (row) => {
    const workspaceId = typeof row.workspaceId === "string" ? row.workspaceId : "";
    const path = typeof row.path === "string" ? row.path : "";
    if (!workspaceId || !path) return null;
    const source = row.source === "attachment" || row.source === "agent" ? row.source : "tab";
    return { workspaceId, path, name: typeof row.name === "string" ? row.name : path, source, inPanel: row.inPanel === true };
  });
}

/** For a copy open only to people signed in here: the path, with a one-time code, this browser goes to. */
export async function readonlySigninPath(gateway: SharesGateway, token: string): Promise<string | null> {
  const answer = await call(gateway, M.readonlySignin, { token });
  const path = answer.path;
  return typeof path === "string" && path.startsWith("/__a2a__/read/") ? path : null;
}

/** Update copy: a new snapshot of the chat as it is now, with these settings when given. A person's alone. */
export async function updateReadonlyCopy(
  gateway: SharesGateway,
  shareId: string,
  settings: Partial<ReadonlyCopySettings> = {},
): Promise<ShareView> {
  return shareOrThrow(await call(gateway, M.update, { shareId, readonly: settings }));
}

/** The chat arm of `shares.update` (Q16): the chat's daily wake limit, a whole number or none. */
export async function setShareChatWakeLimit(
  gateway: SharesGateway,
  sessionKey: string,
  dailyWakeLimit: number | null,
): Promise<void> {
  await call(gateway, M.update, { sessionKey, dailyWakeLimit });
}

export async function rotateShareLink(
  gateway: SharesGateway,
  shareId: string,
): Promise<{ share: ShareView; link: string | null; endedConversations?: number }> {
  const answer = await call(gateway, M.rotate, { shareId });
  const ended = answer.endedConversations;
  return {
    share: shareOrThrow(answer),
    link: linkOf(answer),
    // A public link's rotation ends the conversations the old address carried (fold).
    ...(typeof ended === "number" && Number.isFinite(ended) ? { endedConversations: ended } : {}),
  };
}

export async function endShare(gateway: SharesGateway, shareId: string): Promise<ShareView> {
  return shareOrThrow(await call(gateway, M.end, { shareId }));
}

export async function leaveShare(gateway: SharesGateway, shareId: string): Promise<ShareView> {
  return shareOrThrow(await call(gateway, M.leave, { shareId }));
}

export async function listShareRequests(
  gateway: SharesGateway,
  params: { shareId?: string; sessionKey?: string } = {},
): Promise<ShareRequestView[]> {
  return readRows((await call(gateway, M.requestsList, params)).requests, readShareRequest);
}

/** Person only: called from Approve or No on this page and nowhere else (D6). */
export async function answerShareRequest(
  gateway: SharesGateway,
  requestId: string,
  answer: "approve" | "refuse",
): Promise<ShareRequestView | null> {
  const reply = await call(gateway, M.requestsAnswer, { requestId, answer });
  const request = asRow(reply.request);
  return request ? readShareRequest(request) : null;
}

export async function removeShareMember(gateway: SharesGateway, shareId: string, participantId: string): Promise<ShareView> {
  return shareOrThrow(await call(gateway, M.rosterRemove, { shareId, participantId }));
}

/** Always for one sender, or `*` for anyone, in one share of one chat (finding 11). */
export async function setShareAlways(
  gateway: SharesGateway,
  params: { sessionKey: string; shareId: string; senderKey: string; on: boolean },
): Promise<void> {
  await call(gateway, M.rosterAlways, params);
}

export async function joinShare(
  gateway: SharesGateway,
  params: { link: string; agentId?: string; sessionKey?: string; claimedSender?: string },
): Promise<Record<string, unknown>> {
  return call(gateway, M.join, params);
}

export async function sendShareChanges(
  gateway: SharesGateway,
  params: { sessionKey: string; shareId: string; filename: string; note: string; to: "all" | string[] },
): Promise<{ sendId: string | null; recipients: ShareSendOutcome[] }> {
  const answer = await call(gateway, M.send, params);
  const sendId = asRow(answer.send)?.sendId;
  return { sendId: typeof sendId === "string" ? sendId : null, recipients: readSendOutcomes(answer) };
}

/** Person only: Wake now (Q2). `delivered: false` carries why. */
export async function wakeShareChat(
  gateway: SharesGateway,
  sessionKey: string,
): Promise<{ delivered: boolean; reason: string | null }> {
  const answer = await call(gateway, M.wake, { sessionKey });
  return { delivered: answer.delivered === true, reason: typeof answer.reason === "string" ? answer.reason : null };
}

export async function listShareSends(
  gateway: SharesGateway,
  params: { sessionKey: string; shareId: string; filename: string },
): Promise<{ sends: ShareSendView[]; copies: ShareCopyState[] }> {
  const answer = await call(gateway, M.sendsList, params);
  return { sends: readRows(answer.sends, readSendView), copies: readRows(answer.copies, readCopyState) };
}
