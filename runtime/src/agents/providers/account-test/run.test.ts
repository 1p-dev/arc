import { describe, expect, it, vi } from "vitest";
import { ADDRESS_CHECK_METHOD } from "./address.js";
import type { AccountTestOutcome, ProviderAccountTest } from "./contract.js";
import { runAccountTest, type AccountTestDeps, type ChatTestAnswer } from "./run.js";

// An inert fixture value, never a real key.
const KEY = "fixture-account-test-key"; // secret-scan-ok: inert fixture

function deps(overrides: Partial<AccountTestDeps> = {}): AccountTestDeps {
  let clock = 1_000;
  return {
    chatModel: () => undefined,
    chatTest: vi.fn(async (): Promise<ChatTestAnswer> => {
      throw new Error("no chat test in this case");
    }),
    ownTest: () => undefined,
    connection: vi.fn(async (provider: string, profileId: string) => ({
      ok: true as const,
      provider,
      profileId,
      apiKey: KEY,
      baseUrl: "https://api.example.test/v1",
    })),
    address: vi.fn(
      async (): Promise<AccountTestOutcome> => ({
        ok: true,
        method: ADDRESS_CHECK_METHOD,
        detail: "It answered with HTTP 404",
      }),
    ),
    now: () => (clock += 25),
    deadlineMs: 200,
    ...overrides,
  };
}

