import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "../../runtime/src/gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../runtime/src/gateway/protocol/client-info.js";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
};

useVitestBundledPlugins(["anthropic", "anthropic-subscription", "openai-codex", "xai", "xai-subscription"]);

/**
 * Every way a subscription sign-in can fail answers with its own clear error.
 *
 * Operator ruling, 2026-09-28, after a reconnect of a signed-out Claude account
 * left no trace: "It should have properly returned an error." These drive the
 * real start and callback handlers, and the gateway methods over them, through
 * each failure the sign-in can meet for every provider that uses the flow
 * (Claude, the ChatGPT subscription, xAI): the provider refusing the code, the
 * provider unreachable or silent, the pending sign-in lost to a restart, and a
 * sign-in that cannot start. Each must come back as a failure with its reason
 * code, in words that say what happened and what to do, and leave its reason
 * in the durable trail.
 */

const { handleOnboardOAuthStart, pendingOAuthSessions } =
  await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
const { handleOnboardOAuthCallback } = await import("../../runtime/src/agents/auth-profiles/oauth-callback.js");
const { onboardHandlers, withLastSignInAttempts } = await import("../../runtime/src/gateway/server-methods/onboard.js");

const XAI_DISCOVERY = {
  authorization_endpoint: "https://accounts.x.ai/oauth2/auth",
  token_endpoint: "https://accounts.x.ai/oauth2/token",
};

/** What the operator pastes for each provider: a code, or the redirect address. */
const PROVIDERS = [
  { provider: "anthropic", label: "Claude", pasted: "pasted-code" },
  {
    provider: "openai-codex",
    label: "ChatGPT subscription",
    pasted: "http://localhost:1455/auth/callback?code=pasted-code",
  },
  { provider: "xai", label: "xAI", pasted: "pasted-code" },
] as const;

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "signin-errors-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  pendingOAuthSessions.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** The durable trail's events, oldest first. */
function trail(): Array<Record<string, unknown>> {
  const file = path.join(stateDir, "oauth-debug.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

type ExchangeAnswer = (init: RequestInit | undefined) => Promise<Response>;

/**
 * Stub the network: xAI's discovery document answers normally, every token
 * endpoint answers with `exchange`. Returns the token calls' request options.
 */
function stubNetwork(exchange: ExchangeAnswer): Array<RequestInit | undefined> {
  const tokenCalls: Array<RequestInit | undefined> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify(XAI_DISCOVERY), { status: 200 });
      }
      tokenCalls.push(init);
      return exchange(init);
    }),
  );
  return tokenCalls;
}

async function startAndPaste(provider: string, pasted: string) {
  const log = logger();
  const started = await handleOnboardOAuthStart({ provider, profileId: `${provider}:d3`, log });
  if (!started.ok) throw new Error(started.error);
  return handleOnboardOAuthCallback({ sessionId: started.sessionId, callbackUrl: pasted, stateDir, log });
}

describe.each(PROVIDERS)("finishing a $label sign-in", ({ provider, label, pasted }) => {
  it("names a wrong, used or expired code as that, not as a bare HTTP status", async () => {
    stubNetwork(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));

    const result = await startAndPaste(provider, pasted);

    expect(result).toEqual({
      ok: false,
      code: "exchange_rejected",
      error:
        `${label} did not accept that code (HTTP 400, invalid_grant): it is wrong, has already been used or ` +
        "has expired. Start the sign-in again and paste the new code.",
    });
    expect(trail().at(-1)).toMatchObject({
      event: "oauth_connect_FAILED",
      provider,
      originProfileId: `${provider}:d3`,
      code: "exchange_rejected",
    });
  });

  it("names a provider outage as the provider's, with its status", async () => {
    stubNetwork(async () => new Response("<html>busy</html>", { status: 503 }));

    const result = await startAndPaste(provider, pasted);

    expect(result).toMatchObject({ ok: false, code: "exchange_rejected" });
    expect(!result.ok && result.error).toBe(
      `${label}'s sign-in service failed (HTTP 503). Wait a moment, then start the sign-in again.`,
    );
  });

  it("names a network failure as one", async () => {
    stubNetwork(async () => {
      throw new TypeError("fetch failed");
    });

    const result = await startAndPaste(provider, pasted);

    expect(result).toEqual({
      ok: false,
      code: "exchange_unreachable",
      error: `Arc could not reach ${label} to finish the sign-in (a network error). Start the sign-in again.`,
    });
    expect(
      trail()
        .filter((event) => event.event === "oauth_exchange_FAILED")
        .at(-1),
    ).toMatchObject({
      provider,
      code: "network_error",
    });
  });

  it("bounds the exchange, and says so when the provider does not answer in time", async () => {
    // Unbounded, a silent token endpoint kept the callback running after the
    // browser had given up at 30 seconds, and a late success then landed
    // behind a screen that had already said it failed.
    const tokenCalls = stubNetwork(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });

    const result = await startAndPaste(provider, pasted);

    expect(tokenCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({
      ok: false,
      code: "exchange_unreachable",
      error:
        `Arc could not reach ${label} to finish the sign-in (it did not answer within 15 seconds). ` +
        "Start the sign-in again.",
    });
    expect(
      trail()
        .filter((event) => event.event === "oauth_exchange_FAILED")
        .at(-1),
    ).toMatchObject({
      provider,
      code: "request_timeout",
    });
  });
});

