/**
 * The seam the files-and-wake lane fills: sends, fetch, the wake card, Always,
 * the budgets and the arrival checks (private-repo/1p/plans/shared-documents/details/lane-core.md,
 * "Stubs and hooks core leaves for other lanes", A1, U1).
 *
 * Core calls these through `shareFilesHooks()`; until files-and-wake's
 * `installShareFiles()` registers its implementations with
 * `setShareFilesHooks`, every RPC-shaped hook answers `not_built`, every hook
 * is a no-op, and an arrival is refused rather than taken. A registry rather
 * than edits to `service.ts` because the implementations import the service,
 * and a static import back would be a cycle.
 */

import type { ShareRecord, ShareRosterMember } from "./store-rows.js";
import type { ShareAuthority, ShareRefusal, ShareWireRefusal } from "./types.js";

export type ShareArrivalVerdict = "taken_up" | "waiting";

/** The answer a receiver gives a signed `announce` of kind `send` (A6). */
export type ShareSendAnnouncedAnswer =
  | { ok: true; verdict: ShareArrivalVerdict }
  | { ok: false; reason: ShareWireRefusal };

/** The answer a member gives a signed `fetch` (D20 as amended, A9). */
export type ShareFetchAskedAnswer =
  | { ok: true; sendId: string }
  | { ok: false; reason: ShareWireRefusal; lastSentSha256?: string };

/** An RPC-shaped answer whose success body files-and-wake owns. */
export type ShareFilesRpcAnswer = ({ ok: true } & Record<string, unknown>) | ShareRefusal;

/** What the operator's typed message takes in for a chat on a coding harness (`files/harness-take-in.ts`). */
export type ShareHarnessTakeIn = {
  /** Put after the message, when files wait. */
  note?: string;
  /** Call as the prompt goes to the harness: the card clears. */
  sent: () => Promise<void>;
};

export type ShareFilesHooks = {
  /** `shares.send` and the tool's `send` (D19, A13). */
  sendShare(params: {
    authority: ShareAuthority;
    sessionKey: string;
    shareId: string;
    filename: string;
    note: string;
    to: "all" | string[];
  }): Promise<ShareFilesRpcAnswer>;
  /** The tool's `fetch` (D20). */
  fetchFromMember(params: {
    authority: ShareAuthority;
    shareId: string;
    filename: string;
    participantId: string;
  }): Promise<ShareFilesRpcAnswer>;
  /** `shares.wake`: Wake now (Q2, Q11). */
  wakeChat(params: { authority: ShareAuthority; sessionKey: string }): Promise<ShareFilesRpcAnswer>;
  /** `shares.roster.always` (A23, finding 11). */
  setChatAlways(params: {
    authority: ShareAuthority;
    sessionKey: string;
    shareId: string;
    senderKey: string;
    on: boolean;
  }): Promise<ShareFilesRpcAnswer>;
  /** The chat arm of `shares.update` (Q16). */
  setChatBudgetLimit(params: {
    authority: ShareAuthority;
    sessionKey: string;
    dailyWakeLimit: number | null;
  }): Promise<ShareFilesRpcAnswer>;
  /** `shares.sends.list`. */
  listShareSends(params: { sessionKey: string; shareId: string; filename?: string }): Promise<ShareFilesRpcAnswer>;
  /** A verified `announce` of kind `send`, its body unparsed beyond `{ v, kind, rosterNumber }` (A5). */
  onShareSendAnnounced(params: {
    share: ShareRecord;
    sender: ShareRosterMember;
    body: Record<string, unknown>;
  }): Promise<ShareSendAnnouncedAnswer>;
  /** A verified `fetch`. */
  onShareFetchAsked(params: {
    share: ShareRecord;
    sender: ShareRosterMember;
    body: { requestId: string; filename: string };
  }): Promise<ShareFetchAskedAnswer>;
  /** A member's words or a send arrived in a share chat: the wake card's count and the verdict. */
  noteShareArrival(params: {
    sessionKey: string;
    shareLocalId: string;
    senderParticipantId: string;
    kind: "message" | "send";
    steered: boolean;
    /**
     * The arrival's size, the same count `admitShareArrival` was asked with,
     * so the 256 KiB of waiting words per chat and sender can hold (finding 8).
     */
    bytes?: number;
  }): Promise<ShareArrivalVerdict>;
  /** The waiting cap per chat and sender, before anything is written (finding 8). */
  admitShareArrival(params: {
    share: ShareRecord;
    sender: ShareRosterMember;
    kind: "message" | "send";
    bytes: number;
  }): { ok: true } | { ok: false; reason: "busy" };
  /** Count one more input from this member into the running turn; false when it does not join it. */
  reserveShareInjection(params: { sessionKey: string; senderKey: string }): Promise<boolean>;
  /** The chat's wake state for `shares.list { sessionKey }` (U4); null when nothing is known. */
  readShareChatWakeState(sessionKey: string): unknown;
  /** What waits for the next typed message of a chat on a coding harness; null when nothing does. */
  readHarnessTakeIn(sessionKey: string): ShareHarnessTakeIn | null;
  /** Per-document send lines for the `[Shared]` block, each already quoted. */
  describeShareSendsForContext(shareLocalId: string, filename: string): string[];
  /** The owner approved a member and the member acked its first roster: offer it the current documents. */
  onShareMemberApproved(params: { shareLocalId: string; participantId: string }): Promise<void>;
  /** This instance joined a share: arm the one join wake. */
  onShareJoined(params: { shareLocalId: string; sessionKey: string }): Promise<void>;
  /** A member left the roster: revoke its sets and clear its Always for this share (U1, finding 11). */
  onShareMemberGone(params: { shareLocalId: string; participantId: string; senderKey: string }): Promise<void>;
  /** The share ended, expired, or this side left it: revoke the share's sets. */
  onShareEnded(params: { shareLocalId: string }): Promise<void>;
};

const NOT_BUILT: ShareRefusal = {
  ok: false,
  code: "not_built",
  message: "Sends, fetch and wake are not built on this instance yet.",
};

const STUB_HOOKS: ShareFilesHooks = {
  sendShare: async () => NOT_BUILT,
  fetchFromMember: async () => NOT_BUILT,
  wakeChat: async () => NOT_BUILT,
  setChatAlways: async () => NOT_BUILT,
  setChatBudgetLimit: async () => NOT_BUILT,
  listShareSends: async () => NOT_BUILT,
  onShareSendAnnounced: async () => ({ ok: false, reason: "invalid_offer" }),
  onShareFetchAsked: async () => ({ ok: false, reason: "no_sent_copy" }),
  noteShareArrival: async () => "waiting",
  admitShareArrival: () => ({ ok: true }),
  reserveShareInjection: async () => false,
  readShareChatWakeState: () => null,
  readHarnessTakeIn: () => null,
  describeShareSendsForContext: () => [],
  onShareMemberApproved: async () => {},
  onShareJoined: async () => {},
  onShareMemberGone: async () => {},
  onShareEnded: async () => {},
};

let hooks: ShareFilesHooks = STUB_HOOKS;

/** Files-and-wake's `installShareFiles()` registers its implementations here, once. */
export function setShareFilesHooks(implementations: Partial<ShareFilesHooks>): void {
  hooks = { ...hooks, ...implementations };
}

export function shareFilesHooks(): ShareFilesHooks {
  return hooks;
}

/** Test-only: back to the stubs. */
export function resetShareFilesHooksForTests(): void {
  hooks = STUB_HOOKS;
}
