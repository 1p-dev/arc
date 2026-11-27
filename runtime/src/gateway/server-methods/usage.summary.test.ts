import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionCostSummary } from "../../infra/session-cost-usage.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { recordSessionTurn } from "../usage-db/session-turns.js";
import { recordUsageEvent, usageDay } from "../usage-db/store.js";
import { __test, usageHandlers } from "./usage.js";

// usage.summary is what the Usage page reads instead of scanning transcripts.
// The shape under test is the page's existing contract: totals for the tiles,
// daily buckets for the chart, byModel and byAgent for the breakdowns.

type SummaryResponse = {
  startDate: string;
  endDate: string;
  totals: { totalTokens: number; totalCost: number; input: number; output: number };
  daily: Array<{ date: string; tokens: number; cost: number; messages: number; toolCalls: number }>;
  byModel: Array<{ model: string; count: number; totals: { totalTokens: number } }>;
  byAgent: Array<{ agentId: string; totals: { totalTokens: number; totalCost: number } }>;
  messages: { total: number; assistant: number; toolCalls: number };
};

const DAY_MS = 24 * 60 * 60 * 1000;

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-summary-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  migratePlayerOneDb(getPlayerOneDb());
});

afterEach(() => {
  closePlayerOneDb();
  closeUsageDb();
  setPlayerOneDbPathForTests(null);
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function turn(params: {
  id: string;
  agent: string;
  model: string;
  daysAgo?: number;
  input?: number;
  cost?: number;
  toolCalls?: number;
}): void {
  recordSessionTurn({
    sessionKey: `agent:${params.agent}:main`,
    messageId: params.id,
    message: {
      role: "assistant",
      model: params.model,
      usage: {
        input: params.input ?? 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: params.cost ?? 0.01 },
      },
      content: Array.from({ length: params.toolCalls ?? 0 }, (_, i) => ({
        type: "toolCall",
        id: `t${i}`,
        name: "read",
        arguments: {},
      })),
      timestamp: Date.now() - (params.daysAgo ?? 0) * DAY_MS,
    },
  });
}

async function invoke(params: Record<string, unknown> = {}): Promise<SummaryResponse> {
  const respond = vi.fn();
  await usageHandlers["usage.summary"]({
    params,
    respond,
    context: { logGateway: { warn: vi.fn() } },
  } as unknown as Parameters<(typeof usageHandlers)["usage.summary"]>[0]);
  expect(respond).toHaveBeenCalledWith(true, expect.any(Object), undefined);
  return respond.mock.calls[0]?.[1] as SummaryResponse;
}

describe("usage.summary", () => {
  it("serves the page's totals, chart and breakdowns from rollups", async () => {
    turn({ id: "m1", agent: "main", model: "anthropic/claude-opus-5", toolCalls: 2 });
    turn({ id: "m2", agent: "main", model: "anthropic/claude-opus-5", daysAgo: 1 });
    turn({ id: "m3", agent: "scout", model: "openai/gpt-5", daysAgo: 1, input: 400, cost: 0.05 });

    const result = await invoke({ days: 7 });

    expect(result.totals.totalTokens).toBe(150 + 150 + 450);
    expect(result.totals.totalCost).toBeCloseTo(0.07, 10);
    expect(result.messages).toMatchObject({ total: 3, assistant: 3, toolCalls: 2 });

    // Two days, ascending, so the chart reads left to right unsorted.
    expect(result.daily).toHaveLength(2);
    expect(result.daily[0].date < result.daily[1].date).toBe(true);
    expect(result.daily.reduce((sum, day) => sum + day.messages, 0)).toBe(3);

    // Heaviest first, so the reader sees the driver of the bill.
    expect(result.byModel.map((row) => row.model)).toEqual(["openai/gpt-5", "anthropic/claude-opus-5"]);
    expect(result.byAgent.map((row) => row.agentId)).toEqual(["scout", "main"]);
  });

  it("folds the platform's own model calls into the figures, named by purpose", async () => {
    turn({ id: "m1", agent: "main", model: "anthropic/claude-opus-5" });
    recordUsageEvent({
      source: "system-call",
      subjectId: "compaction",
      model: "claude-haiku-4-5-20251001",
      tokens: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, costUsd: 0.02 },
    });

    const result = await invoke({ days: 7 });

    expect(result.totals.totalTokens).toBe(150 + 250);
    expect(result.byAgent.map((row) => row.agentId).toSorted()).toEqual(["compaction", "main"]);
    expect(typeof (result as { meteringChangedAt?: unknown }).meteringChangedAt).toBe("number");
  });

  it("keeps proxy-key spend out of the session figures", async () => {
    turn({ id: "m1", agent: "main", model: "anthropic/claude-opus-5" });
    // An external app's call through the LLM endpoints creates no session and
    // must not be misattributed to agent work; it has its own section.
    recordUsageEvent({
      source: "proxy-call",
      subjectId: "ak_partner",
      model: "openai/gpt-5",
      tokens: { input: 9_999, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 5 },
    });

    const result = await invoke({ days: 7 });

    expect(result.totals.totalTokens).toBe(150);
    expect(result.byAgent).toHaveLength(1);
    expect(result.byModel.some((row) => row.model === "openai/gpt-5")).toBe(false);
  });

  it("excludes spend outside the requested range", async () => {
    turn({ id: "m-old", agent: "main", model: "anthropic/claude-opus-5", daysAgo: 40 });

    const result = await invoke({ days: 7 });

    expect(result.totals.totalTokens).toBe(0);
    expect(result.daily).toEqual([]);
    expect(result.byAgent).toEqual([]);
  });

  it("returns an empty, well-formed summary when nothing has run", async () => {
    const result = await invoke({ days: 30 });

    expect(result.totals.totalTokens).toBe(0);
    expect(result.daily).toEqual([]);
    expect(result.byModel).toEqual([]);
    expect(result.byAgent).toEqual([]);
    expect(result.messages.total).toBe(0);
  });
});

