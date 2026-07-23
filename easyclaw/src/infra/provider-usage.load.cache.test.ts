import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  invalidateProviderUsageSummaryCache,
  loadProviderUsageSummaryCached,
} from "./provider-usage.load.js";
import type { UsageSummary } from "./provider-usage.types.js";

describe("loadProviderUsageSummaryCached (rate-limit guard)", () => {
  beforeEach(() => invalidateProviderUsageSummaryCache());
  afterEach(() => invalidateProviderUsageSummaryCache());

  function counter() {
    let calls = 0;
    const load = async ({ now }: { now: number }): Promise<UsageSummary> => {
      calls += 1;
      return { updatedAt: now, providers: [] };
    };
    return {
      load,
      get calls() {
        return calls;
      },
    };
  }

  it("dedupes concurrent loads into a single upstream sweep", async () => {
    const c = counter();
    const now = 1_000_000;
    await Promise.all([
      loadProviderUsageSummaryCached({ now, load: c.load }),
      loadProviderUsageSummaryCached({ now, load: c.load }),
      loadProviderUsageSummaryCached({ now, load: c.load }),
    ]);
    // Three concurrent callers -> one provider-API sweep.
    expect(c.calls).toBe(1);
  });

  it("serves from cache within the TTL and refetches only after it", async () => {
    const c = counter();
    const now = 2_000_000;

    await loadProviderUsageSummaryCached({ now, load: c.load });
    expect(c.calls).toBe(1);

    // Repeated polls inside the 60s window hit no upstream API.
    await loadProviderUsageSummaryCached({ now: now + 30_000, load: c.load });
    await loadProviderUsageSummaryCached({ now: now + 59_000, load: c.load });
    expect(c.calls).toBe(1);

    // Past the TTL, a single refetch.
    await loadProviderUsageSummaryCached({ now: now + 61_000, load: c.load });
    expect(c.calls).toBe(2);
  });

  it("force bypasses the cache (credential change refreshes immediately)", async () => {
    const c = counter();
    const now = 3_000_000;

    await loadProviderUsageSummaryCached({ now, load: c.load });
    expect(c.calls).toBe(1);

    // Still inside the TTL, but force refetches.
    await loadProviderUsageSummaryCached({ now: now + 1_000, force: true, load: c.load });
    expect(c.calls).toBe(2);
  });

  it("invalidate drops the cache so the next load refetches", async () => {
    const c = counter();
    const now = 4_000_000;

    await loadProviderUsageSummaryCached({ now, load: c.load });
    expect(c.calls).toBe(1);

    invalidateProviderUsageSummaryCache();

    await loadProviderUsageSummaryCached({ now: now + 1_000, load: c.load });
    expect(c.calls).toBe(2);
  });

  it("does not let an invalidated in-flight load repopulate stale usage", async () => {
    let resolveFirst!: (summary: UsageSummary) => void;
    const firstResult = new Promise<UsageSummary>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const load = async ({ now }: { now: number }): Promise<UsageSummary> => {
      calls += 1;
      if (calls === 1) return firstResult;
      return { updatedAt: now, providers: [] };
    };

    const stale = loadProviderUsageSummaryCached({ now: 5_000_000, load });
    invalidateProviderUsageSummaryCache();
    const fresh = loadProviderUsageSummaryCached({ now: 5_001_000, load });
    expect(calls).toBe(2);

    await expect(fresh).resolves.toMatchObject({ updatedAt: 5_001_000 });
    resolveFirst({ updatedAt: 5_000_000, providers: [] });
    await expect(stale).resolves.toMatchObject({ updatedAt: 5_000_000 });

    await expect(loadProviderUsageSummaryCached({ now: 5_002_000, load })).resolves.toMatchObject({
      updatedAt: 5_001_000,
    });
    expect(calls).toBe(2);
  });
});
