import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildNeedItems } from "../../arc-live/needs.js";
import { KEYS, ROWS } from "../../arc-live/rpc.test-helpers.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  buildInboxFacetCountQuery,
  buildInboxViewQuery,
  classifyInboxItem,
  countInboxFacets,
  INBOX_LIST_PRESETS,
  isInboxView,
  queryInboxView,
} from "./inbox-query.js";
import {
  askOperator,
  markOperatorNoticesRead,
  notifyOpenChat,
  notifyOperator,
  respondToOperatorRequest,
} from "./registry.js";

async function callListRequests(params: Record<string, unknown>): Promise<{
  ok: boolean;
  payload: Record<string, unknown>;
}> {
  let result: { ok: boolean; payload: Record<string, unknown> } | undefined;
  const handler = operatorHandlers["operator.listRequests"];
  await handler?.({
    params,
    client: null as never,
    respond: (ok: boolean, payload?: unknown) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  if (!result) {
    throw new Error("operator.listRequests did not respond");
  }
  return result;
}

describe("unified inbox classification, views, presets, and parity (N-12)", () => {
  beforeEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(":memory:");
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });

  it("classifies every operator_requests item into canonical inbox kinds (question, notice, approval, action)", async () => {
    const q = await askOperator({
      question: "Ship to production?",
      source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
    });
    const approval = await askOperator({
      question: "Approve wire transfer?",
      source: { kind: "flow", runId: "r-app", dispatchId: "d-app", stepName: "approve" },
      kind: "approval",
    });
    const notice = await notifyOperator({
      message: "Backup completed",
      source: { kind: "agent", agentId: "ops" },
    });
    const nudge = await notifyOpenChat({
      message: "Review weekly summary",
      prompt: "Show weekly summary",
      agentId: "main",
    });

    const all = queryInboxView({ view: "bell", limit: 50 }).requests;
    const history = queryInboxView({ view: "alerts-history", limit: 50 }).requests;
    const byId = new Map([...all, ...history].map((r) => [r.id, r]));

    expect(classifyInboxItem(byId.get(q.requestId)!)).toBe("question");
    expect(byId.get(q.requestId)?.inboxKind).toBe("question");

    expect(classifyInboxItem(byId.get(approval.requestId)!)).toBe("approval");
    expect(byId.get(approval.requestId)?.inboxKind).toBe("approval");

    expect(classifyInboxItem(byId.get(notice.requestId)!)).toBe("notice");
    expect(byId.get(notice.requestId)?.inboxKind).toBe("notice");

    expect(classifyInboxItem(byId.get(nudge.requestId)!)).toBe("action");
    expect(byId.get(nudge.requestId)?.inboxKind).toBe("action");
  });

  it("maintains strict parity across Bell, Needs you, Org pop-up, and Alerts History over one shared dataset", async () => {
    const db = getOrchestrationDb();

    // 1. Arc-scoped pending agent question (urgent + reason + options + recommendation)
    const arcQuestion = await askOperator({
      question: "Which database engine?",
      context: "Recommend SQLite.",
      options: ["SQLite", "Postgres"],
      recommendation: "SQLite",
      urgency: "urgent",
      reason: "Migration step is blocked on this choice.",
      source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
    });

    // 2. Non-arc pending agent question
    const outsideQuestion = await askOperator({
      question: "Outside arc question?",
      source: { kind: "agent", agentId: "other", sessionKey: "agent:other:webchat:outside-1" },
    });

    // 3. Pending flow question
    const flowQuestion = await askOperator({
      question: "Confirm invoice #42?",
      source: { kind: "flow", runId: "run-42", dispatchId: "disp-42", stepName: "confirm" },
    });

    // 4. Pending approval
    const approval = await askOperator({
      question: "Approve deploy?",
      source: { kind: "flow", runId: "run-dep", dispatchId: "disp-dep", stepName: "gate" },
      kind: "approval",
    });

    // 5. Pending one-click action
    const actionNudge = await notifyOpenChat({
      message: "Check daily digest",
      prompt: "Summarize today",
      agentId: "main",
    });

    // 6. Unread notice
    const unreadNotice = await notifyOperator({
      message: "Nightly backup succeeded",
      source: { kind: "agent", agentId: "ops" },
    });

    // 7. Read notice (dismissed from bell, stays in history)
    const readNotice = await notifyOperator({
      message: "Older flow notice",
      source: { kind: "flow", runId: "run-n1", dispatchId: "disp-n1", stepName: "notify" },
    });
    markOperatorNoticesRead([readNotice.requestId]);

    // 8. Answered question (settled -> leaves pending views, appears in history)
    const answered = await askOperator({
      question: "Deploy hotfix?",
      source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
    });
    await respondToOperatorRequest({
      requestId: answered.requestId,
      answer: "Yes",
      via: "telegram",
    });

    // 9. Pretend-project pending question (must NEVER leak into real views)
    const pretendRow = await askOperator({
      question: "Harness pretend question?",
      source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
    });
    db.prepare("UPDATE operator_requests SET pretend = 1 WHERE id = ?").run(pretendRow.requestId);

    // --- View 1: Bell (pending + unread notices, excluding read/answered/pretend) ---
    const bell = queryInboxView({ view: "bell", limit: 50, includeCounts: true });
    expect(new Set(bell.requests.map((r) => r.id))).toEqual(
      new Set([
        arcQuestion.requestId,
        outsideQuestion.requestId,
        flowQuestion.requestId,
        approval.requestId,
        actionNudge.requestId,
        unreadNotice.requestId,
      ]),
    );
    expect(bell.counts?.presets).toEqual({
      all: 6,
      questions: 3, // arcQuestion, outsideQuestion, flowQuestion
      notices: 2, // unreadNotice + actionNudge (tagged kind:notice in registry)
      flows: 2, // flowQuestion, approval
      agents: 4, // arcQuestion, outsideQuestion, actionNudge, unreadNotice
    });

    // --- View 2 & 3: Live Arc "Needs you" & Organisation pop-up (Frank's 24 Nov invariant) ---
    const needsQuery = queryInboxView({ view: "needs-you", limit: 50 });
    const orgQuery = queryInboxView({ view: "org-popup", limit: 50 });
    expect(needsQuery.requests.map((r) => r.id)).toEqual(orgQuery.requests.map((r) => r.id));

    const arcNeeds = buildNeedItems({ rows: ROWS, requests: needsQuery.requests, limit: 50 });
    const orgNeeds = buildNeedItems({ rows: ROWS, requests: orgQuery.requests, limit: 50 });
    // ONLY the arc-scoped pending question appears — never outside, flow, action, notice, answered, or pretend.
    expect(arcNeeds.items.map((item) => item.id)).toEqual([arcQuestion.requestId]);
    expect(orgNeeds.items.map((item) => item.id)).toEqual([arcQuestion.requestId]);

    // --- View 4: Admin > Alerts "History" (settled/closed items only, server-side filtered) ---
    const history = queryInboxView({ view: "alerts-history", limit: 50, includeCounts: true });
    expect(new Set(history.requests.map((r) => r.id))).toEqual(
      new Set([unreadNotice.requestId, readNotice.requestId, answered.requestId]),
    );
    expect(history.counts?.presets).toEqual({
      all: 3,
      questions: 1, // answered
      notices: 2, // unreadNotice, readNotice
      flows: 1, // readNotice
      agents: 2, // unreadNotice, answered
    });

    // --- Tag preset filtering over gateway RPC `operator.listRequests` ---
    const flowBellRpc = await callListRequests({ view: "bell", preset: "flows", includeCounts: true });
    expect(flowBellRpc.ok).toBe(true);
    expect(new Set((flowBellRpc.payload.requests as Array<{ id: string }>).map((r) => r.id))).toEqual(
      new Set([flowQuestion.requestId, approval.requestId]),
    );
    expect(flowBellRpc.payload.counts).toMatchObject({ total: 6, presets: { flows: 2 } });

    const flowHistoryRpc = await callListRequests({ view: "alerts-history", preset: "flows" });
    expect(flowHistoryRpc.ok).toBe(true);
    expect((flowHistoryRpc.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([readNotice.requestId]);
  });

  it("supports explicit backward cursor paging (before / hasMore / nextCursor) and zero-scan facet counts", async () => {
    const db = getOrchestrationDb();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const n = await notifyOperator({
        message: `Notice #${i}`,
        source: {
          kind: i % 2 === 0 ? "flow" : "agent",
          ...(i % 2 === 0 ? { runId: `r${i}`, dispatchId: `d${i}`, stepName: "s" } : { agentId: "ops" }),
        } as never,
      });
      // Give distinct timestamps so paging order is strictly deterministic.
      const ts = new Date(Date.UTC(2026, 10, 10, 12, 0, i)).toISOString();
      db.prepare("UPDATE operator_requests SET createdAt = ? WHERE id = ?").run(ts, n.requestId);
      ids.push(n.requestId);
    }

    const page1 = await callListRequests({ view: "alerts-history", limit: 2, includeCounts: true });
    expect(page1.ok).toBe(true);
    expect((page1.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([ids[4], ids[3]]);
    expect(page1.payload.hasMore).toBe(true);
    expect(page1.payload.nextCursor).toEqual({
      createdAt: expect.any(String),
      id: ids[3],
    });

    const page2 = await callListRequests({
      view: "alerts-history",
      limit: 2,
      before: page1.payload.nextCursor,
    });
    expect(page2.ok).toBe(true);
    expect((page2.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([ids[2], ids[1]]);
    expect(page2.payload.hasMore).toBe(true);

    const page3 = await callListRequests({
      view: "alerts-history",
      limit: 2,
      before: page2.payload.nextCursor,
    });
    expect(page3.ok).toBe(true);
    expect((page3.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([ids[0]]);
    expect(page3.payload.hasMore).toBe(false);
    expect(page3.payload.nextCursor).toBeNull();

    // EXPLAIN QUERY PLAN proof for indexed facet count query: zero full table scan.
    const facetTags = INBOX_LIST_PRESETS.map((p) => p.facetTag).filter((t): t is string => Boolean(t));
    for (const view of ["bell", "needs-you", "alerts-history"] as const) {
      const built = buildInboxFacetCountQuery({ view, facetTags });
      const details = (
        db.prepare(`EXPLAIN QUERY PLAN ${built.sql}`).all(...(built.params as string[])) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(details, `Facet query for ${view} must seek operator_request_tags:\n${details}`).toMatch(
        /SEARCH (?:operator_request_tags|t)\b.*USING (?:COVERING )?INDEX/i,
      );
      expect(details, `Facet query for ${view} must not full-scan operator_requests:\n${details}`).not.toMatch(
        /\bSCAN (?:operator_requests|r)\b(?! USING (?:COVERING )?INDEX)/i,
      );
    }

    const facets = countInboxFacets({ view: "alerts-history" });
    expect(facets.total).toBe(5);
    expect(facets.presets.flows).toBe(3);
    expect(facets.presets.agents).toBe(2);
  });

  it("refuses removed alerts-waiting view like any unknown view", async () => {
    expect(isInboxView("alerts-waiting")).toBe(false);

    const rpcResult = await callListRequests({ view: "alerts-waiting" });
    expect(rpcResult.ok).toBe(false);
    expect(rpcResult.payload).toMatchObject({
      error: "invalid_view",
    });
    expect(String(rpcResult.payload.message)).not.toContain("alerts-waiting");

    expect(() => buildInboxViewQuery({ view: "alerts-waiting" as never })).toThrow(/Unknown inbox view/);
  });
});