describe("usage.cost rollup reads (T-4bb04879d29b)", () => {
  it("reads rollups immediately with no 30-second cache and no transcript scan", async () => {
    expect("costUsageCache" in __test).toBe(false);
    expect("loadCostUsageSummaryCached" in __test).toBe(false);

    turn({ id: "c1", agent: "main", model: "anthropic/claude-opus-5", input: 100, cost: 0.01 });
    const respond1 = vi.fn();
    await usageHandlers["usage.cost"]({
      params: { days: 7 },
      respond: respond1,
      context: { logGateway: { warn: vi.fn() } },
    } as unknown as Parameters<(typeof usageHandlers)["usage.cost"]>[0]);
    expect(respond1).toHaveBeenCalledWith(true, expect.any(Object), undefined);
    const first = respond1.mock.calls[0]?.[1] as {
      days: number;
      totals: { totalTokens: number; totalCost: number };
      daily: Array<{ date: string; totalTokens: number; totalCost: number }>;
    };
    expect(first.days).toBe(7);
    expect(first.totals.totalTokens).toBe(150);
    expect(first.totals.totalCost).toBeCloseTo(0.01, 10);
    expect("missingCostEntries" in first.totals).toBe(false);
    expect(first.daily).toHaveLength(1);
    expect("missingCostEntries" in first.daily[0]).toBe(false);

    // Immediately record another turn and a system call: must show up with no cache delay.
    turn({ id: "c2", agent: "scout", model: "openai/gpt-5", input: 200, cost: 0.02 });
    recordUsageEvent({
      source: "system-call",
      subjectId: "compaction",
      model: "claude-haiku-4-5-20251001",
      tokens: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, costUsd: 0.005 },
    });
    // Proxy-key spend stays out of session cost figures.
    recordUsageEvent({
      source: "proxy-call",
      subjectId: "ak_partner",
      model: "openai/gpt-5",
      tokens: { input: 5_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 2 },
    });

    const respond2 = vi.fn();
    await usageHandlers["usage.cost"]({
      params: { days: 7 },
      respond: respond2,
      context: { logGateway: { warn: vi.fn() } },
    } as unknown as Parameters<(typeof usageHandlers)["usage.cost"]>[0]);
    const second = respond2.mock.calls[0]?.[1] as typeof first;
    expect(second.totals.totalTokens).toBe(150 + 250 + 100);
    expect(second.totals.totalCost).toBeCloseTo(0.035, 10);
  });

  it("matches the transcript parser totals and daily breakdown on the same fixture", async () => {
    const day1 = Date.UTC(2026, 1, 10, 14, 0, 0);
    const day2 = Date.UTC(2026, 1, 11, 14, 0, 0);
    const fixtureMessages = [
      {
        id: "f1",
        timestamp: day1,
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5",
          usage: {
            input: 120,
            output: 80,
            cacheRead: 30,
            cacheWrite: 10,
            totalTokens: 240,
            cost: { total: 0.012 },
          },
          timestamp: day1,
        },
      },
      {
        id: "f2",
        timestamp: day2,
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5",
          usage: {
            input: 300,
            output: 150,
            cacheRead: 50,
            cacheWrite: 0,
            totalTokens: 500,
            cost: { total: 0.025 },
          },
          timestamp: day2,
        },
      },
    ];

    // Write the fixture to a real transcript JSONL and parse it via the transcript parser.
    const sessionsDir = join(directory, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = join(sessionsDir, "fixture.jsonl");
    writeFileSync(
      sessionFile,
      fixtureMessages
        .map((row) =>
          JSON.stringify({
            type: "message",
            id: row.id,
            timestamp: new Date(row.timestamp).toISOString(),
            message: row.message,
          }),
        )
        .join("\n"),
      "utf-8",
    );
    const fromTranscript = await loadSessionCostSummary({
      sessionFile,
      startMs: Date.UTC(2026, 1, 10),
      endMs: Date.UTC(2026, 1, 11, 23, 59, 59, 999),
    });

    // Feed the exact same fixture messages into usage.db rollups.
    for (const row of fixtureMessages) {
      recordSessionTurn({
        sessionKey: "agent:main:fixture",
        messageId: row.id,
        message: row.message,
      });
    }

    const respond = vi.fn();
    await usageHandlers["usage.cost"]({
      params: { startDate: "2026-02-10", endDate: "2026-02-11" },
      respond,
      context: { logGateway: { warn: vi.fn() } },
    } as unknown as Parameters<(typeof usageHandlers)["usage.cost"]>[0]);
    expect(respond).toHaveBeenCalledWith(true, expect.any(Object), undefined);
    const fromRollups = respond.mock.calls[0]?.[1] as {
      days: number;
      totals: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        totalTokens: number;
        totalCost: number;
      };
      daily: Array<{
        date: string;
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        totalTokens: number;
        totalCost: number;
      }>;
    };

    expect(fromTranscript).not.toBeNull();
    expect(fromRollups.days).toBe(2);
    expect(fromRollups.totals.input).toBe(fromTranscript!.input);
    expect(fromRollups.totals.output).toBe(fromTranscript!.output);
    expect(fromRollups.totals.cacheRead).toBe(fromTranscript!.cacheRead);
    expect(fromRollups.totals.cacheWrite).toBe(fromTranscript!.cacheWrite);
    expect(fromRollups.totals.totalTokens).toBe(fromTranscript!.totalTokens);
    expect(fromRollups.totals.totalCost).toBeCloseTo(fromTranscript!.totalCost, 10);
    expect(fromRollups.daily.map(({ date, totalTokens, totalCost }) => ({ date, totalTokens, totalCost }))).toEqual([
      { date: usageDay(day1), totalTokens: 240, totalCost: 0.012 },
      { date: usageDay(day2), totalTokens: 500, totalCost: 0.025 },
    ]);
  });
});
