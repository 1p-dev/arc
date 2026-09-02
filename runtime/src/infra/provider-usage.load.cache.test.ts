import { describe, expect, it, vi } from "vitest";
import { loadProviderUsageSummaryCached } from "./provider-usage.load.js";

describe("loadProviderUsageSummaryCached compatibility facade", () => {
  it("passes force to the central loader without rewriting observation time", async () => {
    const observedAt = 1_000_000;
    const load = vi.fn(async () => ({
      updatedAt: observedAt,
      providers: [],
    }));

    const summary = await loadProviderUsageSummaryCached({
      now: observedAt + 60_000,
      force: true,
      load,
    });

    expect(load).toHaveBeenCalledWith({ now: observedAt + 60_000, force: true });
    expect(summary.updatedAt).toBe(observedAt);
  });
});
