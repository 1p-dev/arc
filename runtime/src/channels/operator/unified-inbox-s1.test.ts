import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemInputProvenance } from "../../agents/session-input/system-input-provenance.js";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import { appProjectScope, type AppProjectLookup } from "../../apps/permissions/index.js";
import { buildNeedItems } from "../../arc-live/needs.js";
import { appProjectLookup } from "../../gateway/app-project-lookup.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { ensureOrchestrationSchema } from "../../player-one-db/orchestration-schema.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { resolveTurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { INBOX_ENTRY_FIELD_SPECS, MAX_INBOX_ENTRY_BODY_BYTES, validateInboxBody } from "./entry-fields.js";
import { classifyInboxItem, queryInboxView } from "./inbox-query.js";
import { isOperatorQuestion } from "./question.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  getOperatorRequest,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
  type OperatorRequest,
} from "./registry.js";
import { installOperatorChatBridge, operatorRequestTurnInput, type OperatorChatBridge } from "./request-entries.js";

const REPLY_TARGET_CHAT = "agent:main:subagent:lead-reply-target";
const CREATOR_CHAT = "agent:main:subagent:worker-creator";
const CHILD_CHAT = "agent:main:acp:worker-child";
const SIBLING_CHAT = "agent:main:subagent:worker-sibling";
const STRANGER_CHAT = "agent:main:aa:stranger";
const OPERATOR_MAIN_CHAT = "agent:main:main";
const OTHER_AGENT_CHAT = "agent:other:main";
const PRETEND_CHAT = "agent:main:aa:pretend-harness";

const SESSION_TREE: Record<string, { spawnedBy?: string }> = {
  [REPLY_TARGET_CHAT]: {},
  [CREATOR_CHAT]: { spawnedBy: REPLY_TARGET_CHAT },
  [CHILD_CHAT]: { spawnedBy: CREATOR_CHAT },
  [SIBLING_CHAT]: { spawnedBy: REPLY_TARGET_CHAT },
  [STRANGER_CHAT]: {},
  [OPERATOR_MAIN_CHAT]: {},
  [OTHER_AGENT_CHAT]: {},
  [PRETEND_CHAT]: {},
};

const readTestLineage = (sessionKey: string) => SESSION_TREE[sessionKey];
const testCanReplyToSession = (askingSessionKey: string, replyToSessionKey: string) =>
  isSessionAncestor({ ancestorKey: replyToSessionKey, sessionKey: askingSessionKey, read: readTestLineage }) ||
  isSessionAncestor({ ancestorKey: askingSessionKey, sessionKey: replyToSessionKey, read: readTestLineage });

type DeliveredTurn = Parameters<OperatorChatBridge["deliverTurn"]>[0];

let deliveredTurns: DeliveredTurn[];
let uninstallBridge: (() => void) | undefined;

