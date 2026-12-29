import { useMemo } from "react";
import { useGateway } from "./hooks";
import type {
  OperatorInboxThreadResult,
  OperatorReplyAttachmentRef,
} from "./inbox-conversation-wire";

/**
 * The Inbox page's gateway calls: the same `operator.*` methods Live arc's Inbox tab makes today
 * (runtime/assets/apps/arc-live/inbox.js and inbox-entry.js), with the same params, so the page reads and writes
 * exactly what the tab did. The server fences every one with `isOperatorDismissCaller`, which admits this UI's own
 * operator connection.
 *
 * Results are flat (`ok` plus optional fields), not unions: ui/ has no strictNullChecks, so `if (r.ok)` would not
 * narrow a union.
 */

/** Which entries a list shows: one project's, or every project's. */
export type InboxScope = { allProjects: boolean; projectId: string | null };

export type InboxListView = "waiting" | "history";

/** Waiting on someone else (`recipient: "others"`), or the operator's own (the default). */
export type InboxRecipient = "mine" | "others";

export type InboxCursor = { createdAt?: string; updatedAt?: string; id: string };

/** A decorated `operator_requests` row as `operator.inboxList` returns it; read through `lib/inbox/inbox-model`. */
export type InboxRequestRow = Record<string, unknown> & { id: string };

export type InboxCounts = { total?: number; unread?: number } & Record<string, unknown>;

export type InboxListPage = {
  ok: boolean;
  requests: InboxRequestRow[];
  hasMore: boolean;
  nextCursor: InboxCursor | null;
  counts?: InboxCounts;
  error?: string;
  message?: string;
};

export type InboxCallResult<T = Record<string, unknown>> = {
  ok: boolean;
  payload?: T;
  error?: string;
  message?: string;
};

export type InboxReplyParams = {
  requestId: string;
  message?: string;
  attachments?: OperatorReplyAttachmentRef[];
  idempotencyKey: string;
};

export type InboxReplyResult = {
  requestId: string;
  runId: string;
  userMessageId: string;
  sessionKey: string;
  replyTurnAt: string;
  request: InboxRequestRow;
};

type Frame = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } };

export type InboxRequester = (method: string, params: Record<string, unknown>) => Promise<Frame>;

/** Live arc's 10 s Undo window for Dismiss (`inbox-model.js` DISMISS_UNDO_MS). */
export const INBOX_DISMISS_UNDO_MS = 10_000;

/** A gateway answer as one flat result: a refusal may come as the frame's error or as `{ ok: false }` in its payload. */
export function unwrapInboxFrame<T>(frame: Frame | null | undefined, fallback: string): InboxCallResult<T> {
  const payload = (frame?.payload ?? undefined) as (Record<string, unknown> & { ok?: unknown }) | undefined;
  if (!frame || !frame.ok) {
    return {
      ok: false,
      error: frame?.error?.code ?? (typeof payload?.error === "string" ? payload.error : undefined) ?? "error",
      message:
        frame?.error?.message ?? (typeof payload?.message === "string" ? payload.message : undefined) ?? fallback,
    };
  }
  if (payload && payload.ok === false) {
    return {
      ok: false,
      error: typeof payload.error === "string" ? payload.error : "error",
      message: typeof payload.message === "string" ? payload.message : fallback,
    };
  }
  return { ok: true, payload: (payload ?? {}) as T };
}

export type InboxApi = ReturnType<typeof createInboxApi>;

