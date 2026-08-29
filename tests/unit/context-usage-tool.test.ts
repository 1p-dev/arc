import { beforeEach, describe, expect, it, vi } from "vitest";

const getSessionContextUsage = vi.hoisted(() => vi.fn());

vi.mock("../../easyclaw/src/sessions/context-usage.js", () => ({
  getSessionContextUsage,
}));

import {
  createContextUsageTool,
  invalidateContextUsageCache,
} from "../../easyclaw/src/agents/tools/sessions/context-usage.js";

const sessionKey = "agent:main:aa:context-usage-cache";

beforeEach(() => {
  getSessionContextUsage.mockReset();
  invalidateContextUsageCache(sessionKey);
});

describe("oc_context_usage cache", () => {
  it("returns a cached result until a session usage write invalidates it", async () => {
    const legacy = {
      sessionKey,
      authProfileId: "anthropic:default",
      model: "claude-opus-4-8",
      tokenUsage: { supported: false, schemaVersion: 0 },
    };
    const tracked = {
      sessionKey,
      model: "claude-opus-4-8",
      tokenUsage: {
        supported: true,
        schemaVersion: 1,
        lastTurn: {
          input: 10,
          output: 2,
          cacheRead: 90,
          cacheWrite: 0,
          prompt: 100,
          total: 102,
        },
        sinceCompaction: {
          input: 10,
          output: 2,
          cacheRead: 90,
          cacheWrite: 0,
          prompt: 100,
          total: 102,
          turnCount: 1,
        },
      },
    };
    getSessionContextUsage.mockResolvedValueOnce(legacy).mockResolvedValueOnce(tracked);
    const tool = createContextUsageTool({ sessionKey });

    const first = await tool.execute("first", {}, {});
    expect(first).toMatchObject({
      status: "ok",
      cached: false,
      tokenUsage: { supported: false, schemaVersion: 0 },
    });
    expect(first).not.toHaveProperty("sessionKey");
    expect(first).not.toHaveProperty("authProfileId");
    await expect(tool.execute("cached", {}, {})).resolves.toMatchObject({
      status: "ok",
      cached: true,
      tokenUsage: { supported: false, schemaVersion: 0 },
    });
    expect(getSessionContextUsage).toHaveBeenCalledTimes(1);

    invalidateContextUsageCache(sessionKey);
    await expect(tool.execute("fresh", {}, {})).resolves.toMatchObject({
      status: "ok",
      cached: false,
      tokenUsage: { supported: true, schemaVersion: 1 },
    });
    expect(getSessionContextUsage).toHaveBeenCalledTimes(2);
  });
});