async function callQuestions(
  params: Record<string, unknown>,
  opts: {
    sessionKey?: string;
    agentId?: string;
    checkWorkspaceLink?: Parameters<typeof createQuestionsTool>[3];
  } = {},
): Promise<Record<string, unknown>> {
  const tool = createQuestionsTool(
    opts.agentId ?? "main",
    opts.sessionKey ?? CREATOR_CHAT,
    { agentId: opts.agentId ?? "main", sessionKey: opts.sessionKey ?? CREATOR_CHAT },
    opts.checkWorkspaceLink ?? (async () => ({ ok: true })),
  );
  const res = await tool.execute("call-1", params);
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

async function callOperatorRpc(
  method: "operator.listRequests" | "operator.getRequest" | "operator.cancelRequest",
  params: Record<string, unknown>,
  client?: unknown,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let result = { ok: false, payload: {} as Record<string, unknown> };
  await operatorHandlers[method]({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-15T00:00:00.000Z"));
  setOrchestrationDbPathForTests(":memory:");
  resetInboxWritingGateForTests();
  for (const session of [
    REPLY_TARGET_CHAT,
    CREATOR_CHAT,
    CHILD_CHAT,
    SIBLING_CHAT,
    STRANGER_CHAT,
    OPERATOR_MAIN_CHAT,
    OTHER_AGENT_CHAT,
    PRETEND_CHAT,
  ]) {
    markInboxWritingSkillConfirmedForTests(session);
  }
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  deliveredTurns = [];
  registerNotificationChannel(
    createWebUiNotificationChannel({
      emitAlert: () => undefined,
      hasConnectedBrowser: () => false,
    }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === PRETEND_CHAT);
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (turn) => {
      deliveredTurns.push(turn);
    },
    chatTitle: (key) => (key === REPLY_TARGET_CHAT ? "Reply Target" : "Creator Chat"),
    canReplyToSession: testCanReplyToSession,
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  resetInboxWritingGateForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOperatorPretendOrigin(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("unified inbox step 1: schema migration & entry fields", () => {
  it("migrates a pre-step-1 operator_requests table idempotently without disturbing existing rows", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE operator_requests (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          question TEXT NOT NULL,
          context TEXT,
          source TEXT NOT NULL,
          urgency TEXT NOT NULL DEFAULT 'normal',
          channels TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'pending',
          answer TEXT,
          answeredAt TEXT,
          answeredVia TEXT,
          answeredFrom TEXT,
          createdAt TEXT NOT NULL,
          deadline TEXT,
          timedOutAt TEXT,
          cancelledAt TEXT,
          cancelReason TEXT
        );
        INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('old-1', 'tok-1', 'Legacy question?', '{"kind":"agent","agentId":"main"}', '2026-11-01T00:00:00.000Z');
      `);
      ensureOrchestrationSchema(db);
      ensureOrchestrationSchema(db);

      const cols = (db.prepare("PRAGMA table_info(operator_requests)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      for (const spec of INBOX_ENTRY_FIELD_SPECS) {
        expect(cols).toContain(spec.column);
      }
      for (const lifecycleCol of ["dismissedAt", "dismissedVia", "dismissedFrom", "closedAt", "outcome"]) {
        expect(cols).toContain(lifecycleCol);
      }
      const row = db
        .prepare(
          "SELECT id, question, tagline, body, priority, replyTo, people, optionEffects FROM operator_requests WHERE id = 'old-1'",
        )
        .get() as Record<string, unknown>;
      expect(row).toEqual({
        id: "old-1",
        question: "Legacy question?",
        tagline: null,
        body: null,
        priority: null,
        replyTo: null,
        people: null,
        optionEffects: null,
      });
    } finally {
      db.close();
    }
  });

  it("writes an entry with every field through questions and reads it back on getRequest, listRequests and inbox-query", async () => {
    const body = [
      { kind: "cards", recipe: "summary", data: { heading: "Release 4.1", score: 98 } },
      { kind: "html", workspacePath: "ws-docs/reports/release.html", title: "Release report" },
      { kind: "url", href: "https://example.com/release", title: "Staging" },
      { kind: "mockup", workspacePath: "workspace://ws-docs/mocks/inbox.html" },
    ];
    const asked = await callQuestions({
      action: "ask",
      question: "Approve release 4.1?",
      tagline: "Release 4.1 is green and ready for sign-off",
      context: "All checks passed in CI.",
      body,
      priority: "high",
      urgency: "normal",
      replyTo: REPLY_TARGET_CHAT,
      people: ["contact-alice", "contact-bob"],
      options: [
        { label: "Approve", effect: "Publishes release 4.1 to staging" },
        { label: "Hold", effect: "Keeps 4.0 live until tomorrow" },
      ],
      recommendation: "Approve",
      tags: ["release-4.1", "deploy"],
    });
    expect(asked.ok).toBe(true);
    const requestId = String(asked.requestId);

    const fetched = await callOperatorRpc("operator.getRequest", { requestId });
    expect(fetched.ok).toBe(true);
    const req = fetched.payload.request as OperatorRequest;
    expect(req).toMatchObject({
      id: requestId,
      question: "Approve release 4.1?",
      tagline: "Release 4.1 is green and ready for sign-off",
      body,
      priority: "high",
      replyTo: REPLY_TARGET_CHAT,
      people: ["contact-alice", "contact-bob"],
      options: ["Approve", "Hold"],
      optionEffects: {
        Approve: "Publishes release 4.1 to staging",
        Hold: "Keeps 4.0 live until tomorrow",
      },
      recommendation: "Approve",
    });
    expect(req.tags).toContain("release-4.1");
    expect(req.tags).toContain("deploy");
    expect(req.tags).toContain("kind:question");

    // Visible on both operator.listRequests (plain & view: "bell") and inbox-query.
    const listed = await callOperatorRpc("operator.listRequests", { view: "bell", status: "pending" });
    expect(listed.ok).toBe(true);
    const bellItem = (listed.payload.requests as OperatorRequest[]).find((r) => r.id === requestId);
    expect(bellItem).toMatchObject({
      tagline: "Release 4.1 is green and ready for sign-off",
      priority: "high",
      replyTo: REPLY_TARGET_CHAT,
      people: ["contact-alice", "contact-bob"],
      optionEffects: {
        Approve: "Publishes release 4.1 to staging",
        Hold: "Keeps 4.0 live until tomorrow",
      },
    });

    // Old rows without new fields stay clean and omit all new keys.
    const legacy = await askOperator({
      question: "Plain legacy ask",
      source: { kind: "flow", runId: "run-1", dispatchId: "d-1", stepName: "step" },
    });
    const legacyRow = getOperatorRequest(legacy.requestId);
    expect(legacyRow).not.toBeNull();
    expect("tagline" in legacyRow!).toBe(false);
    expect("body" in legacyRow!).toBe(false);
    expect("priority" in legacyRow!).toBe(false);
    expect("replyTo" in legacyRow!).toBe(false);
    expect("people" in legacyRow!).toBe(false);
    expect("optionEffects" in legacyRow!).toBe(false);
  });

  it("enforces body 64 KB cap, rejects inline HTML/traversal/bad URLs, rejects reserved tags, and checks workspace access", async () => {
    // 64 KB cap
    const oversized = { kind: "cards", recipe: "big", data: { blob: "x".repeat(MAX_INBOX_ENTRY_BODY_BYTES + 100) } };
    expect(validateInboxBody(oversized)).toMatchObject({ ok: false, error: "body_too_large" });

    // Inline HTML property rejected
    const inlineProp = await callQuestions({
      action: "ask",
      question: "Review page?",
      body: { kind: "html", html: "<h1>Hi</h1>", workspacePath: "ws/page.html" },
    });
    expect(inlineProp).toMatchObject({ ok: false, error: "inline_html_not_allowed" });

    // Inline HTML smuggled in workspacePath rejected
    const inlineInPath = await callQuestions({
      action: "ask",
      question: "Review mockup?",
      body: { kind: "mockup", workspacePath: "<script>alert(1)</script>" },
    });
    expect(inlineInPath).toMatchObject({ ok: false, error: "inline_html_not_allowed" });

    // Path traversal rejected
    const traversal = await callQuestions({
      action: "ask",
      question: "Review file?",
      body: { kind: "html", workspacePath: "ws/../secrets.html" },
    });
    expect(traversal).toMatchObject({ ok: false, error: "invalid_workspace_path" });

    // Unsafe URL protocol rejected
    const jsUrl = await callQuestions({
      action: "ask",
      question: "Check link?",
      body: { kind: "url", href: "javascript:alert(1)" },
    });
    expect(jsUrl).toMatchObject({ ok: false, error: "invalid_body_url" });

    // Reserved fixed tag namespace rejected
    const reservedTag = await callQuestions({
      action: "ask",
      question: "Spoof tag?",
      tags: ["kind:approval"],
    });
    expect(reservedTag).toMatchObject({ ok: false, error: "invalid_tags" });

    // Workspace access check enforced on body.workspacePath
    const denied = await callQuestions(
      {
        action: "ask",
        question: "View secret report?",
        body: { kind: "html", workspacePath: "other-ws/private.html" },
      },
      {
        checkWorkspaceLink: async (link) =>
          link.workspaceId === "other-ws"
            ? { ok: false, code: "workspace_denied", message: "No access to other-ws" }
            : { ok: true },
      },
    );
    expect(denied).toMatchObject({ ok: false, error: "workspace_access_denied" });
  });

  it("allows replyTo session to update and list the entry while refusing unrelated chats", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Initial title",
      replyTo: REPLY_TARGET_CHAT,
      priority: "low",
    });
    const requestId = String(asked.requestId);

    // replyTo sees it in list and can update it
    const listed = await callQuestions({ action: "list" }, { sessionKey: REPLY_TARGET_CHAT });
    expect((listed.questions as Array<{ requestId: string }>).map((q) => q.requestId)).toContain(requestId);

    const updated = await callQuestions(
      {
        action: "update",
        requestId,
        tagline: "Updated by reply target",
        priority: "high",
        tags: ["triaged"],
      },
      { sessionKey: REPLY_TARGET_CHAT },
    );
    expect(updated).toEqual({ ok: true, requestId });
    expect(getOperatorRequest(requestId)).toMatchObject({
      tagline: "Updated by reply target",
      priority: "high",
    });
    expect(getOperatorRequest(requestId)?.tags).toContain("triaged");

    // Unrelated chat gets not_found
    const stranger = await callQuestions(
      { action: "update", requestId, tagline: "Hijacked" },
      { sessionKey: STRANGER_CHAT },
    );
    expect(stranger).toMatchObject({ ok: false, error: "not_found" });
  });
});

describe("unified inbox step 1: inform, close, pretend & bell/history views", () => {
  it("inform writes a kind:info entry matching notifyOperator shape, shows in bell, and moves to history on dismiss", async () => {
    const informed = await callQuestions({
      action: "inform",
      question: "Nightly backup finished",
      tagline: "All 3 workspaces backed up with 0 warnings",
      priority: "low",
      urgency: "low",
      body: { kind: "url", href: "https://example.com/backup/42" },
      people: ["contact-ops"],
      tags: ["backups"],
    });
    expect(informed).toMatchObject({ ok: true, kind: "info", urgency: "low" });
    const requestId = String(informed.requestId);

    const row = getOperatorRequest(requestId)!;
    expect(row.status).toBe("cancelled");
    expect(row.cancelReason).toBe("info_only");
    expect(row.expectReply).toBe(false);
    expect(row.unread).toBe(true);
    expect(row.tags).toContain("kind:info");
    expect(row.tags).toContain("backups");
    expect(row.tagline).toBe("All 3 workspaces backed up with 0 warnings");
    expect(classifyInboxItem(row)).toBe("notice");
    expect(isOperatorQuestion(row)).toBe(false);

    // Appears in bell view while unread
    const bellBefore = queryInboxView({ view: "bell" });
    expect(bellBefore.requests.some((r) => r.id === requestId)).toBe(true);

    // Dismissing transitions to dismissed, removes from bell, places in alerts-history, and notifies replyTo
    const dismissed = await dismissOperatorRequest({ requestId, via: "in-app" });
    expect(dismissed.ok).toBe(true);
    expect(dismissed.request?.status).toBe("dismissed");

    const bellAfter = queryInboxView({ view: "bell" });
    expect(bellAfter.requests.some((r) => r.id === requestId)).toBe(false);

    const history = queryInboxView({ view: "alerts-history" });
    expect(history.requests.find((r) => r.id === requestId)?.status).toBe("dismissed");

    expect(deliveredTurns).toHaveLength(1);
    expect(deliveredTurns[0].sessionKey).toBe(CREATOR_CHAT);
    expect(deliveredTurns[0].input.data).toMatchObject({ event: "dismissed", requestId, via: "in-app" });
    expect(deliveredTurns[0].input.text).toMatch(/dismissed/i);
    expect(deliveredTurns[0].input.text).toContain("in the Arc app");
  });

  it("keeps pretend entries out of default bell while showing them with includePretend: true", async () => {
    const pretendAsk = await callQuestions(
      {
        action: "ask",
        question: "Pretend Harness Testing entry?",
        tagline: "Pretend one-liner",
        priority: "normal",
        tags: ["harness-check"],
      },
      { sessionKey: PRETEND_CHAT },
    );
    expect(pretendAsk.ok).toBe(true);
    const requestId = String(pretendAsk.requestId);

    // Default bell & RPC omit pretend rows.
    const defaultBell = queryInboxView({ view: "bell" });
    expect(defaultBell.requests.some((r) => r.id === requestId)).toBe(false);

    // includePretend: true surfaces the full entry in bell and needs-you
    const pretendBell = queryInboxView({ view: "bell", includePretend: true });
    expect(pretendBell.requests.find((r) => r.id === requestId)).toMatchObject({
      tagline: "Pretend one-liner",
      priority: "normal",
      pretend: true,
    });
    const pretendNeeds = queryInboxView({ view: "needs-you", includePretend: true });
    expect(pretendNeeds.requests.some((r) => r.id === requestId)).toBe(true);
  });

  it("excludes dismissed and closed entries from isOperatorQuestion and arc.needs while keeping them in alerts-history", async () => {
    const a = await callQuestions({ action: "ask", question: "Entry A?" });
    const b = await callQuestions({ action: "ask", question: "Entry B?" });
    const idA = String(a.requestId);
    const idB = String(b.requestId);

    await dismissOperatorRequest({ requestId: idA, via: "in-app" });
    await callQuestions({ action: "close", requestId: idB, outcome: "Handled directly in chat" });

    const reqA = getOperatorRequest(idA)!;
    const reqB = getOperatorRequest(idB)!;
    expect(reqA.status).toBe("dismissed");
    expect(reqB.status).toBe("closed");
    expect(reqB.outcome).toBe("Handled directly in chat");
    expect(isOperatorQuestion(reqA)).toBe(false);
    expect(isOperatorQuestion(reqB)).toBe(false);

    const needs = buildNeedItems({
      rows: [{ key: CREATOR_CHAT, label: "Creator", displayName: "Creator" } as never],
      requests: [reqA, reqB],
      limit: 50,
    });
    expect(needs.items).toEqual([]);

    const history = queryInboxView({ view: "alerts-history" });
    const ids = history.requests.map((r) => [r.id, r.status]);
    expect(ids).toContainEqual([idA, "dismissed"]);
    expect(ids).toContainEqual([idB, "closed"]);
  });

  it("keeps answered_here working as an alias path and operator_notify untouched", async () => {
    const asked = await callQuestions({ action: "ask", question: "Pick one?", options: ["Yes", "No"] });
    const requestId = String(asked.requestId);
    const answered = await callQuestions({ action: "answered_here", requestId, answer: "Yes" });
    expect(answered).toEqual({ ok: true, requestId, status: "answered", answer: "Yes" });
    expect(getOperatorRequest(requestId)?.status).toBe("answered");

    const notice = await notifyOperator({
      message: "Legacy notice",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const noticeRow = getOperatorRequest(notice.requestId)!;
    expect(noticeRow.tags).toContain("kind:notice");
    expect(noticeRow.unread).toBe(true);
  });
});

describe("unified inbox step 1: every outcome delivered to replyTo with where it happened", () => {
  it("routes answered, dismissed, closed, expired and withdrawn outcomes to an overridden replyTo session", async () => {
    // 1. Answered
    const q1 = await callQuestions({ action: "ask", question: "Q1?", replyTo: REPLY_TARGET_CHAT });
    await respondToOperatorRequest({ requestId: String(q1.requestId), answer: "Go ahead", via: "telegram" });

    // 2. Dismissed
    const q2 = await callQuestions({ action: "ask", question: "Q2?", replyTo: REPLY_TARGET_CHAT });
    await dismissOperatorRequest({ requestId: String(q2.requestId), via: "in-app", reason: "Not needed" });

    // 3. Closed by creator (different from replyTo -> replyTo is notified)
    const q3 = await callQuestions({ action: "ask", question: "Q3?", replyTo: REPLY_TARGET_CHAT });
    await callQuestions({ action: "close", requestId: String(q3.requestId), outcome: "Resolved via PR #99" });

    // 4. Expired
    const q4 = await callQuestions({
      action: "ask",
      question: "Q4?",
      replyTo: REPLY_TARGET_CHAT,
      expiresInMinutes: 10,
    });
    vi.advanceTimersByTime(11 * 60_000);
    await timeoutPastDeadline();

    // 5. Withdrawn by creator (different from replyTo -> replyTo is notified)
    const q5 = await callQuestions({ action: "ask", question: "Q5?", replyTo: REPLY_TARGET_CHAT });
    await callQuestions({ action: "withdraw", requestId: String(q5.requestId), reason: "out_of_date" });

    expect(deliveredTurns).toHaveLength(5);
    for (const turn of deliveredTurns) {
      expect(turn.sessionKey).toBe(REPLY_TARGET_CHAT);
    }

    const byReq = new Map(deliveredTurns.map((t) => [String(t.input.data.requestId), t]));

    expect(byReq.get(String(q1.requestId))?.input.data).toMatchObject({ event: "answered", via: "telegram" });
    expect(byReq.get(String(q1.requestId))?.input.text).toContain("on telegram");

    expect(byReq.get(String(q2.requestId))?.input.data).toMatchObject({ event: "dismissed", via: "in-app" });
    expect(byReq.get(String(q2.requestId))?.input.text).toMatch(/dismissed/i);
    expect(byReq.get(String(q2.requestId))?.input.text).toContain("in the Arc app");

    expect(byReq.get(String(q3.requestId))?.input.data).toMatchObject({ event: "closed", via: "chat" });
    expect(byReq.get(String(q3.requestId))?.input.text).toContain("Resolved via PR #99");

    expect(byReq.get(String(q4.requestId))?.input.data).toMatchObject({ event: "expired" });
    expect(byReq.get(String(q4.requestId))?.input.text).toMatch(/expired/i);

    expect(byReq.get(String(q5.requestId))?.input.data).toMatchObject({ event: "withdrawn", via: "chat" });
    expect(byReq.get(String(q5.requestId))?.input.text).toMatch(/withdrawn/i);
  });

  it("skips self-echo when closing or withdrawing from replyTo itself, but delivers when cancelled externally", async () => {
    const qSelfClose = await callQuestions({ action: "ask", question: "Self close?" });
    await callQuestions({ action: "close", requestId: String(qSelfClose.requestId), outcome: "Done here" });

    const qSelfWithdraw = await callQuestions({ action: "ask", question: "Self withdraw?" });
    await callQuestions({ action: "withdraw", requestId: String(qSelfWithdraw.requestId), reason: "out_of_date" });

    expect(deliveredTurns).toHaveLength(0);

    // External cancel via operator.cancelRequest notifies replyTo
    const qExternalCancel = await callQuestions({ action: "ask", question: "External cancel?" });
    await cancelOperatorRequest({
      requestId: String(qExternalCancel.requestId),
      reason: "cancelled_by_operator",
      via: "in-app",
    });
    expect(deliveredTurns).toHaveLength(1);
    expect(deliveredTurns[0].sessionKey).toBe(CREATOR_CHAT);
    expect(deliveredTurns[0].input.data).toMatchObject({ event: "withdrawn", via: "in-app" });
    expect(deliveredTurns[0].input.origin).toBe("api");
  });
});

describe("unified inbox step 1: replyTo tree authority, cross-session origin, and pretend fence", () => {
  it("refuses out-of-tree replyTo targets (agent:main:main, other agent, sibling, unknown) on ask, inform, update, and replace", async () => {
    const forbidden = [OPERATOR_MAIN_CHAT, OTHER_AGENT_CHAT, SIBLING_CHAT, STRANGER_CHAT, "agent:main:aa:nonexistent"];
    for (const target of forbidden) {
      const asked = await callQuestions({ action: "ask", question: "Out of tree?", replyTo: target });
      expect(asked.ok, `ask ${target}`).toBe(false);
      expect(asked.error).toBe("invalid_reply_to");

      const informed = await callQuestions({ action: "inform", question: "Out of tree info", replyTo: target });
      expect(informed.ok, `inform ${target}`).toBe(false);
      expect(informed.error).toBe("invalid_reply_to");
    }

    // Valid ask, then attempt update and replace to out-of-tree target
    const valid = await callQuestions({ action: "ask", question: "In tree?", replyTo: CHILD_CHAT });
    expect(valid.ok).toBe(true);
    const id = String(valid.requestId);

    const badUpdate = await callQuestions({ action: "update", requestId: id, replyTo: OPERATOR_MAIN_CHAT });
    expect(badUpdate.ok).toBe(false);
    expect(badUpdate.error).toBe("invalid_reply_to");
    expect(getOperatorRequest(id)?.replyTo).toBe(CHILD_CHAT);

    const badReplace = await callQuestions({
      action: "replace",
      requestId: id,
      question: "Replaced?",
      replyTo: OTHER_AGENT_CHAT,
    });
    expect(badReplace.ok).toBe(false);
    expect(badReplace.error).toBe("invalid_reply_to");

    // In-tree lead chain, child, and self are all allowed
    expect((await callQuestions({ action: "ask", question: "To lead?", replyTo: REPLY_TARGET_CHAT })).ok).toBe(true);
    expect((await callQuestions({ action: "ask", question: "To child?", replyTo: CHILD_CHAT })).ok).toBe(true);
    expect((await callQuestions({ action: "ask", question: "To self?", replyTo: CREATOR_CHAT })).ok).toBe(true);
  });

  it("fails closed on cross-session replyTo when no session-tree checker is installed", async () => {
    uninstallBridge?.();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async (turn) => {
        deliveredTurns.push(turn);
      },
      chatTitle: () => "No Checker",
    });
    const refused = await callQuestions({ action: "ask", question: "No checker?", replyTo: REPLY_TARGET_CHAT });
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe("invalid_reply_to");
    // Self replyTo still works without a tree lookup
    expect((await callQuestions({ action: "ask", question: "Self ok?", replyTo: CREATOR_CHAT })).ok).toBe(true);
  });

  it("never stamps operator origin on cross-session replyTo answers, and gives closed/withdrawn explicit non-operator origin", async () => {
    // 1. Operator answer to an in-tree replyTo !== creator MUST NOT carry origin "operator"
    const qAns = await callQuestions({ action: "ask", question: "Cross-session answer?", replyTo: REPLY_TARGET_CHAT });
    expect(qAns.ok).toBe(true);
    await respondToOperatorRequest({
      requestId: String(qAns.requestId),
      answer: "Approved",
      via: "in-app",
      answeredAsOperator: true,
    });
    const ansTurn = deliveredTurns.at(-1)!;
    expect(ansTurn.sessionKey).toBe(REPLY_TARGET_CHAT);
    expect(ansTurn.input.origin).toBe("api");

    // Prove end-to-end through operatorRequestTurnInput -> systemInputProvenance -> resolveTurnOrigin
    // that it never inherits a target chat's previous operator turn.
    const queuedInput = operatorRequestTurnInput(ansTurn.input);
    const { inputProvenance } = systemInputProvenance(queuedInput);
    expect(inputProvenance?.origin).toBe("api");
    const resolved = resolveTurnOrigin({
      messageOrigin: inputProvenance?.origin,
      fromAnotherSession: false,
      systemEntry: true,
      lastTurnOrigin: "operator",
      lastTurnRecorded: true,
      entry: { provenanceKind: inputProvenance?.kind },
    });
    expect(resolved.origin).toBe("api");
    expect(turnIsInside(resolved)).toBe(false);

    // 2. Agent close and withdraw carry explicit non-operator origin ("api"), never undefined
    const qClose = await callQuestions({ action: "ask", question: "Close origin?", replyTo: REPLY_TARGET_CHAT });
    await callQuestions({ action: "close", requestId: String(qClose.requestId), outcome: "Done" });
    expect(deliveredTurns.at(-1)?.input.data).toMatchObject({ event: "closed" });
    expect(deliveredTurns.at(-1)?.input.origin).toBe("api");

    const qWithdraw = await callQuestions({ action: "ask", question: "Withdraw origin?", replyTo: REPLY_TARGET_CHAT });
    await callQuestions({ action: "withdraw", requestId: String(qWithdraw.requestId), reason: "out_of_date" });
    expect(deliveredTurns.at(-1)?.input.data).toMatchObject({ event: "withdrawn" });
    expect(deliveredTurns.at(-1)?.input.origin).toBe("api");
  });

  it("places both asking chat and replyTo through appProjectLookup.sessionOfRequest so pretend apps cannot reach outside", async () => {
    const PRETEND_PROJECT = "pppppppp-0000-4000-8000-00000000000a";
    const REAL_PROJECT = "rrrrrrrr-0000-4000-8000-00000000000b";
    const asked = await askOperator({
      question: "Pretend row with real replyTo",
      source: { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT },
      replyTo: REPLY_TARGET_CHAT,
    });
    const placed = appProjectLookup.sessionOfRequest?.(asked.requestId);
    expect(placed).toEqual([PRETEND_CHAT, REPLY_TARGET_CHAT]);

    const pretendLookup: AppProjectLookup = {
      projectOfSession: (key) => (key === PRETEND_CHAT ? PRETEND_PROJECT : REAL_PROJECT),
      canonicalSessionKey: (key) => key.trim().toLowerCase(),
      jobInProject: () => false,
      isProject: (id) => id === PRETEND_PROJECT || id === REAL_PROJECT,
      isPretendProject: (id) => id === PRETEND_PROJECT,
      sessionOfRequest: appProjectLookup.sessionOfRequest,
    };
    const pretendAppClient = {
      internal: {
        app: {
          source: "arc",
          name: "arc-live",
          scopeProjectId: PRETEND_PROJECT,
          credential: `appcred_${"c".repeat(32)}`, // secret-scan-ok -- test mark
        } as AppConnectionMark,
      },
    };
    for (const method of ["operator.respondToRequest", "operator.dismissRequest"] as const) {
      const decision = appProjectScope(
        method,
        { requestId: asked.requestId, answer: "yes" },
        pretendAppClient,
        pretendLookup,
        { project: PRETEND_PROJECT },
      );
      expect(decision.ok, method).toBe(false);
    }
  });
});
