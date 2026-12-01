import { afterEach, describe, expect, it, vi } from "vitest";

const loadSummary = vi.hoisted(() => vi.fn(async () => ({ updatedAt: 0, providers: [] })));

vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  loadProviderUsageSummary: loadSummary,
}));

import { requestUsageRead } from "./placement-reading.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("placement's background usage read", () => {
  afterEach(() => {
    loadSummary.mockClear();
  });

  it("never reads a router read only on demand (CLIProxyAPI: only while someone looks)", async () => {
    requestUsageRead("cliproxy", {}, 1_000_000);
    await tick();
    expect(loadSummary).not.toHaveBeenCalled();
  });

  it("still reads an ordinary provider in the background", async () => {
    requestUsageRead("anthropic", {}, 2_000_000);
    await tick();
    expect(loadSummary).toHaveBeenCalledWith(expect.objectContaining({ providers: ["anthropic"] }));
  });
});
