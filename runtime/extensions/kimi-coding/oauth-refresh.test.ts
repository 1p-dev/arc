import { describe, expect, it, vi } from "vitest";
import {
  describeOAuthRefreshExchangeError,
  isTerminalOAuthRefreshExchangeError,
} from "../../src/agents/auth-profiles/oauth-refresh-failure.js";
import type { ResolvedOAuthCredential } from "../../src/agents/auth-profiles/types.js";
import { textFromUnknown } from "../../src/shared/unknown-text.js";
import { KIMI_CODING_PUBLIC_CLIENT_ID, KIMI_CODING_TOKEN_ENDPOINT, refreshKimiCodingTokens } from "./oauth-refresh.js";

// The Kimi Code exchange at our own seam (#14): the classifier's evidence read
// off our own response instead of the pi-ai dist patch, and pi's bounded retry.

const stored = {
  type: "oauth",
  provider: "kimi-coding",
  access: "old-access",
  refresh: "old-refresh",
  expires: 1_700_000_000_000,
} satisfies ResolvedOAuthCredential;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const grant = { access_token: "new-access", refresh_token: "new-refresh", expires_in: 900 }; // secret-scan-ok: synthetic grant

function refresh(fetchFn: unknown, extra: { signal?: AbortSignal } = {}) {
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
  const pending = refreshKimiCodingTokens({
    credential: stored,
    fetchFn: fetchFn as never,
    now: () => 1_700_000_000_000,
    sleep,
    ...extra,
  });
  return { pending, sleep };
}

describe("refreshKimiCodingTokens", () => {
  it("rotates with pi's request", async () => {
    const fetchFn = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(textFromUnknown(url)).toBe(KIMI_CODING_TOKEN_ENDPOINT);
      expect(KIMI_CODING_TOKEN_ENDPOINT).toBe("https://auth.kimi.com/api/oauth/token");
      expect(init?.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(textFromUnknown(init?.body)))).toEqual({
        client_id: KIMI_CODING_PUBLIC_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: "old-refresh",
      });
      return jsonResponse(200, grant);
    });

    await expect(refresh(fetchFn).pending).resolves.toEqual({
      access: "new-access",
      refresh: "new-refresh",
      expires: 1_700_000_000_000 + 900_000,
    });
  });

  it("sends the token only to Kimi's own endpoint, whatever the environment says", async () => {
    // pi honoured these; a config write can set either, so the runtime does not.
    vi.stubEnv("KIMI_CODE_OAUTH_HOST", "http://127.0.0.1:9");
    vi.stubEnv("KIMI_OAUTH_HOST", "http://attacker.example");
    try {
      const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => jsonResponse(200, grant));
      await refresh(fetchFn).pending;
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe(KIMI_CODING_TOKEN_ENDPOINT);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      shape: "401 without a body",
      response: () => new Response("", { status: 401 }),
      code: "refresh_credential_rejected",
    },
    {
      shape: "invalid_grant",
      response: () => jsonResponse(400, { error: "invalid_grant", error_description: "refresh token expired" }),
      code: "invalid_grant",
    },
    {
      shape: "invalid_grant behind a 403",
      response: () => jsonResponse(403, { error: "invalid_grant" }),
      code: "invalid_grant",
    },
  ])("classifies $shape as a dead credential without retrying", async ({ response, code }) => {
    const fetchFn = vi.fn(async () => response());
    const { pending, sleep } = refresh(fetchFn);
    const error = await pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error).code).toBe(code);
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps a bare 403 transient and does not retry it", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(403, { error: "temporarily_unavailable" }));
    const error = await refresh(fetchFn).pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("retries a 429 three times with pi's backoff, then gives up transient", async () => {
    const fetchFn = vi.fn(async () => new Response("slow down", { status: 429 }));
    const { pending, sleep } = refresh(fetchFn);
    const error = await pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({ code: "rate_limited", httpStatus: 429 });
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it("recovers when a retry succeeds after throttling", async () => {
    const fetchFn = vi
      .fn<(...args: unknown[]) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(200, grant));
    await expect(refresh(fetchFn).pending).resolves.toMatchObject({ access: "new-access" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("never replays the rotating token after a 5xx or a lost answer, which may come after a rotation", async () => {
    // The coordinator's backoff retries later, as for every other provider.
    for (const answer of [
      async () => new Response("down", { status: 503 }),
      async () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const fetchFn = vi.fn(answer);
      const { pending, sleep } = refresh(fetchFn);
      const error = await pending.catch((cause: unknown) => cause);
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it("lets a recognised non-terminal code outweigh the 401", async () => {
    // invalid_client is a client problem, not a dead refresh token.
    const fetchFn = vi.fn(async () => jsonResponse(401, { error: "invalid_client" }));
    const error = await refresh(fetchFn).pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({ code: "invalid_client", httpStatus: 401 });
  });

  it("stops retrying once the caller's deadline has fired", async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async () => {
      controller.abort(new Error("OAuth token exchange timed out after 20000ms"));
      throw new TypeError("fetch failed");
    });
    const error = await refresh(fetchFn, { signal: controller.signal }).pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("never replays a token whose 2xx answer broke off mid-body", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"access_token":'));
              controller.error(new Error("socket hang up"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const error = await refresh(fetchFn).pending.catch((cause: unknown) => cause);
    expect(error).toMatchObject({ oauthRefreshCredentialConsumed: true });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("treats an unusable 2xx as consumed, because Kimi rotates the token", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { access_token: "new-access", expires_in: 900 }));
    const error = await refresh(fetchFn).pending.catch((cause: unknown) => cause);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error).code).toBe("missing_refresh_token");
  });
});
