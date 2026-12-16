import { describe, expect, it } from "vitest";
import { InvalidCursorError } from "../../backup/paging.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import {
  LIVE_SESSION_IDLE_WINDOW_MS,
  OLDER_SESSIONS_MAX_LIMIT,
  readHarnessPoolView,
  type HarnessPoolSessionsRequest,
  type HarnessPoolViewDeps,
} from "./view.js";

// A gateway keeps every harness session it has started (mai: 1,575 Antigravity sessions, 411 KB a poll). The view
// lists the live ones and counts the rest, which it pages only when asked.

// 16 Dec 2026 at 13:00 UTC; the oldest kept error on mai was last active on 26 Nov.
const NOW = Date.UTC(2026, 11, 16, 13);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Row = { sessionKey: string; entry: SessionEntry; acp: SessionAcpMeta };

function row(
  name: string,
  at: number,
  over: { state?: SessionAcpMeta["state"]; halted?: boolean; waiting?: SessionAcpMeta["waiting"] } = {},
): Row {
  return {
    sessionKey: `agent:coder:acp:${name}`,
    entry: { sessionId: name, updatedAt: at, ...(over.halted ? { haltedAt: at } : {}) } as SessionEntry,
    acp: {
      backend: "acpx",
      agent: "claude",
      runtimeSessionName: name,
      mode: "persistent",
      state: over.state ?? "idle",
      lastActivityAt: at,
      ...(over.waiting ? { waiting: over.waiting } : {}),
    } as SessionAcpMeta,
  };
}

const LIVE_ROWS = [
  row("working", NOW - 60_000, { state: "running" }),
  row("idle-today", NOW - 2 * HOUR),
  row("idle-at-the-edge", NOW - LIVE_SESSION_IDLE_WINDOW_MS),
  row("cut-off-last-week", NOW - 7 * DAY, { state: "running" }),
  row("error-this-morning", NOW - 3 * HOUR, { state: "error" }),
  row("waiting-old", NOW - 3 * DAY, {
    waiting: { until: NOW + HOUR, since: NOW - 3 * DAY, reason: "all-accounts-resting" },
  }),
];
const OLDER_ROWS = [
  row("stopped-today", NOW - HOUR, { halted: true }),
  row("idle-just-past-the-edge", NOW - LIVE_SESSION_IDLE_WINDOW_MS - 1),
  row("idle-last-week", NOW - 7 * DAY),
  row("idle-last-month-a", NOW - 30 * DAY),
  row("idle-last-month-b", NOW - 30 * DAY),
  row("error-26-nov", Date.UTC(2026, 10, 26, 9), { state: "error" }),
];

function deps(rows: Row[], seatReads: string[] = []): HarnessPoolViewDeps {
  return {
    now: NOW,
    store: () => ({ version: 1, profiles: {} }),
    findRule: () => undefined,
    ruleModels: () => [],
    providerOfEntry: () => undefined,
    sessions: async () => rows,
    seatKeysOf: (sessionKey) => {
      seatReads.push(sessionKey);
      return [];
    },
    hasLiveTurn: (sessionKey) => sessionKey === "agent:coder:acp:working",
    readList: () => [],
  };
}

const keys = (sessions: Array<{ sessionKey: string }> | undefined) =>
  (sessions ?? []).map((s) => s.sessionKey.replace("agent:coder:acp:", ""));

async function walk(rows: Row[], limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let request: HarnessPoolSessionsRequest = { older: true, limit };
  for (;;) {
    const { olderSessions } = await readHarnessPoolView("claude", deps(rows), request);
    pages.push(keys(olderSessions.sessions));
    if (!olderSessions.nextCursor) {
      return pages;
    }
    request = { cursor: olderSessions.nextCursor, limit };
  }
}

