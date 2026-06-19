import { afterEach, describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import {
  createUsageProvider,
  setUsageLoaderForTests,
  USAGE_MIN_INTERVAL_MS,
  type UsageSummaryLoader,
  usageProviderFor,
} from "./usage-provider.js";

const NOW = 1_700_000_000_000;

const claude: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 100, resetAt: NOW + 1_000_000 }],
};
const codex: ProviderUsageSnapshot = {
  provider: "openai-codex",
  displayName: "Codex",
  windows: [{ label: "5h", usedPercent: 20, resetAt: NOW + 1000 }],
};

/** A loader returning a fixed snapshot list, counting how many times it ran. */
function loaderReturning(...snapshots: ProviderUsageSnapshot[]) {
  let calls = 0;
  const load: UsageSummaryLoader = async () => {
    calls += 1;
    return { updatedAt: 0, providers: snapshots };
  };
  return { load, calls: () => calls };
}

describe("createUsageProvider (throttle)", () => {
  it("makes at most one real call per minute and serves the cached snapshot in between", async () => {
    const { load, calls } = loaderReturning(claude);
    const up = createUsageProvider("anthropic", load);

    expect(await up.getUsageNow(NOW)).toEqual(claude);
    expect(await up.getUsageNow(NOW + 30_000)).toEqual(claude); // within window -> cached
    expect(calls()).toBe(1);

    expect(await up.getUsageNow(NOW + USAGE_MIN_INTERVAL_MS)).toEqual(claude); // window elapsed
    expect(calls()).toBe(2);
  });

  it("coalesces concurrent callers onto a single in-flight request", async () => {
    const { load, calls } = loaderReturning(claude);
    const up = createUsageProvider("anthropic", load);

    const [a, b] = await Promise.all([up.getUsageNow(NOW), up.getUsageNow(NOW)]);
    expect(a).toEqual(claude);
    expect(b).toEqual(claude);
    expect(calls()).toBe(1);
  });

  it("fails open on a loader error (null) and still throttles", async () => {
    let calls = 0;
    const load: UsageSummaryLoader = async () => {
      calls += 1;
      throw new Error("boom");
    };
    const up = createUsageProvider("anthropic", load);

    expect(await up.getUsageNow(NOW)).toBeNull();
    expect(await up.getUsageNow(NOW + 1000)).toBeNull(); // within window -> no retry
    expect(calls).toBe(1);
  });

  it("returns null when the provider is absent from the summary (e.g. no creds)", async () => {
    const { load } = loaderReturning(); // empty providers
    expect(await createUsageProvider("anthropic", load).getUsageNow(NOW)).toBeNull();
  });

  it("extracts the matching provider from a multi-provider summary", async () => {
    const { load } = loaderReturning(codex, claude);
    expect(await createUsageProvider("anthropic", load).getUsageNow(NOW)).toEqual(claude);
  });
});

describe("usageProviderFor (the meter gate)", () => {
  afterEach(() => setUsageLoaderForTests(null));

  it("links a usage provider for meter providers and null for the rest", () => {
    expect(usageProviderFor("anthropic")).not.toBeNull();
    expect(usageProviderFor("openai-codex")).not.toBeNull();
    expect(usageProviderFor("openrouter")).toBeNull();
    expect(usageProviderFor("google")).toBeNull();
    expect(usageProviderFor("openai")).toBeNull();
  });

  it("memoises one instance per provider (throttle state persists across failures)", () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [] }));
    expect(usageProviderFor("anthropic")).toBe(usageProviderFor("anthropic"));
  });

  it("routes getUsageNow through the injected loader", async () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [claude] }));
    const up = usageProviderFor("anthropic");
    expect(await up?.getUsageNow(NOW)).toEqual(claude);
  });
});
