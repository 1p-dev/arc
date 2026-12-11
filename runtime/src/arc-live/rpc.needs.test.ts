import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveRequiredOperatorScopeForMethod } from "../gateway/method-scopes.js";
import { NEEDS_SCAN_ROWS } from "./deps.js";
import { ARC_LIVE_METHODS, createArcLiveHandlers } from "./rpc.js";
import { backendTool, call, DIVISION, inboxRequest, KEYS, liveDeps, teamRow } from "./rpc.test-helpers.js";

/**
 * `arc.needs`: the questions in the arc that wait for the operator, read from
 * the operator inbox and not from the journal. The one rule for "Needs you":
 * every page that shows it draws this answer.
 */

const NEEDS = ARC_LIVE_METHODS.needs;

/**
 * The answer both pages are tested against (`ui/src/test/arc-views-parity.test.ts` feeds it to the organisation pop-up
 * and to the live arc app): the server builds exactly this from the inbox below, so a change to the answer's shape
 * fails here until the file is brought in line, and the pages' test then runs on the new shape.
 */
const FIXTURE = JSON.parse(
  readFileSync(new URL("./arc-needs.answer.fixture.json", import.meta.url), "utf8"),
) as unknown;

describe("arc.needs", () => {
  it("lists the questions the arc's chats asked the operator, oldest first, with who asked and their division", async () => {
    const { deps } = await liveDeps([], {
      requests: [
        inboxRequest({
          id: "req-late",
          question: "Which database?",
          context: "I recommend SQLite. With no answer I keep SQLite.",
          options: ["SQLite", "Postgres"],
          urgency: "urgent",
          reason: "Migration cannot start without a database choice.",
          source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
          createdAt: "2026-11-24T10:05:00.000Z",
          deadline: "2026-11-25T10:05:00.000Z",
        }),
        inboxRequest({
          id: "req-early",
          question: "Ship it?",
          source: { kind: "agent", agentId: "main", sessionKey: KEYS.mgr },
          createdAt: "2026-11-24T10:01:00.000Z",
        }),
      ],
    });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toEqual({
      ok: true,
      rootKey: KEYS.main,
      truncated: false,
      items: [
        {
          id: "req-early",
          sessionKey: KEYS.mgr,
          label: "ui-manager",
          divisionId: DIVISION,
          divisionName: "Arc UI",
          question: "Ship it?",
          context: null,
          options: [],
          urgency: "normal",
          since: Date.parse("2026-11-24T10:01:00.000Z"),
          deadline: null,
        },
        {
          id: "req-late",
          sessionKey: KEYS.w1,
          label: "login-form",
          divisionId: DIVISION,
          divisionName: "Arc UI",
          question: "Which database?",
          context: "I recommend SQLite. With no answer I keep SQLite.",
          options: ["SQLite", "Postgres"],
          urgency: "urgent",
          reason: "Migration cannot start without a database choice.",
          since: Date.parse("2026-11-24T10:05:00.000Z"),
          deadline: Date.parse("2026-11-25T10:05:00.000Z"),
        },
      ],
    });
  });

  it("uses stored division display names on need items while keeping division ids intact", async () => {
    const { deps } = await liveDeps([], {
      requests: [
        inboxRequest({
          id: "req-platform",
          question: "Ship Platform?",
          source: { kind: "agent", agentId: "main", sessionKey: KEYS.mgr },
          createdAt: "2026-11-24T10:01:00.000Z",
        }),
      ],
    });
    deps.readDivisionNames = (rootKey) => (rootKey === KEYS.main ? new Map([[DIVISION, "Platform"]]) : new Map());
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toMatchObject({
      ok: true,
      items: [{ id: "req-platform", divisionId: DIVISION, divisionName: "Platform" }],
    });
  });

  it("builds, from the inbox, the answer the pages' tests read", async () => {
    const { deps } = await liveDeps(
      [
        {
          sessionKey: KEYS.w1,
          at: 100,
          status: "waiting",
          taskId: "B-1",
          urgency: "major",
          note: "Postgres or SQLite?",
        },
      ],
      {
        requests: [
          inboxRequest({
            id: "req-db",
            question: "Which database should the form's drafts use?",
            source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 },
            createdAt: "2026-11-24T10:05:00.000Z",
          }),
          inboxRequest({
            id: "req-ship",
            question: "Ship the login form?",
            context: "I recommend Ship: the tests pass. With no answer I hold the release.",
            options: ["Ship", "Hold"],
            recommendation: "Ship",
            urgency: "urgent",
            reason: "Release window closes in 30 minutes.",
            source: { kind: "agent", agentId: "main", sessionKey: KEYS.mgr },
            createdAt: "2026-11-24T10:01:00.000Z",
            deadline: "2026-11-25T10:01:00.000Z",
            explainRequestedAt: "2026-11-24T10:03:00.000Z",
          }),
          inboxRequest({
            id: "req-elsewhere",
            source: { kind: "agent", agentId: "other", sessionKey: "agent:other:main" },
          }),
        ],
      },
    );
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toEqual(FIXTURE);
  });

  it("never carries a request's token, which could answer it", async () => {
    const { deps } = await liveDeps([], { requests: [inboxRequest()] });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect(JSON.stringify(answer.payload)).not.toContain("token-for-tests");
  });

  it("is not a journal entry: a task waiting in the journal is listed by arc.waiting and is no question", async () => {
    const { deps } = await liveDeps([
      { sessionKey: KEYS.w1, at: 100, status: "waiting", taskId: "B-1", urgency: "major", note: "Postgres or SQLite?" },
      { sessionKey: KEYS.mgr, at: 200, status: "blocked", taskId: "T-2", note: "no deploy key" },
    ]);
    const handlers = createArcLiveHandlers(() => deps);
    const needs = await call(handlers, NEEDS, { sessionKey: KEYS.main });
    const waiting = await call(handlers, ARC_LIVE_METHODS.waiting, { sessionKey: KEYS.main });
    expect(needs.payload).toMatchObject({ ok: true, items: [] });
    expect((waiting.payload as { items: unknown[] }).items).toHaveLength(2);
  });

  it("leaves out what is not a question waiting for the operator", async () => {
    const { deps } = await liveDeps([], {
      requests: [
        inboxRequest({ id: "answered", status: "answered" }),
        inboxRequest({ id: "cancelled", status: "cancelled" }),
        inboxRequest({ id: "timed-out", status: "timed_out" }),
        inboxRequest({ id: "bell", expectReply: false }),
        inboxRequest({ id: "nudge", action: { kind: "open_chat", prompt: "Look at this" } }),
        inboxRequest({ id: "flow", source: { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" } }),
        inboxRequest({ id: "harness", source: { kind: "harness", contactId: "c", displayName: "Claude Code" } }),
        inboxRequest({ id: "no-chat", source: { kind: "agent", agentId: "main" } }),
        inboxRequest({
          id: "other-arc",
          source: { kind: "agent", agentId: "other", sessionKey: "agent:other:subagent:x" },
        }),
        inboxRequest({ id: "old-row", expectReply: undefined }),
        inboxRequest({ id: "asked", expectReply: true }),
      ],
    });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect((answer.payload as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([
      "old-row",
      "asked",
    ]);
  });

  it("caps the list at the limit and says it did", async () => {
    const { deps } = await liveDeps([], { requests: [1, 2, 3].map(() => inboxRequest()) });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.w1, limit: 2 },
    );
    const payload = answer.payload as { items: unknown[]; truncated: boolean };
    expect(payload.items).toHaveLength(2);
    expect(payload.truncated).toBe(true);
  });

  it("says the list may be short when the inbox read stopped at its ceiling, and walks one row past it to know", async () => {
    const requests = Array.from({ length: NEEDS_SCAN_ROWS + 1 }, () => inboxRequest());
    const { deps, inboxReads } = await liveDeps([], { requests });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main, limit: 200 },
    );
    expect(inboxReads).toEqual([NEEDS_SCAN_ROWS + 1]);
    expect(answer.payload).toMatchObject({ ok: true, truncated: true });
  });

  it("says the list may be short when the tree itself was cut", async () => {
    const { deps } = await liveDeps([], { truncated: true });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toMatchObject({ ok: true, items: [], truncated: true });
  });

  it("answers unknown_session for a chat the catalogue does not hold, and reads no inbox for it", async () => {
    const { deps, inboxReads } = await liveDeps([], { requests: [inboxRequest()] });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: "agent:main:subagent:ghost" },
    );
    expect(answer).toMatchObject({ ok: true, payload: { ok: false, code: "unknown_session" } });
    expect(inboxReads).toEqual([]);
  });

  it.each([
    ["no sessionKey", {}],
    ["a parameter it does not take", { sessionKey: KEYS.main, status: "pending" }],
    ["a limit past the ceiling", { sessionKey: KEYS.main, limit: 201 }],
    ["a limit that is text", { sessionKey: KEYS.main, limit: "5" }],
  ])("refuses %s as an invalid request", async (_what, params) => {
    const { deps, asked, inboxReads } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      params,
    );
    expect(answer.ok).toBe(false);
    expect(asked).toEqual([]);
    expect(inboxReads).toEqual([]);
  });

  it("answers an agent's own call, as operator.listRequests does", async () => {
    const { deps } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      NEEDS,
      { sessionKey: KEYS.main },
      backendTool,
    );
    expect(answer.ok).toBe(true);
  });

  it("takes the write scope of the inbox it reads, not the read scope of the tree", () => {
    expect(resolveRequiredOperatorScopeForMethod(NEEDS)).toBe("operator.write");
    expect(resolveRequiredOperatorScopeForMethod("operator.listRequests")).toBe("operator.write");
    expect(resolveRequiredOperatorScopeForMethod(ARC_LIVE_METHODS.waiting)).toBe("operator.read");
  });
});

