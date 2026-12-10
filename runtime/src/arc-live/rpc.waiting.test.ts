import { describe, expect, it } from "vitest";
import { ARC_LIVE_METHODS, createArcLiveHandlers } from "./rpc.js";
import { backendTool, call, DIVISION, KEYS, liveDeps } from "./rpc.test-helpers.js";

/**
 * `arc.waiting`: every task in the arc whose latest entry is waiting or
 * blocked, as items naming the session that asked, its division and since
 * when. Read from the whole tree, operator only, bounded.
 */

const WAITING = ARC_LIVE_METHODS.waiting;

describe("arc.waiting", () => {
  it("lists what waits in the arc, with who asked, their division and since when", async () => {
    const { deps, asked } = await liveDeps([
      {
        sessionKey: KEYS.w1,
        at: 100,
        kind: "event",
        urgency: "notable",
        status: "waiting",
        taskId: "B-1",
        note: "Postgres or SQLite?",
      },
      { sessionKey: KEYS.mgr, at: 200, status: "blocked", taskId: "T-2", note: "no deploy key" },
      { sessionKey: KEYS.w1, at: 300, status: "waiting", taskId: "T-3", note: "answered" },
      { sessionKey: KEYS.mgr, at: 400, status: "completed", taskId: "T-3", note: "answered it" },
      { sessionKey: "agent:other:subagent:x", at: 500, status: "waiting", taskId: "T-x", note: "another arc" },
    ]);
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: KEYS.main },
    );
    expect(asked).toEqual([{ sessionKey: KEYS.main, limit: 1_000 }]);
    expect(answer.payload).toEqual({
      ok: true,
      rootKey: KEYS.main,
      truncated: false,
      items: [
        {
          id: expect.any(Number),
          taskId: "T-2",
          sessionKey: KEYS.mgr,
          label: "ui-manager",
          divisionId: DIVISION,
          divisionName: "Arc UI",
          status: "blocked",
          kind: "status",
          scale: "task",
          urgency: "routine",
          note: "no deploy key",
          since: 200,
        },
        {
          id: expect.any(Number),
          taskId: "B-1",
          sessionKey: KEYS.w1,
          label: "login-form",
          divisionId: DIVISION,
          divisionName: "Arc UI",
          status: "waiting",
          kind: "event",
          scale: "task",
          urgency: "notable",
          note: "Postgres or SQLite?",
          since: 100,
        },
      ],
    });
  });

  it("caps the list at the limit and says it did", async () => {
    const { deps } = await liveDeps(
      [1, 2, 3].map((n) => ({ sessionKey: KEYS.w1, at: n, status: "waiting" as const, taskId: `T-${n}` })),
    );
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: KEYS.w1, limit: 2 },
    );
    const payload = answer.payload as { items: Array<{ taskId: string }>; truncated: boolean };
    expect(payload.items.map((item) => item.taskId)).toEqual(["T-3", "T-2"]);
    expect(payload.truncated).toBe(true);
  });

  it("says the list may be short when the tree itself was cut", async () => {
    const { deps } = await liveDeps([], { truncated: true });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toMatchObject({ ok: true, items: [], truncated: true });
  });

  it("uses stored division display names on waiting items while keeping division ids intact", async () => {
    const { deps } = await liveDeps([
      { sessionKey: KEYS.mgr, at: 200, status: "blocked", taskId: "T-2", note: "no deploy key" },
    ]);
    deps.readDivisionNames = (rootKey) => (rootKey === KEYS.main ? new Map([[DIVISION, "Platform"]]) : new Map());
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: KEYS.main },
    );
    expect(answer.payload).toMatchObject({
      ok: true,
      items: [{ divisionId: DIVISION, divisionName: "Platform" }],
    });
  });

  it("answers unknown_session for a chat the catalogue does not hold", async () => {
    const { deps } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: "agent:main:subagent:ghost" },
    );
    expect(answer).toMatchObject({ ok: true, payload: { ok: false, code: "unknown_session" } });
  });

  it.each([
    ["no sessionKey", {}],
    ["a parameter it does not take", { sessionKey: KEYS.main, status: "waiting" }],
    ["a limit past the ceiling", { sessionKey: KEYS.main, limit: 201 }],
    ["a limit that is text", { sessionKey: KEYS.main, limit: "5" }],
  ])("refuses %s as an invalid request", async (_what, params) => {
    const { deps, asked } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      params,
    );
    expect(answer.ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it("answers an agent's own call, as journal.query does", async () => {
    const { deps } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      WAITING,
      { sessionKey: KEYS.main },
      backendTool,
    );
    expect(answer.ok).toBe(true);
  });
});
