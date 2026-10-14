import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { recordSessionTurn } from "../usage-db/session-turns.js";
import { recordUsageEvent } from "../usage-db/store.js";
import { usageHandlers } from "./usage.js";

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