describe("arc.needs and the requests a pretend project raised (D-1127)", () => {
  const PRETEND_KEY = "agent:main:aa:pretend";
  const FOR_REAL = inboxRequest({ question: "Real?", source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1 } });
  const FOR_PRETEND = inboxRequest({
    question: "Pretend?",
    source: { kind: "agent", agentId: "main", sessionKey: PRETEND_KEY },
  });
  const PRETEND_ROWS = [teamRow(PRETEND_KEY, { rootKey: PRETEND_KEY, displayName: "Harness Testing" })];

  /** The real arc's tree for its chats, and the pretend project's own tree for its chat. */
  async function handlers(asked: boolean[] = []) {
    const { deps } = await liveDeps([], {
      requests: [FOR_REAL, FOR_PRETEND],
      pretendChats: [PRETEND_KEY],
      pretendRequests: [FOR_PRETEND.id],
    });
    return createArcLiveHandlers(() => ({
      ...deps,
      readTree: (key, limit) =>
        key === PRETEND_KEY
          ? { rootKey: PRETEND_KEY, rows: PRETEND_ROWS, truncated: false }
          : deps.readTree(key, limit),
      pendingRequests: (limit, includePretend) => {
        asked.push(includePretend);
        return deps.pendingRequests(limit, includePretend);
      },
    }));
  }

  const idsOf = (answer: { payload: Record<string, unknown> }) =>
    (answer.payload.items as Array<{ id: string }>).map((item) => item.id);

  it("lists them in the pretend arc's Now, and the real arc's lists none of them", async () => {
    const h = await handlers();
    expect(idsOf(await call(h, "arc.needs", { sessionKey: KEYS.main }))).toEqual([FOR_REAL.id]);
    expect(idsOf(await call(h, "arc.needs", { sessionKey: PRETEND_KEY }))).toEqual([FOR_PRETEND.id]);
  });

  it("reads the inbox with the pretend ones in only for a chat of a pretend project", async () => {
    const asked: boolean[] = [];
    const h = await handlers(asked);
    await call(h, "arc.needs", { sessionKey: KEYS.main });
    await call(h, "arc.needs", { sessionKey: PRETEND_KEY });
    expect(asked).toEqual([false, true]);
  });
});
