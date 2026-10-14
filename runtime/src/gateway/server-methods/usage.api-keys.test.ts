import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createApiKey, revokeApiKey } from "../api-keys-store.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { recordUsageEvent } from "../usage-db/store.js";
import { usageHandlers } from "./usage.js";

// Read side of #427, now served from the usage.db rollups (#430): the ledger is
// only useful if an operator can get their per-key spend back out of it,
// grouped the way the usage surfaces show it.

type ApiKeyUsageResponse = {
  startMs: number;
  endMs: number;
  keys: Array<{
    id: string;
    name: string;
    revokedAt: number | null;
    useCount: number;
    totals: { calls: number; totalTokens: number; costUsd: number; inputTokens: number };
    byModel: Array<{ model: string; totalTokens: number; costUsd: number }>;
    byDay: Array<{ day: string; calls: number }>;
  }>;
};

let directory = "";

const TOKENS = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, costUsd: 0.5 };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-usage-api-keys-"));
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

function spend(params: { apiKeyId: string; model: string; now?: number }): void {
  recordUsageEvent({
    source: "proxy-call",
    subjectId: params.apiKeyId,
    model: params.model,
    tokens: TOKENS,
    now: params.now,
  });
}

async function invoke(params: Record<string, unknown> = {}): Promise<ApiKeyUsageResponse> {
  const respond = vi.fn();
  await usageHandlers["usage.apiKeys"]({
    params,
    respond,
    context: { logGateway: { warn: vi.fn() } },
  } as unknown as Parameters<(typeof usageHandlers)["usage.apiKeys"]>[0]);
  expect(respond).toHaveBeenCalledWith(true, expect.any(Object), undefined);
  return respond.mock.calls[0]?.[1] as ApiKeyUsageResponse;
}

describe("usage.apiKeys", () => {
  it("rolls a key's spend up by model and day", async () => {
    const { record } = createApiKey({ name: "Partner app" });
    const now = Date.now();
    spend({ apiKeyId: record.id, model: "openai/gpt-5", now });
    spend({ apiKeyId: record.id, model: "openai/gpt-5", now });
    spend({ apiKeyId: record.id, model: "anthropic/claude", now });

    const result = await invoke({ days: 7 });

    const key = result.keys.find((entry) => entry.id === record.id);
    expect(key).toMatchObject({
      name: "Partner app",
      totals: { calls: 3, totalTokens: 54, costUsd: 1.5 },
    });
    // Heaviest model first, so the operator reads the driver of the bill.
    expect(key?.byModel).toMatchObject([
      { model: "openai/gpt-5", totalTokens: 36, costUsd: 1 },
      { model: "anthropic/claude", totalTokens: 18, costUsd: 0.5 },
    ]);
    expect(key?.byDay).toHaveLength(1);
    expect(key?.byDay[0]).toMatchObject({ calls: 3 });
  });

  it("lists a key that has spent nothing, so a quiet key reads as quiet not missing", async () => {
    const { record } = createApiKey({ name: "Unused app" });

    const result = await invoke({ days: 7 });

    expect(result.keys).toMatchObject([{ id: record.id, name: "Unused app", totals: { calls: 0, costUsd: 0 } }]);
  });

  it("keeps a revoked key's spend rather than dropping it from the totals", async () => {
    const { record } = createApiKey({ name: "Retired app" });
    spend({ apiKeyId: record.id, model: "openai/gpt-5" });
    revokeApiKey(record.id);

    const result = await invoke({ days: 7 });

    expect(result.keys).toMatchObject([{ id: record.id, name: "Retired app", totals: { calls: 1, costUsd: 0.5 } }]);
    expect(result.keys[0]?.revokedAt).toEqual(expect.any(Number));
  });

  it("still attributes spend from a key row that no longer exists", async () => {
    spend({ apiKeyId: "ak_deleted", model: "openai/gpt-5" });

    const result = await invoke({ days: 7 });

    expect(result.keys).toMatchObject([
      { id: "ak_deleted", name: "(deleted key)", totals: { calls: 1, costUsd: 0.5 } },
    ]);
  });

  it("excludes spend outside the requested range", async () => {
    const { record } = createApiKey({ name: "Partner app" });
    spend({
      apiKeyId: record.id,
      model: "openai/gpt-5",
      now: Date.now() - 30 * 24 * 60 * 60 * 1000,
    });

    const result = await invoke({ days: 2 });

    expect(result.keys).toMatchObject([{ id: record.id, totals: { calls: 0 } }]);
  });
});
