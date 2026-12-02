import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The SDK boundary the gate reads through. Both halves are mocked so the test
// exercises the gate's own caching, staleness and fail-open rules rather than
// the auth-store loader.
const sdk = {
  load: vi.fn(() => ({ version: 1, profiles: {} })),
  capacity: vi.fn(() => ({ status: "available" }) as { status: string; retryAt?: number | null }),
  chain: vi.fn(() => ["anthropic/claude", "openai/gpt"] as string[]),
  chainCapacity: vi.fn(
    () => ({ status: "available" }) as { status: string; retryAt?: number | null; chain?: string[] },
  ),
  loadConfig: vi.fn(() => ({}) as unknown),
};

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStore: (...args: unknown[]) => sdk.load(...(args as [])),
}));
vi.mock("../../agents/auth-profiles/availability.js", () => ({
  resolveProviderCapacity: (...args: unknown[]) => sdk.capacity(...(args as [])),
  resolveChainCapacity: (...args: unknown[]) => sdk.chainCapacity(...(args as [])),
}));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveRunModelChain: (...args: unknown[]) => sdk.chain(...(args as [])),
}));
vi.mock("../../config/io.js", () => ({
  loadConfig: (...args: unknown[]) => sdk.loadConfig(...(args as [])),
}));

const { providerCapacityHold, chainCapacityHold, _resetProviderCapacityCache } = await import("./provider-capacity.js");

beforeEach(() => {
  _resetProviderCapacityCache();
  sdk.load.mockClear();
  sdk.load.mockReturnValue({ version: 1, profiles: {} });
  sdk.capacity.mockClear();
  sdk.capacity.mockReturnValue({ status: "available" });
  sdk.chain.mockClear();
  sdk.chain.mockReturnValue(["anthropic/claude", "openai/gpt"]);
  sdk.chainCapacity.mockClear();
  sdk.chainCapacity.mockReturnValue({ status: "available" });
  sdk.loadConfig.mockClear();
  sdk.loadConfig.mockReturnValue({});
});

afterEach(() => {
  _resetProviderCapacityCache();
});

describe("providerCapacityHold", () => {
  it("returns null while capacity is available", async () => {
    expect(await providerCapacityHold()).toBeNull();
  });

  it("returns the reset time when every account is cooled", async () => {
    const retryAt = Date.now() + 600_000;
    sdk.capacity.mockReturnValue({ status: "exhausted", retryAt });

    expect(await providerCapacityHold()).toEqual({ retryAt });
  });

  // The orchestrator tick sweeps every active job. Without the cache each one
  // re-reads the auth store from disk on a 30-second timer.
  it("reads the store once across a burst of calls", async () => {
    const now = Date.now();
    sdk.capacity.mockReturnValue({ status: "exhausted", retryAt: now + 600_000 });

    for (let i = 0; i < 5; i += 1) {
      await providerCapacityHold(now + i * 100);
    }

    expect(sdk.load).toHaveBeenCalledTimes(1);
  });

  it("re-reads once the cache window has passed", async () => {
    const now = Date.now();
    await providerCapacityHold(now);
    await providerCapacityHold(now + 10_001);

    expect(sdk.load).toHaveBeenCalledTimes(2);
  });

  // A cached hold whose window has since elapsed must not keep a job waiting
  // for the remainder of the cache interval.
  it("releases a cached hold as soon as its window elapses", async () => {
    const now = Date.now();
    sdk.capacity.mockReturnValue({ status: "exhausted", retryAt: now + 1_000 });
    expect(await providerCapacityHold(now)).toEqual({ retryAt: now + 1_000 });

    expect(await providerCapacityHold(now + 2_000)).toBeNull();
  });

  it("skips the external-CLI credential sync on this read-only path", async () => {
    await providerCapacityHold();

    expect(sdk.load).toHaveBeenCalledWith({ mode: "canonical-no-external-sync" });
  });

  // Fail open, exactly like governorCheck: a gate that cannot read the store
  // must never be the reason a job stops making progress.
  it("reports capacity when the store cannot be read", async () => {
    sdk.load.mockImplementation(() => {
      throw new Error("auth store unreadable");
    });

    expect(await providerCapacityHold()).toBeNull();
  });

  it("reports capacity when the capacity query itself throws", async () => {
    sdk.capacity.mockImplementation(() => {
      throw new Error("bad usageStats shape");
    });

    expect(await providerCapacityHold()).toBeNull();
  });

  it("passes a null retryAt through so the caller can escalate", async () => {
    sdk.capacity.mockReturnValue({ status: "exhausted", retryAt: null });

    expect(await providerCapacityHold()).toEqual({ retryAt: null });
  });
});