describe("a sign-in finished after its pending session is gone", () => {
  /** The id a process before the last restart would have issued. */
  function issuedBeforeARestart(sessionId: string): string {
    const [, issued, uuid] = sessionId.split(".");
    return ["0badb0070000", issued, uuid].join(".");
  }

  it("fails through the gateway as 'the service restarted; start again', with its reason, never as success", async () => {
    stubNetwork(async () => {
      throw new Error("the token endpoint must not be called");
    });
    const started = await handleOnboardOAuthStart({ provider: "anthropic", profileId: "anthropic:d3" });
    if (!started.ok) throw new Error(started.error);
    const respond = vi.fn();
    const broadcast = vi.fn();

    await onboardHandlers["onboard.oauth.callback"]!({
      params: {
        sessionId: issuedBeforeARestart(started.sessionId),
        callbackUrl: "pasted-code",
        profileId: "anthropic:d3",
      },
      respond,
      client: OPERATOR_CLIENT,
      context: { broadcast, logGateway: logger() },
    } as never);

    expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, {
      code: "onboard_oauth_failed",
      message: "This sign-in expired because Arc restarted after it began. Start the sign-in again.",
      details: { reason: "session_restarted" },
    });
    expect(broadcast).not.toHaveBeenCalled();
    expect(trail().at(-1)).toMatchObject({
      event: "oauth_connect_FAILED",
      provider: "anthropic",
      originProfileId: "anthropic:d3",
      code: "session_restarted",
    });
  });

  it("puts that failure on the account's card when Providers is next opened", async () => {
    const started = await handleOnboardOAuthStart({ provider: "anthropic", profileId: "anthropic:d3" });
    if (!started.ok) throw new Error(started.error);
    await handleOnboardOAuthCallback({
      sessionId: issuedBeforeARestart(started.sessionId),
      callbackUrl: "pasted-code",
      profileId: "anthropic:d3",
      stateDir,
      log: logger(),
    });

    const status = withLastSignInAttempts({
      hasCredentials: true,
      sources: ["auth-profiles"],
      providers: [
        { id: "anthropic:d3", provider: "anthropic", source: "profile", type: "oauth" },
        { id: "anthropic:d1", provider: "anthropic", source: "profile", type: "oauth" },
      ],
    } as never);

    expect(status.providers[0]?.lastSignIn).toMatchObject({
      status: "failed",
      code: "session_restarted",
      summary: "Arc restarted between starting the sign-in and pasting the code",
    });
    expect(status.providers[1]?.lastSignIn).toBeUndefined();
  });
});

describe("a sign-in that cannot start", () => {
  it("answers through the gateway with its reason, and leaves it in the trail", async () => {
    // xAI's discovery document is the one network call a start makes.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    const respond = vi.fn();

    await onboardHandlers["onboard.oauth.start"]!({
      params: { provider: "xai", profileId: "xai:me" },
      respond,
      context: { logGateway: logger() },
    } as never);

    expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, {
      code: "onboard_oauth_failed",
      message: "Could not start the xAI sign-in: xAI OAuth discovery failed (HTTP 503). Try again in a moment.",
      details: { reason: "start_failed" },
    });
    expect(trail().at(-1)).toMatchObject({
      event: "oauth_connect_FAILED",
      provider: "xai",
      originProfileId: "xai:me",
      code: "start_failed",
    });
  });
});
