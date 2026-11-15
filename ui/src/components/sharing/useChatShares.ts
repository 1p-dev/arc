import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useGateway } from "@/gateway/hooks";
import type { ShareChatWakeState } from "./share-sends-types";
import {
  isShareLive,
  shareBelongsToChat,
  type ShareDocumentView,
  type ShareMemberView,
  type ShareRequestView,
  type ShareView,
} from "./share-types";
import {
  loadChatShares,
  loadShareRequests,
  readChatShares,
  readShareRequests,
  subscribeChatShares,
  subscribeShareRequests,
  watchShares,
  type ChatSharesSnapshot,
  type SharesStoreGateway,
} from "./shares-store";

/** A member of one of the chat's shares, with the share it is in. */
export type ChatShareMember = ShareMemberView & { shareId: string; shareName: string; shareRole: ShareView["role"] };

export type ChatShares = {
  loaded: boolean;
  /** The chat's `files` shares (core's by-session list holds no other kind, U9). */
  shares: ShareView[];
  wake: ShareChatWakeState;
  /** Every member of every share in the chat but this instance, once per share and participant. */
  members: ChatShareMember[];
  /** The share document whose copy here is exactly this file, with its share. */
  documentFor: (workspaceId: string, path: string) => { share: ShareView; document: ShareDocumentView } | null;
  /** Join requests waiting on the chat's owned shares. */
  pendingRequests: number;
  /** A share bound to this chat or asked from it is asked or active. */
  active: boolean;
  /** The chat's read-only copy anyone with its link can read, while it is live; null when there is none. */
  readonlyCopy: ShareView | null;
};

const EMPTY_CHAT: ChatSharesSnapshot = readChatShares("");

/** Re-read a chat's shares and the join requests now: after the person's own write, before the event confirms it. */
export function useRefreshShares(sessionKey: string | null | undefined): () => void {
  const gateway = useGateway() as unknown as SharesStoreGateway | null;
  return useCallback(() => {
    if (!gateway || typeof gateway.request !== "function") return;
    if (sessionKey) void loadChatShares(gateway, sessionKey);
    void loadShareRequests(gateway);
  }, [gateway, sessionKey]);
}

export function useChatShares(sessionKey: string | null | undefined): ChatShares {
  // The real client satisfies the narrow store shape; a test double may carry less.
  const gateway = useGateway() as unknown as SharesStoreGateway | null;
  const key = sessionKey ?? "";
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeChatShares(key, listener) : () => undefined),
    [key],
  );
  const getSnapshot = useCallback(() => (key ? readChatShares(key) : EMPTY_CHAT), [key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!key || !gateway || typeof gateway.request !== "function") return;
    watchShares(gateway);
    void loadChatShares(gateway, key);
  }, [gateway, key]);

  return useMemo(() => summariseChatShares(snapshot, key), [snapshot, key]);
}

/** What a chat draws from its entry; pure, so the matching rules test without a page. */
export function summariseChatShares(snapshot: ChatSharesSnapshot, sessionKey: string): ChatShares {
  const shares = snapshot.shares.filter((share) => share.kind === "files" && shareBelongsToChat(share, sessionKey));
  const seen = new Set<string>();
  const members: ChatShareMember[] = [];
  for (const share of shares) {
    if (!isShareLive(share)) continue;
    for (const member of share.members) {
      const id = `${share.shareId}\u0000${member.participantId}`;
      if (member.isSelf || seen.has(id)) continue;
      seen.add(id);
      members.push({ ...member, shareId: share.shareId, shareName: share.name, shareRole: share.role });
    }
  }
  const pendingRequests = shares
    .filter((share) => share.role === "owner" && share.state === "active")
    .reduce((sum, share) => sum + share.pendingRequests, 0);
  return {
    loaded: snapshot.loaded,
    shares,
    wake: snapshot.wake,
    members,
    documentFor: (workspaceId, path) => {
      for (const share of shares) {
        if (!isShareLive(share)) continue;
        const document = share.documents.find(
          (doc) => doc.local !== null && doc.local.workspaceId === workspaceId && doc.local.path === path,
        );
        if (document) return { share, document };
      }
      return null;
    },
    pendingRequests,
    active: shares.some(isShareLive),
    readonlyCopy:
      snapshot.readonlyCopies.find((copy) => copy.state === "active" && copy.sessionKey === sessionKey) ?? null,
  };
}

/** The instance's pending join requests, for the bell (D6). */
export function useShareJoinRequests(): { loaded: boolean; requests: ShareRequestView[] } {
  const gateway = useGateway() as unknown as SharesStoreGateway | null;
  const snapshot = useSyncExternalStore(subscribeShareRequests, readShareRequests, readShareRequests);
  useEffect(() => {
    if (!gateway || typeof gateway.request !== "function") return;
    watchShares(gateway);
    void loadShareRequests(gateway);
  }, [gateway]);
  return useMemo(
    () => ({ loaded: snapshot.loaded, requests: snapshot.requests.filter((request) => request.state === "pending") }),
    [snapshot],
  );
}