/**
 * #505: the chain-scoped question, asked at the resume gate only.
 *
 * `providerCapacityHold` above is instance-wide on purpose, and its failure
 * mode is the reported loop: every model in the worker's chain cooled down,
 * one free account on an unrelated provider, so the cheap pre-check reports
 * "available" and the coordinator is re-dispatched into the same dead chain,
 * burning the next recovery attempt. This asks about the chain the turn would
 * actually walk. It had no test of its own until chunk 19 moved it.
 */
describe("chainCapacityHold", () => {
  const params = { agentId: "worker", sessionKey: "agent:worker:1" };

  it("resolves the chain with the same routing the turn would use, and judges that", async () => {
    const cfg = { models: {} };
    sdk.loadConfig.mockReturnValue(cfg);
    await chainCapacityHold(params);

    expect(sdk.chain).toHaveBeenCalledWith({
      cfg,
      agentId: "worker",
      sessionKey: "agent:worker:1",
    });
    expect(sdk.chainCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ chain: ["anthropic/claude", "openai/gpt"] }),
    );
  });

  it("passes a missing sessionKey through as null rather than dropping it", async () => {
    await chainCapacityHold({ agentId: "worker" });
    expect(sdk.chain).toHaveBeenCalledWith(expect.objectContaining({ agentId: "worker", sessionKey: null }));
  });

  it("returns null when the chain has capacity", async () => {
    await expect(chainCapacityHold(params)).resolves.toBeNull();
  });

  it("returns the soonest cooldown and the chain that was judged", async () => {
    const retryAt = Date.now() + 300_000;
    sdk.chainCapacity.mockReturnValue({
      status: "exhausted",
      retryAt,
      chain: ["anthropic/claude"],
    });

    await expect(chainCapacityHold(params)).resolves.toEqual({
      retryAt,
      chain: ["anthropic/claude"],
    });
  });

  it("returns a hold with NO clock when every account is unusable for good", async () => {
    // The caller must not wait on this: disabled, revoked or terminally dead
    // accounts do not recover by waiting, so it falls through to the budget
    // and escalate path instead.
    sdk.chainCapacity.mockReturnValue({ status: "exhausted", retryAt: null, chain: ["x/y"] });
    await expect(chainCapacityHold(params)).resolves.toEqual({ retryAt: null, chain: ["x/y"] });
  });

  it("asks nothing at all when the agent resolves to an empty chain", async () => {
    sdk.chain.mockReturnValue([]);
    await expect(chainCapacityHold(params)).resolves.toBeNull();
    expect(sdk.chainCapacity).not.toHaveBeenCalled();
    // The control: with a chain it does ask.
    sdk.chain.mockReturnValue(["anthropic/claude"]);
    await chainCapacityHold(params);
    expect(sdk.chainCapacity).toHaveBeenCalledTimes(1);
  });

  it("skips the external-CLI credential sync, like the instance-wide gate", async () => {
    await chainCapacityHold(params);
    expect(sdk.load).toHaveBeenCalledWith({ mode: "canonical-no-external-sync" });
  });

  it("is NOT cached: the chain differs per agent and the answer must not be reused", async () => {
    await chainCapacityHold(params);
    await chainCapacityHold({ agentId: "other" });
    expect(sdk.load).toHaveBeenCalledTimes(2);
  });

  it("fails OPEN when the config cannot be loaded", async () => {
    sdk.loadConfig.mockImplementation(() => {
      throw new Error("config unreadable");
    });
    await expect(chainCapacityHold(params)).resolves.toBeNull();
  });

  it("fails OPEN when the chain cannot be resolved", async () => {
    sdk.chain.mockImplementation(() => {
      throw new Error("no routing");
    });
    await expect(chainCapacityHold(params)).resolves.toBeNull();
  });

  it("fails OPEN when the capacity query itself throws", async () => {
    sdk.chainCapacity.mockImplementation(() => {
      throw new Error("bad usageStats shape");
    });
    await expect(chainCapacityHold(params)).resolves.toBeNull();
  });
});
