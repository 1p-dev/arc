import { afterEach, describe, expect, it, vi } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { HarnessContextFill } from "../../config/sessions/types.js";
import { ARC_MCP_SERVER_NAME } from "./arc-mcp.js";
import {
  HarnessContextFillRecorder,
  isMemorySearchCall,
  latestHarnessContextFill,
  readHarnessContextFill,
} from "./context-fill.js";

/**
 * A harness session's context fill and last memory search, kept from its updates (`context-fill.ts`) for the memory
 * nudges: the last `usage_update` wins, a memory search is the call its definition names, the row is written once per
 * turn that ends (and at the first update when it held none), never per update.
 */

const KEY = "agent:claude:acp:11111111-1111-1111-1111-111111111111";
const claude = HARNESSES.claude;

/** Closed after each test: an open session's report answers for its key in the whole process, so in the next test too. */
const opened: HarnessContextFillRecorder[] = [];

afterEach(() => {
  for (const rec of opened.splice(0)) {
    rec.closed();
  }
});

function recorder(stored?: HarnessContextFill) {
  let now = 1_000;
  const writes: HarnessContextFill[] = [];
  const rec = new HarnessContextFillRecorder(KEY, claude, {
    now: () => now,
    read: () => stored,
    write: async (_key, fill) => void writes.push(fill),
  });
  opened.push(rec);
  return { rec, writes, tick: (ms: number) => (now += ms) };
}

const usage = (used: number, size = 1_000_000) => ({ sessionUpdate: "usage_update", used, size });

describe("the context fill a harness session reports", () => {
  it("keeps the last usage_update and writes it, with the turn counted, when the turn ends", async () => {
    const { rec, writes } = recorder({ at: 1, turns: 2 });
    rec.heard(usage(10_000));
    rec.heard(usage(250_000));
    expect(writes).toEqual([]);

    await rec.turnEnded();

    expect(writes).toEqual([{ at: 1_000, turns: 3, used: 250_000, size: 1_000_000 }]);
  });

  it("marks when the harness last called Arc's context_search, by the title its definition names", async () => {
    const { rec, writes, tick } = recorder({ at: 1, turns: 1 });
    rec.heard({ sessionUpdate: "tool_call", toolCallId: "a", title: "Grep", kind: "search" });
    tick(500);
    rec.heard({ sessionUpdate: "tool_call", toolCallId: "b", title: "mcp__player-one__context_search" });
    tick(500);
    rec.heard({ sessionUpdate: "tool_call", toolCallId: "c", title: "mcp__player-one__journal" });

    await rec.turnEnded();

    expect(writes[0]?.memorySearchAt).toBe(1_500);
  });

  it("answers with the open session's latest report during a turn, and with the row's once it closed", () => {
    const row = { harnessContextFill: { at: 1, turns: 2, used: 10_000, size: 1_000_000 } };
    const { rec } = recorder(row.harnessContextFill);
    expect(latestHarnessContextFill(KEY, row)?.used).toBe(10_000);
    rec.heard(usage(250_000));
    expect(latestHarnessContextFill(KEY, row)?.used).toBe(250_000);

    // A session opened again under the same key reports for itself: the old one closing late takes nothing from it.
    const { rec: next } = recorder(row.harnessContextFill);
    next.heard(usage(30_000));
    rec.closed();
    expect(latestHarnessContextFill(KEY, row)?.used).toBe(30_000);
    next.closed();
    expect(latestHarnessContextFill(KEY, row)?.used).toBe(10_000);
    // An update that arrives as it closes does not answer for the key again.
    next.heard(usage(31_000));
    expect(latestHarnessContextFill(KEY, row)?.used).toBe(10_000);
  });

  it("a row with no fill yet is written at the first usage_update, then only at a turn's end", async () => {
    const { rec, writes } = recorder(undefined);
    rec.heard(usage(5_000));
    rec.heard(usage(6_000));
    await Promise.resolve();

    expect(writes).toEqual([{ at: 1_000, turns: 0, used: 5_000, size: 1_000_000 }]);
  });

  it("a session opened from its stored id with no fill on its row counts as having history", async () => {
    const { rec, writes } = recorder(undefined);
    rec.openedFromStoredId();
    rec.heard(usage(700_000));
    await Promise.resolve();

    expect(writes[0]).toMatchObject({ turns: 1, used: 700_000 });
  });

  it("ignores updates that carry no counts, and anything that is no update", async () => {
    const { rec, writes } = recorder({ at: 1, turns: 0 });
    rec.heard({ sessionUpdate: "usage_update" });
    rec.heard({ sessionUpdate: "usage_update", used: -1, size: Number.NaN });
    rec.heard(null);
    rec.heard("usage_update");
    await rec.turnEnded();

    expect(writes).toEqual([{ at: 1, turns: 1 }]);
  });

  it("a failed write is logged, never thrown into the turn", async () => {
    const rec = new HarnessContextFillRecorder(KEY, claude, {
      read: () => undefined,
      write: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });
    await expect(rec.turnEnded()).resolves.toBeUndefined();
  });
});

