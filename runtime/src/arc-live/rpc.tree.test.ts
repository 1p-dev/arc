import { describe, expect, it } from "vitest";
import { ARC_LIVE_METHODS, createArcLiveHandlers } from "./rpc.js";
import { backendTool, call, DIVISION, KEYS, liveDeps, ROWS, teamRow } from "./rpc.test-helpers.js";
import { FIRST_LINE_CHARS, firstLineOf } from "./tree.js";

/**
 * `arc.tree`: the arc's whole tree for a chat in it, each session with its
 * division, readable division name, status line and latest journal entry,
 * and the divisions with their managers and counts. Operator
 * only, read only, bounded, and refusing what it does not take.
 */

const TREE = ARC_LIVE_METHODS.tree;

describe("arc.tree", () => {
  it("answers every session of the arc with its division and latest entry, and the divisions", async () => {
    const { deps, asked } = await liveDeps([
      { sessionKey: KEYS.w1, at: 100, note: "started" },
      { sessionKey: KEYS.w1, at: 200, kind: "event", status: "waiting", taskId: "T-1", note: "which DB?" },
    ]);
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: KEYS.w1 },
    );
    expect(answer.ok).toBe(true);
    expect(asked).toEqual([{ sessionKey: KEYS.w1, limit: 300 }]);
    const payload = answer.payload as {
      ok: boolean;
      rootKey: string;
      truncated: boolean;
      sessions: Array<Record<string, unknown>>;
      divisions: Array<Record<string, unknown>>;
    };
    expect(payload).toMatchObject({ ok: true, rootKey: KEYS.main, truncated: false });
    expect(payload.sessions.map((session) => session.key)).toEqual([KEYS.main, KEYS.mgr, KEYS.rk, KEYS.w1]);
    expect(payload.sessions[0]).toMatchObject({
      parentKey: null,
      title: "Ship the app",
      divisionId: null,
      divisionName: null,
      latestEntry: null,
      lastActiveAt: "2026-11-20T09:00:00.000Z",
    });
    expect(payload.sessions[1]).toMatchObject({
      key: KEYS.mgr,
      parentKey: KEYS.main,
      agentId: "main",
      label: "ui-manager",
      role: "manager",
      state: "running",
      halted: false,
      divisionId: DIVISION,
      divisionName: "Arc UI",
      leads: [DIVISION],
      statusLine: "assigning the login form",
    });
    expect(payload.sessions[3]).toMatchObject({
      key: KEYS.w1,
      state: "done",
      halted: true,
      role: "worker",
      latestEntry: { at: 200, kind: "event", status: "waiting", taskId: "T-1", note: "which DB?" },
    });
    expect(payload.divisions).toEqual([
      {
        id: DIVISION,
        name: "Arc UI",
        leadKey: KEYS.mgr,
        managerKeys: [KEYS.mgr],
        counts: { sessions: 3, managers: 1, workers: 2, running: 1 },
      },
    ]);
  });

  it("uses stored division display names on sessions and divisions while keeping ids unchanged", async () => {
    const { deps } = await liveDeps([]);
    deps.readDivisionNames = (rootKey) => (rootKey === KEYS.main ? new Map([[DIVISION, "Platform"]]) : new Map());
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: KEYS.w1 },
    );
    expect(answer.ok).toBe(true);
    const payload = answer.payload as {
      sessions: Array<Record<string, unknown>>;
      divisions: Array<Record<string, unknown>>;
    };
    expect(payload.sessions[1]).toMatchObject({ divisionId: DIVISION, divisionName: "Platform" });
    expect(payload.divisions[0]).toMatchObject({ id: DIVISION, name: "Platform" });
  });

  it("carries each chat's description and the first line of its first message, so a chat with no title still has a name", async () => {
    const rows = [
      ...ROWS,
      teamRow("agent:record-keeper:subagent:rk2", {
        agentId: "record-keeper",
        parentKey: KEYS.main,
        depth: 1,
        description: "  Keeps the arc's records.  ",
        firstText: "\n\n  Write up   the login decision\nand file it under arc-ui",
      }),
    ];
    const { deps } = await liveDeps([], { rows });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: KEYS.main },
    );
    const sessions = (answer.payload as { sessions: Array<Record<string, unknown>> }).sessions;
    expect(sessions.at(-1)).toMatchObject({
      title: null,
      label: null,
      agentId: "record-keeper",
      description: "Keeps the arc's records.",
      firstLine: "Write up the login decision",
    });
    // A chat nobody described and that has not spoken answers null for both, never a placeholder.
    expect(sessions[0]).toMatchObject({ description: null, firstLine: null });
  });

  it("cuts a long first line to a name's length", () => {
    const line = firstLineOf("word ".repeat(100));
    expect(Array.from(line ?? "")).toHaveLength(FIRST_LINE_CHARS);
    expect(line?.endsWith("…")).toBe(true);
    expect(firstLineOf("   \n\t\n")).toBeNull();
    expect(firstLineOf(null)).toBeNull();
  });

  it("passes the limit on and says when it cut the tree", async () => {
    const { deps, asked } = await liveDeps([], { truncated: true });
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: KEYS.main, limit: 2 },
    );
    expect(asked).toEqual([{ sessionKey: KEYS.main, limit: 2 }]);
    expect(answer.payload).toMatchObject({ ok: true, truncated: true });
  });

  it("answers unknown_session for a chat the catalogue does not hold", async () => {
    const { deps } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: "agent:main:subagent:ghost" },
    );
    expect(answer).toMatchObject({ ok: true, payload: { ok: false, code: "unknown_session" } });
  });

  it.each([
    ["no sessionKey", {}],
    ["a malformed sessionKey", { sessionKey: "::" }],
    ["a parameter it does not take", { sessionKey: KEYS.main, rootKey: KEYS.main }],
    ["a limit past the ceiling", { sessionKey: KEYS.main, limit: 1_001 }],
    ["a limit that is not a whole number", { sessionKey: KEYS.main, limit: 2.5 }],
    ["a limit of zero", { sessionKey: KEYS.main, limit: 0 }],
  ])("refuses %s as an invalid request", async (_what, params) => {
    const { deps, asked } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      params,
    );
    expect(answer.ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it("answers an agent's own call, as session_team.tree and journal.query do", async () => {
    const { deps } = await liveDeps();
    const answer = await call(
      createArcLiveHandlers(() => deps),
      TREE,
      { sessionKey: KEYS.main },
      backendTool,
    );
    expect(answer.ok).toBe(true);
  });

  it("answers UNAVAILABLE when the journal cannot be read", async () => {
    const { deps } = await liveDeps();
    const broken = {
      ...deps,
      journalDb: () => {
        throw new Error("journal.db is unavailable");
      },
    };
    const answer = await call(
      createArcLiveHandlers(() => broken),
      TREE,
      { sessionKey: KEYS.main },
    );
    expect(answer.ok).toBe(false);
    expect(answer.error.message).toContain("unavailable");
  });
});