export function createInboxApi(request: InboxRequester) {
  const call = async <T>(method: string, params: Record<string, unknown>, fallback: string) => {
    try {
      return unwrapInboxFrame<T>(await request(method, params), fallback);
    } catch (e) {
      return { ok: false, error: "error", message: e instanceof Error ? e.message : fallback } as InboxCallResult<T>;
    }
  };

  return {
    /**
     * One page of a list. All projects reads `operator.inboxListAll`; one project reads `operator.inboxList` for it.
     * The page never asks for pretend rows: the server adds a pretend project's entries only to that project's own
     * list (`includePretend` in `handleInboxList`), and never to All projects or a real project's, so test entries
     * never mix with real ones.
     */
    async listPage(params: {
      scope: InboxScope;
      view: InboxListView;
      recipient?: InboxRecipient;
      before?: InboxCursor | null;
      limit?: number;
      includeCounts?: boolean;
    }): Promise<InboxListPage> {
      const body: Record<string, unknown> = { view: params.view, includeCounts: params.includeCounts === true };
      if (typeof params.limit === "number") body.limit = params.limit;
      if (params.recipient === "others") body.recipient = "others";
      if (params.before) body.before = params.before;
      let method = "operator.inboxListAll";
      if (!params.scope.allProjects) {
        if (!params.scope.projectId) {
          return { ok: false, requests: [], hasMore: false, nextCursor: null, message: "No project selected." };
        }
        method = "operator.inboxList";
        body.projectId = params.scope.projectId;
      }
      const res = await call<{
        requests?: InboxRequestRow[];
        hasMore?: boolean;
        nextCursor?: InboxCursor | null;
        counts?: InboxCounts;
      }>(method, body, "Could not read the inbox.");
      if (!res.ok) {
        return { ok: false, requests: [], hasMore: false, nextCursor: null, error: res.error, message: res.message };
      }
      const p = res.payload ?? {};
      return {
        ok: true,
        requests: Array.isArray(p.requests) ? p.requests : [],
        hasMore: p.hasMore === true,
        nextCursor: p.nextCursor ?? null,
        ...(p.counts ? { counts: p.counts } : {}),
      };
    },

    /** An entry's own thread. Another project's entry, opened under All projects, reads the `All` twin. */
    thread(id: string, allProjects: boolean) {
      return call<OperatorInboxThreadResult>(
        allProjects ? "operator.inboxThreadAll" : "operator.inboxThread",
        { id },
        "Could not load this entry.",
      );
    },

    /** A choice pressed; `revision` lets the server refuse a press on an ask that has changed (`stale_revision`). */
    respond(params: { requestId: string; answer: string; revision?: number }) {
      const body: Record<string, unknown> = { requestId: params.requestId, answer: params.answer };
      if (typeof params.revision === "number") body.revision = params.revision;
      return call<{ request?: InboxRequestRow }>("operator.respondToRequest", body, "Could not record your decision.");
    },

    /**
     * A reply in the entry's conversation. The server picks the session (the entry's reply target, then the asking
     * chat, then a fresh one) and carries the entry's context; the page never names a session.
     */
    reply(params: InboxReplyParams) {
      const body: Record<string, unknown> = { requestId: params.requestId, idempotencyKey: params.idempotencyKey };
      if (params.message) body.message = params.message;
      if (params.attachments && params.attachments.length > 0) body.attachments = params.attachments;
      return call<InboxReplyResult>("operator.replyToRequest", body, "Could not send your reply.");
    },

    /** Retry a held reply ("Try again") or run a waiting reply now ("Run now"). */
    retryHeldReply(params: { requestId: string; deliveryId?: string; idempotencyKey?: string }) {
      return call<{ requestId: string; deliveryId: string; idempotencyKey: string; runId: string; request?: InboxRequestRow }>(
        "operator.retryHeldReply",
        params,
        "Could not retry this reply.",
      );
    },

    /** Discard a held or waiting reply for an entry. */
    discardHeldReply(params: { requestId: string; deliveryId?: string; idempotencyKey?: string }) {
      return call<{ requestId: string; deliveryId: string; idempotencyKey: string; request?: InboxRequestRow }>(
        "operator.discardHeldReply",
        params,
        "Could not discard this reply.",
      );
    },

    /**
     * The runs going now (`sessions.active`), read once after a reply is accepted: another run on the reply's session
     * means the reply waits its turn.
     */
    activeRuns() {
      return call<{ runs?: unknown }>("sessions.active", {}, "Could not check the agent's runs.");
    },

    /** "Explain more": the asking chat is asked to explain. Not an answer. */
    explain(requestId: string) {
      return call<{ explained?: boolean }>("operator.explainRequest", { requestId }, "Could not ask for more.");
    },

    dismiss(requestId: string) {
      return call<{ request?: InboxRequestRow }>(
        "operator.dismissRequest",
        { requestId, undoWindowMs: INBOX_DISMISS_UNDO_MS },
        "Could not dismiss this entry.",
      );
    },

    undoDismiss(requestId: string) {
      return call<{ request?: InboxRequestRow }>("operator.undoDismiss", { requestId }, "Could not undo.");
    },

    /** Opening an entry reads it (and clears its Updated mark). */
    markRead(requestId: string) {
      return call<{ marked?: number; skipped?: string[] }>(
        "operator.markNoticesRead",
        { requestIds: [requestId] },
        "Could not mark this entry read.",
      );
    },

    /** "Mark unread": `skipped` lists an id the server would not mark (already settled, say). */
    async markUnread(requestId: string): Promise<InboxCallResult<{ skipped: boolean }>> {
      const res = await call<{ skipped?: string[] }>(
        "operator.markNoticesRead",
        { requestIds: [requestId], unread: true },
        "Could not mark this entry unread.",
      );
      if (!res.ok) return { ok: false, error: res.error, message: res.message };
      const skipped = Array.isArray(res.payload?.skipped) && res.payload.skipped.includes(requestId);
      return { ok: true, payload: { skipped } };
    },
  };
}

export function useInboxApi(): InboxApi {
  const gw = useGateway();
  return useMemo(() => createInboxApi((method, params) => gw.request(method, params)), [gw]);
}
