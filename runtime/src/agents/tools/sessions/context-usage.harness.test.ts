import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptySessionContextUsage, type SessionContextUsage } from "../../../sessions/context-usage.js";

/** What oc_context_usage tells an agent in a coding-harness session: its harness's figures, or that they aren't known. */

const state = vi.hoisted(() => ({ usage: undefined as SessionContextUsage | undefined }));
vi.mock("../../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => state.usage,
}));

const { createContextUsageTool, invalidateContextUsageCache } = await import("./context-usage.js");

const KEY = "agent:claude:acp:context-tool";
const run = async () => await createContextUsageTool({ sessionKey: KEY }).execute("call", {});

beforeEach(() => invalidateContextUsageCache(KEY));

describe("oc_context_usage in a coding-harness session", () => {
  it("says whose figures they are, on the cached answer too", async () => {
    state.usage = {
      ...emptySessionContextUsage(KEY),
      effective: 250_000,
      contextWindow: 1_000_000,
      pct: 25,
      source: "harness",
      harnessContext: {
        harness: "Claude Code",
        used: 250_000,
        size: 1_000_000,
        reportedAt: "2027-01-15T08:00:00.000Z",
      },
    };
    const note = expect.stringMatching(/what Claude Code last reported \(2027-01-15/);
    expect(await run()).toMatchObject({ status: "ok", pct: 25, cached: false, note });
    expect(await run()).toMatchObject({ status: "ok", pct: 25, cached: true, note });
  });

  it("says how full it is isn't known when the harness has not reported it", async () => {
    state.usage = { ...emptySessionContextUsage(KEY), harnessContext: { harness: "OpenCode" } };
    expect(await run()).toMatchObject({
      status: "ok",
      pct: null,
      note: "OpenCode has not reported how much of its context is used, so how full it is isn't known.",
    });
  });
});
