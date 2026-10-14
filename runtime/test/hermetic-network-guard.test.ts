import { describe, expect, it, vi } from "vitest";

// The guard lives in test/setup.ts and wraps global fetch for every suite in
// this config. These cases pin the contract; the two suites that were caught
// fetching platform.claude.com live are the reason it exists.

describe("hermetic network guard", () => {
  it("rejects a fetch to a real external host", async () => {
    await expect(fetch("https://platform.claude.com/v1/oauth/token")).rejects.toThrow(
      /Hermetic test violation: fetch to "platform\.claude\.com"/,
    );
  });

  it("names the remedy in the failure", async () => {
    const error = await fetch("https://api.example.test/x").catch((cause: unknown) => cause);
    expect(String(error)).toContain("Mock the module or inject fetchFn");
    expect(String(error)).toContain("PLAYER_ONE_TEST_ALLOW_NETWORK=1");
  });

  it("lets loopback traffic through to the network layer", async () => {
    // Port 1 is never listening: reaching ECONNREFUSED proves the guard did
    // not intercept, without needing a live local server.
    const error = await fetch("http://127.0.0.1:1/").catch((cause: unknown) => cause);
    expect(String(error)).not.toContain("Hermetic test violation");
  });

  it("passes relative and unparsable inputs through untouched", async () => {
    const error = await fetch("/relative/path").catch((cause: unknown) => cause);
    expect(String(error)).not.toContain("Hermetic test violation");
  });

  it("stays out of the way of a test's own fetch stub", async () => {
    const stub = vi.fn(async () => new Response("stubbed"));
    vi.stubGlobal("fetch", stub);
    try {
      const response = await fetch("https://platform.claude.com/v1/oauth/token");
      expect(await response.text()).toBe("stubbed");
      expect(stub).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