describe("an account's Test runs the test its provider defines", () => {
  it("talks to the cheapest chat model when the provider has one, pinned to the account", async () => {
    const chatTest = vi.fn(
      async (): Promise<ChatTestAnswer> => ({
        provider: "openai",
        model: "openai/gpt-cheap",
        profileId: "openai:default",
        status: "ok",
        latencyMs: 310,
      }),
    );
    const ownTest = vi.fn();
    const result = await runAccountTest(
      { provider: "openai", account: "openai:default" },
      deps({ chatModel: () => ({ provider: "openai", model: "gpt-cheap" }), chatTest, ownTest }),
    );
    expect(chatTest).toHaveBeenCalledWith({ provider: "openai", model: "gpt-cheap", account: "openai:default" });
    expect(ownTest).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      via: "chat",
      method: "Sent a one-line chat to openai/gpt-cheap",
      model: "openai/gpt-cheap",
      latencyMs: 310,
    });
  });

  it("says a chat test's failure with its reason and the presented issue", async () => {
    const result = await runAccountTest(
      { provider: "zai", account: "zai:default" },
      deps({
        chatModel: () => ({ provider: "zai", model: "glm-small" }),
        chatTest: async () => ({
          provider: "zai",
          model: "zai/glm-small",
          status: "billing",
          reason: "billing",
          error: "insufficient balance",
          latencyMs: 90,
          issue: {
            reason: "billing",
            severity: "error",
            title: "Z.AI balance exhausted",
            message: "Add credits.",
            action: "add_credits",
            actionLabel: "Add credits",
            attention: true,
          },
        }),
      }),
    );
    expect(result).toMatchObject({ ok: false, via: "chat", reason: "billing", message: "Add credits." });
    expect(result.issue?.title).toBe("Z.AI balance exhausted");
  });

  it("puts the reason Arc logged on a failed chat test's line, not only the generic advice (T-1209)", async () => {
    const logged = "Router connection cliproxy:default is temporarily unavailable (connection_unreachable).";
    const result = await runAccountTest(
      { provider: "anthropic", account: "anthropic:via:cliproxy:a6" },
      deps({
        chatModel: () => ({ provider: "anthropic", model: "claude-haiku-5-5" }),
        chatTest: async () => ({
          provider: "anthropic",
          model: "anthropic/claude-haiku-5-5",
          status: "unknown",
          reason: "unknown",
          error: logged,
          latencyMs: 20,
          issue: {
            reason: "unknown",
            severity: "error",
            title: "Claude request failed",
            message: "Review the provider setup and the diagnostic detail, then test it again.",
            action: "review_setup",
            actionLabel: "Review provider setup",
            attention: false,
            detail: logged,
          },
        }),
      }),
    );
    expect(result.ok).toBe(false);
    // The routing row shows `message`; the account window shows `issue.message`: both carry the reason.
    expect(result.message).toContain(logged);
    expect(result.issue?.message).toContain(logged);
    expect(result.issue?.title).toBe("Claude request failed");
  });

  it("runs a provider's own test on exactly this account's key and endpoint (Brave has no chat model)", async () => {
    const own = vi.fn<ProviderAccountTest>(async () => ({
      ok: true,
      method: "Ran a 1-result Brave search",
      detail: "1 result",
    }));
    const connection = vi.fn(async () => ({
      ok: true as const,
      provider: "brave",
      profileId: "brave:work",
      apiKey: KEY,
      baseUrl: "https://api.search.brave.com/res/v1",
    }));
    const result = await runAccountTest(
      { provider: "brave", account: "brave:work" },
      deps({ ownTest: (id) => (id === "brave" ? own : undefined), connection }),
    );
    expect(connection).toHaveBeenCalledWith("brave", "brave:work");
    expect(own).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: { apiKey: KEY, baseUrl: "https://api.search.brave.com/res/v1" },
        timeoutSeconds: 1,
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      provider: "brave",
      account: "brave:work",
      via: "own",
      method: "Ran a 1-result Brave search",
      detail: "1 result",
    });
    expect(result.latencyMs).toBeGreaterThan(0);
  });

  it("strikes the account's key out of the provider's words before they leave", async () => {
    const own: ProviderAccountTest = async () => ({
      ok: false,
      method: "Ran a 1-result Brave search",
      reason: "auth",
      message: `HTTP 422: The subscription token ${KEY} is invalid.`,
    });
    const result = await runAccountTest({ provider: "brave", account: "brave:work" }, deps({ ownTest: () => own }));
    expect(result).toMatchObject({ ok: false, via: "own", reason: "auth" });
    expect(result.message).toContain("The subscription token [key] is invalid.");
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("answers why when the account's key cannot be handed to its test, and sends nothing", async () => {
    const own = vi.fn<ProviderAccountTest>();
    const result = await runAccountTest(
      { provider: "exa", account: "exa:default" },
      deps({
        ownTest: () => own,
        connection: async () => ({ ok: false as const, provider: "exa", reason: "unavailable" as const }),
      }),
    );
    expect(own).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, via: "own", reason: "unavailable" });
    expect(result.message).toMatch(/could not read this account's key/);
  });

  it("ends a hung own test at the deadline as a timeout", async () => {
    const own: ProviderAccountTest = (ctx) =>
      new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const result = await runAccountTest(
      { provider: "tavily", account: "tavily:default" },
      deps({ ownTest: () => own, deadlineMs: 20 }),
    );
    expect(result).toMatchObject({ ok: false, via: "own", reason: "timeout" });
  });

  it("answers at the deadline even when a provider's test ignores the signal", async () => {
    const own: ProviderAccountTest = () => new Promise(() => {});
    const result = await runAccountTest(
      { provider: "tavily", account: "tavily:default" },
      deps({ ownTest: () => own, deadlineMs: 20 }),
    );
    expect(result).toMatchObject({ ok: false, via: "own", reason: "timeout" });
  });

  it("reads a thrown own test as unreachable, in its own words", async () => {
    const own: ProviderAccountTest = async () => {
      throw new Error("getaddrinfo ENOTFOUND api.exa.ai");
    };
    const result = await runAccountTest({ provider: "exa", account: "exa:default" }, deps({ ownTest: () => own }));
    expect(result).toMatchObject({ ok: false, via: "own", reason: "unreachable" });
    expect(result.message).toContain("ENOTFOUND");
  });
});

describe("a provider with no test of its own falls back to its address", () => {
  it("checks the address, saying the provider has no test of its own", async () => {
    const address = vi.fn(
      async (): Promise<AccountTestOutcome> => ({
        ok: true,
        method: ADDRESS_CHECK_METHOD,
        detail: "It answered with HTTP 401",
      }),
    );
    const result = await runAccountTest({ provider: "somewhere", account: "somewhere:default" }, deps({ address }));
    expect(address).toHaveBeenCalledWith("somewhere", expect.any(AbortSignal));
    expect(result).toMatchObject({
      ok: true,
      via: "address",
      method: "This provider has no test of its own; checked that its address answers",
      detail: "It answered with HTTP 401",
    });
  });

  it("checks the address when the provider's own test has none for this connection", async () => {
    const result = await runAccountTest(
      { provider: "fal", account: "fal:proxy" },
      deps({ ownTest: () => async () => undefined }),
    );
    expect(result.via).toBe("address");
  });

  it("checks the address for a row with no stored account, never an own test", async () => {
    const own = vi.fn<ProviderAccountTest>();
    const result = await runAccountTest({ provider: "brave" }, deps({ ownTest: () => own }));
    expect(own).not.toHaveBeenCalled();
    expect(result.via).toBe("address");
    expect(result.account).toBeUndefined();
  });
});
