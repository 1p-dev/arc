import { beforeEach, describe, expect, it, vi } from "vitest";

// What a refusal says about the account that got it. The wording of a usage limit is the provider's own
// (`readAccountLimit` on its plugin; Anthropic's is pinned in extensions/anthropic/account-limit.test.ts), so the
// provider here is a double: these cases pin what the endpoint does with a reading, and without one.

const provider = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock("../../plugins/provider-runtime.js", () => ({ readProviderAccountLimitWithPlugin: provider.read }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const HOUR = 3_600_000;

function refusal(status: number, body = "{}", headers: Record<string, string> = {}) {
  return { status, headers: new Headers(headers), body };
}

async function read(given: ReturnType<typeof refusal>) {
  const { readAccountLimit } = await import("./limit-signal.js");
  return readAccountLimit({ provider: "demo", refusal: given, now: NOW });
}

beforeEach(() => {
  provider.read.mockReset();
});

describe("reading a limit off a provider's refusal", () => {
  it("hands the refusal to the provider as it came, and takes the window it states", async () => {
    provider.read.mockReturnValue({ kind: "account", until: NOW + 3 * HOUR, reason: "5h-limit" });
    const given = refusal(429, "{}", { "x-demo-reset": "soon" });
    expect(await read(given)).toEqual({ kind: "account", until: NOW + 3 * HOUR, reason: "5h-limit" });
    expect(provider.read).toHaveBeenCalledWith({
      provider: "demo",
      config: undefined,
      context: { provider: "demo", status: 429, headers: given.headers, body: "{}", now: NOW },
    });
  });

  it("leaves the account alone when the provider says the window is one model's", async () => {
    provider.read.mockReturnValue({ kind: "model" });
    expect(await read(refusal(429))).toEqual({ kind: "model" });
  });

  it("reads the provider's passing throttle as a throttle, and a key to ask about again as no limit", async () => {
    provider.read.mockReturnValue({ kind: "throttle" });
    expect(await read(refusal(429, "{}", { "retry-after": "1" }))).toEqual({ kind: "throttle" });
    provider.read.mockReturnValue({ kind: "recheck", cause: "model-refused" });
    expect(await read(refusal(403))).toEqual({ kind: "none" });
    provider.read.mockReturnValue({ kind: "recheck", cause: "key-refused" });
    expect(await read(refusal(401))).toEqual({ kind: "none" });
  });

  it("does not count a key to ask about again as the provider reading a limit", async () => {
    const { providerReadsLimit } = await import("./limit-signal.js");
    provider.read.mockReturnValue({ kind: "recheck", cause: "model-refused" });
    expect(providerReadsLimit({ provider: "demo", refusal: refusal(403), now: NOW })).toBe(false);
    provider.read.mockReturnValue({ kind: "throttle" });
    expect(providerReadsLimit({ provider: "demo", refusal: refusal(429), now: NOW })).toBe(true);
  });

  it("reads a limit the provider states with no reset, or with a reset it cannot believe, as a burst", async () => {
    provider.read.mockReturnValue({ kind: "unstated" });
    expect(await read(refusal(429))).toEqual({ kind: "burst" });
    provider.read.mockReturnValue({ kind: "account", until: NOW - HOUR, reason: "5h-limit" });
    expect(await read(refusal(429))).toEqual({ kind: "burst" });
    provider.read.mockReturnValue({ kind: "account", until: NOW + 40 * 24 * HOUR, reason: "5h-limit" });
    expect(await read(refusal(429))).toEqual({ kind: "burst" });
  });

  it("reads a genuine rate limit the provider has no reading of as a burst, for the runtime's burst rule", async () => {
    const body = JSON.stringify({
      error: { type: "rate_limit_error", message: "Rate limit exceeded: 30000 input tokens per minute" },
    });
    expect(await read(refusal(429, body, { "retry-after": "20" }))).toEqual({ kind: "burst" });
  });

  it("reads a bare throttle as a throttle, and a refusal that is not a rate limit as no limit", async () => {
    const throttle = JSON.stringify({ error: { type: "rate_limit_error", message: "Rate limited" } });
    expect(await read(refusal(429, throttle))).toEqual({ kind: "throttle" });
    expect(await read(refusal(401))).toEqual({ kind: "none" });
    expect(await read(refusal(529))).toEqual({ kind: "none" });
  });

  it("falls back to the generic reading when the provider's reader throws", async () => {
    provider.read.mockImplementation(() => {
      throw new Error("plugin could not be loaded");
    });
    expect(await read(refusal(401))).toEqual({ kind: "none" });
  });
});
