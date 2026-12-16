import { describe, expect, it, vi } from "vitest";
import { createInboxApi, INBOX_DISMISS_UNDO_MS, unwrapInboxFrame, type InboxRequester } from "./inboxApi";

function fakeRequest(answer: (method: string, params: Record<string, unknown>) => unknown = () => ({ ok: true, payload: {} })) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request: InboxRequester = vi.fn(async (method, params) => {
    calls.push({ method, params });
    return answer(method, params) as Awaited<ReturnType<InboxRequester>>;
  });
  return { calls, api: createInboxApi(request) };
}

describe("inboxApi", () => {
  it("reads one project's list with inboxList and every project's with inboxListAll, never asking for pretend rows", async () => {
    const { calls, api } = fakeRequest(() => ({
      ok: true,
      payload: { requests: [{ id: "a" }], hasMore: true, nextCursor: { createdAt: "t", id: "a" }, counts: { total: 3 } },
    }));

    const one = await api.listPage({
      scope: { allProjects: false, projectId: "p1" },
      view: "waiting",
      limit: 50,
      includeCounts: true,
    });
    await api.listPage({ scope: { allProjects: true, projectId: "p1" }, view: "history", recipient: "others" });

    expect(one).toEqual({
      ok: true,
      requests: [{ id: "a" }],
      hasMore: true,
      nextCursor: { createdAt: "t", id: "a" },
      counts: { total: 3 },
    });
    expect(calls[0]).toEqual({
      method: "operator.inboxList",
      params: { view: "waiting", includeCounts: true, limit: 50, projectId: "p1" },
    });
    // All projects names no project, even when the picker remembers one.
    expect(calls[1]).toEqual({
      method: "operator.inboxListAll",
      params: { view: "history", includeCounts: false, recipient: "others" },
    });
    for (const c of calls) {
      expect(c.params).not.toHaveProperty("includePretend");
      expect(c.params).not.toHaveProperty("pretend");
    }
  });

  it("refuses a one-project read with no project rather than reading every project", async () => {
    const { calls, api } = fakeRequest();
    const page = await api.listPage({ scope: { allProjects: false, projectId: null }, view: "waiting" });
    expect(page.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reports a refusal from the frame or from the payload, and a thrown request, as ok: false with a message", async () => {
    expect(unwrapInboxFrame({ ok: false, error: { code: "operator_only", message: "No." } }, "x")).toEqual({
      ok: false,
      error: "operator_only",
      message: "No.",
    });
    expect(unwrapInboxFrame({ ok: true, payload: { ok: false, error: "stale_revision" } }, "fallback")).toEqual({
      ok: false,
      error: "stale_revision",
      message: "fallback",
    });
    const { api } = fakeRequest(() => {
      throw new Error("socket closed");
    });
    expect(await api.explain("e1")).toEqual({ ok: false, error: "error", message: "socket closed" });
  });

  it("sends a reply through operator.replyToRequest with the entry id and never names a session", async () => {
    const { calls, api } = fakeRequest(() => ({ ok: true, payload: { ok: true, requestId: "e1", runId: "r1" } }));
    const res = await api.reply({
      requestId: "e1",
      message: "Yes, go ahead.",
      attachments: [{ workspaceId: "w", path: "a.png", fileName: "a.png", mimeType: "image/png", size: 3 }],
      idempotencyKey: "k1",
    });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      {
        method: "operator.replyToRequest",
        params: {
          requestId: "e1",
          idempotencyKey: "k1",
          message: "Yes, go ahead.",
          attachments: [{ workspaceId: "w", path: "a.png", fileName: "a.png", mimeType: "image/png", size: 3 }],
        },
      },
    ]);
    expect(calls[0].params).not.toHaveProperty("sessionKey");
  });

  it("makes the entry's other calls with Live arc's params", async () => {
    const { calls, api } = fakeRequest((method) =>
      method === "operator.markNoticesRead" ? { ok: true, payload: { marked: 0, skipped: ["e1"] } } : { ok: true, payload: {} },
    );
    await api.thread("e1", false);
    await api.thread("e1", true);
    await api.respond({ requestId: "e1", answer: "Ship", revision: 4 });
    await api.respond({ requestId: "e1", answer: "Hold" });
    await api.explain("e1");
    await api.dismiss("e1");
    await api.undoDismiss("e1");
    await api.markRead("e1");
    const unread = await api.markUnread("e1");

    expect(calls.map((c) => [c.method, c.params])).toEqual([
      ["operator.inboxThread", { id: "e1" }],
      ["operator.inboxThreadAll", { id: "e1" }],
      ["operator.respondToRequest", { requestId: "e1", answer: "Ship", revision: 4 }],
      ["operator.respondToRequest", { requestId: "e1", answer: "Hold" }],
      ["operator.explainRequest", { requestId: "e1" }],
      ["operator.dismissRequest", { requestId: "e1", undoWindowMs: INBOX_DISMISS_UNDO_MS }],
      ["operator.undoDismiss", { requestId: "e1" }],
      ["operator.markNoticesRead", { requestIds: ["e1"] }],
      ["operator.markNoticesRead", { requestIds: ["e1"], unread: true }],
    ]);
    expect(unread).toEqual({ ok: true, payload: { skipped: true } });
  });
});