describe("a harness's sessions, live and older", () => {
  it("lists the live ones newest first and only counts the rest when the call asks for no page", async () => {
    const seatReads: string[] = [];
    const view = await readHarnessPoolView("claude", deps([...OLDER_ROWS, ...LIVE_ROWS], seatReads));

    expect(keys(view.sessions)).toEqual([
      "working",
      "idle-today",
      "error-this-morning",
      "idle-at-the-edge",
      "waiting-old",
      "cut-off-last-week",
    ]);
    expect(view.olderSessions).toEqual({ total: OLDER_ROWS.length });
    // The account a session is on is read for the sessions the answer carries, not for every one kept.
    expect(seatReads).toHaveLength(LIVE_ROWS.length);
  });

  it("keeps an error from this morning live and moves one from 26 Nov to the older ones, still reachable", async () => {
    const rows = [
      row("error-this-morning", NOW - 3 * HOUR, { state: "error" }),
      row("error-26-nov", Date.UTC(2026, 10, 26, 9), { state: "error" }),
    ];
    const view = await readHarnessPoolView("claude", deps(rows), { older: true });

    expect(keys(view.sessions)).toEqual(["error-this-morning"]);
    expect(view.olderSessions.total).toBe(1);
    expect(keys(view.olderSessions.sessions)).toEqual(["error-26-nov"]);
    expect(view.olderSessions.sessions?.[0]?.state).toBe("error");
  });

  it("pages the older ones newest first, each once, the key breaking a tie, until no cursor is left", async () => {
    expect(await walk([...LIVE_ROWS, ...OLDER_ROWS], 2)).toEqual([
      ["stopped-today", "idle-just-past-the-edge"],
      ["idle-last-week", "error-26-nov"],
      ["idle-last-month-b", "idle-last-month-a"],
    ]);
    expect(await walk([...LIVE_ROWS, ...OLDER_ROWS], 50)).toEqual([
      [
        "stopped-today",
        "idle-just-past-the-edge",
        "idle-last-week",
        "error-26-nov",
        "idle-last-month-b",
        "idle-last-month-a",
      ],
    ]);
  });

  it("neither repeats nor skips a session when sessions arrive or go while a caller pages", async () => {
    const first = await readHarnessPoolView("claude", deps(OLDER_ROWS), { older: true, limit: 2 });
    expect(keys(first.olderSessions.sessions)).toEqual(["stopped-today", "idle-just-past-the-edge"]);

    // A newer older session lands before the cursor and the cursor's own session goes.
    const moved = [
      row("stopped-just-now", NOW - 1_000, { halted: true }),
      ...OLDER_ROWS.slice(0, 1),
      ...OLDER_ROWS.slice(2),
    ];
    const next = await readHarnessPoolView("claude", deps(moved), { cursor: first.olderSessions.nextCursor, limit: 2 });
    expect(keys(next.olderSessions.sessions)).toEqual(["idle-last-week", "error-26-nov"]);
  });

  it("gives a page of at most the most it allows, however many are asked for", async () => {
    const many = Array.from({ length: OLDER_SESSIONS_MAX_LIMIT + 20 }, (_, i) => row(`old-${i}`, NOW - 2 * DAY - i));
    const view = await readHarnessPoolView("claude", deps(many), { older: true, limit: 100_000 });

    expect(view.olderSessions.total).toBe(many.length);
    expect(view.olderSessions.sessions).toHaveLength(OLDER_SESSIONS_MAX_LIMIT);
    expect(view.olderSessions.nextCursor).toEqual(expect.any(String));
  });

  it("gives fifty when the call names no limit", async () => {
    const many = Array.from({ length: 60 }, (_, i) => row(`old-${i}`, NOW - 2 * DAY - i));
    const view = await readHarnessPoolView("claude", deps(many), { older: true });
    expect(view.olderSessions.sessions).toHaveLength(50);
  });

  it("refuses a cursor it did not issue", async () => {
    for (const cursor of ["not-a-cursor", Buffer.from('{"v":1,"k":"x","i":2}').toString("base64url")]) {
      await expect(readHarnessPoolView("claude", deps(OLDER_ROWS), { cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    }
  });
});