describe("reading a row's fill", () => {
  it("takes a well-formed fill and drops a malformed one", () => {
    expect(readHarnessContextFill({ harnessContextFill: { at: 5, turns: 2, used: 9, size: 10 } })).toEqual({
      at: 5,
      turns: 2,
      used: 9,
      size: 10,
    });
    expect(readHarnessContextFill(undefined)).toBeUndefined();
    expect(readHarnessContextFill({ harnessContextFill: { used: 9 } as never })).toBeUndefined();
    expect(readHarnessContextFill({ harnessContextFill: "full" as never })).toBeUndefined();
    expect(readHarnessContextFill({ harnessContextFill: { at: 5, turns: 1, used: "lots" } as never })).toEqual({
      at: 5,
      turns: 1,
    });
    expect(
      readHarnessContextFill({
        harnessContextFill: { at: 5, turns: 2, steps: 205, driftNudgeBucket: 1 },
      }),
    ).toEqual({
      at: 5,
      turns: 2,
      steps: 205,
      driftNudgeBucket: 1,
    });
  });

  it("persists and restores drift step count and bucket on the session row", async () => {
    const { rec, writes } = recorder({ at: 1, turns: 2, steps: 150, driftNudgeBucket: 0 });
    expect(rec.readDriftState()).toEqual({ steps: 150, bucket: 0 });

    rec.recordDriftState({ steps: 200, bucket: 1 }, { flush: true });
    await Promise.resolve();
    // The time is the harness's last report, which a drift count is not.
    expect(writes).toEqual([{ at: 1, turns: 2, steps: 200, driftNudgeBucket: 1 }]);

    rec.recordDriftState({ steps: 215, bucket: 1 }, { flush: false });
    expect(writes).toHaveLength(1);
    await rec.turnEnded();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ at: 1, turns: 3, steps: 215, driftNudgeBucket: 1 });
  });
});

describe("Claude Code's memory-search title", () => {
  it("is Claude Code's mcp__<server>__<tool> name for Arc's context_search under Arc's server name", () => {
    expect(claude.acp.memorySearchCall?.title).toBe(`mcp__${ARC_MCP_SERVER_NAME}__context_search`);
  });

  it("matches Antigravity's eager and lazy player-one context_search calls, but not another MCP server's", () => {
    const agy = HARNESSES.antigravity;
    expect(isMemorySearchCall(agy, { sessionUpdate: "tool_call", title: "Run mcp_player-one_context_search" })).toBe(
      true,
    );
    expect(
      isMemorySearchCall(agy, {
        sessionUpdate: "tool_call",
        title: "MCP Tool context_search",
        rawInput: JSON.stringify({ ServerName: "player-one", ToolName: "context_search", Arguments: {} }),
      }),
    ).toBe(true);
    expect(
      isMemorySearchCall(agy, {
        sessionUpdate: "tool_call",
        title: "MCP Tool context_search",
        rawInput: JSON.stringify({ ServerName: "other-mcp", ToolName: "context_search", Arguments: {} }),
      }),
    ).toBe(false);
    expect(isMemorySearchCall(agy, { sessionUpdate: "tool_call", title: "MCP Tool context_search" })).toBe(false);
  });
});
