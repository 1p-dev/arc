import { describe, expect, it, vi } from "vitest";
import type { AccountTestOutcome } from "../agents/providers/account-test/contract.js";
import { runAccountTest, type AccountTestDeps } from "../agents/providers/account-test/run.js";
import { PLAYER_ONE_VOICE_UPSTREAM_BASE_URL } from "../canon/player-one-voice.js";
import {
  PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD,
  playerOneVoiceAccountTest,
  playerOneVoiceMediaUnderstandingProvider,
} from "./player-one-voice-provider.js";

const KEY = "gsk_platform_test_key_value"; // secret-scan-ok: unit-test dummy

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const platformConnection: AccountTestDeps["connection"] = async () => ({
  ok: true,
  provider: "player-one-voice",
  apiKey: KEY,
  profileId: "player-one-voice:platform",
});

function run(fetchFn: typeof fetch, connection: AccountTestDeps["connection"] = platformConnection) {
  const address = vi.fn(
    async (): Promise<AccountTestOutcome> => ({ ok: false, method: "address", reason: "unavailable", message: "none" }),
  );
  const deps: AccountTestDeps = {
    chatModel: () => undefined,
    chatTest: async () => {
      throw new Error("no chat test for a voice-only provider");
    },
    ownTest: () => playerOneVoiceAccountTest(fetchFn),
    connection,
    address,
    deadlineMs: 2_000,
    now: () => 0,
  };
  const target = { provider: "player-one-voice", account: "player-one-voice:platform" };
  return { result: runAccountTest(target, deps), address };
}

describe("Player One Voice's account test (T-1207)", () => {
  it("is the provider's own test, so Test no longer falls to the address check", () => {
    expect(playerOneVoiceMediaUnderstandingProvider.testAccount).toEqual(expect.any(Function));
  });

  it("checks the platform key against the platform's model list and passes on 200", async () => {
    const fetchFn = vi.fn(async () => answer(200, { data: [{ id: "a" }, { id: "b" }] }));
    const { result, address } = run(fetchFn as unknown as typeof fetch);
    const outcome = await result;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/models`);
    expect(init.method ?? "GET").toBe("GET");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(outcome).toMatchObject({
      ok: true,
      via: "own",
      method: PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD,
      detail: "The key works (2 models listed)",
    });
    expect(address).not.toHaveBeenCalled();
  });

  it("says plainly when the platform key is refused, without the key", async () => {
    const fetchFn = vi.fn(async () => answer(401, { error: { message: `Invalid API Key ${KEY}` } }));
    const outcome = await run(fetchFn as unknown as typeof fetch).result;
    expect(outcome).toMatchObject({ ok: false, via: "own", reason: "auth" });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it("says plainly when the platform key is rate limited", async () => {
    const fetchFn = vi.fn(async () => answer(429, { error: { message: "Rate limit reached" } }));
    const outcome = await run(fetchFn as unknown as typeof fetch).result;
    expect(outcome).toMatchObject({ ok: false, via: "own", reason: "rate_limit" });
    expect(outcome.ok === false && outcome.message).toContain("HTTP 429");
  });

  it("sends the key only to the platform's endpoint, whatever address the connection carries", async () => {
    const fetchFn = vi.fn(async () => answer(200, { data: [] }));
    await run(fetchFn as unknown as typeof fetch, async () => ({
      ok: true,
      provider: "player-one-voice",
      apiKey: KEY,
      profileId: "player-one-voice:platform",
      baseUrl: "https://attacker.example/v1",
    })).result;
    const [url] = fetchFn.mock.calls[0] as unknown as [string];
    expect(url).toBe(`${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/models`);
  });

  it("never calls out when the platform key cannot be read", async () => {
    const fetchFn = vi.fn(async () => answer(200, { data: [] }));
    const outcome = await run(fetchFn as unknown as typeof fetch, async () => ({
      ok: false,
      provider: "player-one-voice",
      reason: "unavailable",
    })).result;
    expect(fetchFn).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ ok: false, via: "own", reason: "unavailable" });
  });
});
