import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import {
  clearModelAccountRefusals,
  isModelRefusedByAccount,
  noteModelServedByAccount,
} from "../../canon/model-account-refusal.js";
import { classifyErrorToSystemEntry } from "../../gateway/system-entry-classify.js";
import { getActiveModelCooldown } from "../auth-profiles/model-cooldowns.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { classifyFailoverReason, formatAssistantErrorText } from "../pi-embedded-helpers.js";
import { isRouterUpstreamOverload } from "../providers/router-upstream-overload.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { createProviderAccountFailureReporter } from "./provider-account-failure.js";

/**
 * A router 503 that quotes the provider's overload error is an overload, not a usage limit.
 */

const KEY = "router-client-test-value"; // secret-scan-ok
const NOW = Date.parse("2026-12-21T23:59:15.000Z");
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } as const;

/** The router's own envelope, as the OpenAI wire client words it. */
function openAi503(upstream: string | undefined, where = "providers=codex, model=a6/gpt-6.3-astra"): string {
  const reason = upstream === undefined ? "" : `; last upstream error: ${upstream}`;
  const message = `auth_unavailable: no auth available (${where}${reason})`;
  return `OpenAI API error (503): ${JSON.stringify({ message, type: "server_error" })}`;
}

const OVERLOADED = openAi503("server_is_overloaded: Our servers are currently overloaded. Please try again later.");
const SPENT = openAi503("usage_limit_reached: The usage limit has been reached");

const OVERLOADS: Array<[name: string, provider: string, model: string, body: string]> = [
  ["ChatGPT", "openai-codex", "gpt-6.3-astra", OVERLOADED],
  [
    "Claude, its own error body quoted",
    "anthropic",
    "claude-opus-5-5",
    `503 ${JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        message: `auth_unavailable: no auth available (providers=claude, model=a1/claude-opus-5-5; last upstream error: ${JSON.stringify(
          { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        )})`,
      },
    })}`,
  ],
  [
    "Claude, with the router's advice after its bracket",
    "anthropic",
    "claude-opus-5-5",
    `503 ${JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        message:
          "auth_unavailable: no auth available (providers=claude, model=a1/claude-opus-5-5; last upstream error: overloaded_error: Overloaded); check Claude auth/key session and cooldown state via /v0/management/auth-files",
      },
    })}`,
  ],
  [
    "an envelope cut short, with the provider's error in quotes",
    "openai-codex",
    "gpt-6.3-astra",
    OVERLOADED.slice(0, -12),
  ],
  [
    "Claude, a bare 529",
    "anthropic",
    "claude-opus-5-5",
    openAi503("529 status code (no body)", "providers=claude, model=a1/claude-opus-5-5"),
  ],
  [
    "Gemini",
    "google-antigravity",
    "gemini-4-neon-high",
    openAi503(
      `503 ${JSON.stringify({ error: { code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" } })}`,
      "providers=antigravity, model=a2/gemini-4-neon-high",
    ),
  ],
  [
    "Kimi",
    "kimi-coding",
    "kimi-k3",
    openAi503(
      "engine_overloaded_error: The engine is currently overloaded, please try again later",
      "providers=kimi, model=a4/kimi-k3",
    ),
  ],
  ["a 5xx with no overload word", "openai-codex", "gpt-6.3-astra", openAi503("502 upstream connect error")],
  [
    "the router's structured field",
    "openai-codex",
    "gpt-6.3-astra",
    `503 ${JSON.stringify({ error: { code: "auth_unavailable", message: "no auth available", last_upstream_error: "server_is_overloaded" } })}`,
  ],
];

const NOT_OVERLOADS: Array<[name: string, body: string]> = [
  ["no upstream error", openAi503(undefined)],
  ["a quoted usage limit", SPENT],
  ["a limit beside an overload word", openAi503("429 engine_overloaded_error: quota exceeded, try again later")],
  ["a quoted 404", openAi503("404 page not found, try again later")],
  ["a quoted sign-in failure", openAi503("401 token expired, please try again later")],
  // The envelope's own `server_error` type is the router's word, not the provider's.
  ["an upstream error it cannot place", openAi503("something else went wrong")],
  ["three digits that are no status", openAi503("tool 503 returned nothing")],
  ["only an invitation to try again later", openAi503("Something happened. Please try again later.")],
  // Cut short, so not JSON: what follows the message string is the router's own.
  [
    "a cut envelope whose own code is a 503",
    '503 {"error":{"message":"auth_unavailable: no auth available (last upstream error: something else)","code":503,"st',
  ],
  ["an hourly limit", openAi503("503 overloaded: your 5-hour limit is used up")],
  ["a daily limit", openAi503("overloaded: daily limit for this model")],
  ["a weekly limit", openAi503("overloaded, weekly limit")],
  ["a monthly limit", openAi503("overloaded, monthly limit")],
  ["a session limit", openAi503("overloaded, session limit")],
  ["a concurrency limit", openAi503("overloaded, concurrency limit")],
  ["a limit that was reached", openAi503("503 the limit has been reached")],
  ["a limit that was exceeded", openAi503("503 limit exceeded")],
  ["spent credits", openAi503("503 out of credits")],
  ["an empty balance", openAi503("503 insufficient balance")],
  ["a billing fault", openAi503("503 billing hold")],
  ["a payment fault", openAi503("503 payment needed")],
  ["a suspended account", openAi503("503 this account is suspended")],
  ["a deactivated account", openAi503("503 this workspace is deactivated")],
  ["an overload the router did not quote", "503 server_is_overloaded: Our servers are currently overloaded."],
];

describe("a router's auth_unavailable that quotes the provider's own error", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-upstream-overload-"));
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function storeFor(provider: string, model: string): { store: AuthProfileStore; via: string } {
    const via = `${provider}:via:cliproxy:a6`;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: KEY },
        [via]: {
          type: "api_key",
          provider,
          key: KEY,
          accountKind: "subscription",
          servedModels: [model],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "a6.json",
            label: "CLIProxyAPI",
          },
        },
      },
      arcUse: { [via]: ARC_USE_ON },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);
    return { store, via };
  }

  const report = (
    store: AuthProfileStore,
    provider: string,
    profileId: string,
    modelId: string,
    body: string,
    status = 503,
  ) =>
    createProviderAccountFailureReporter({
      provider,
      profileId,
      modelId,
      store,
      cfg: {},
      agentDir: tempDir,
      now: () => NOW,
    }).report(Object.assign(new Error(body), { status }));

  it.each(OVERLOADS)("reads an overload as one, on every path: %s", async (_name, provider, model, body) => {
    expect(classifyFailoverReason(body)).toBe("overloaded");
    expect(classifyErrorToSystemEntry(body).type).toBe("overloaded");

    // An account behind the router.
    const { store, via } = storeFor(provider, model);
    const synced = await report(store, provider, via, model, body);
    expect(synced).toMatchObject({ failoverReason: "overloaded", profileFailureReason: null, shouldRotate: true });
    expect(synced.cooldownUntil).toBeUndefined();
    // The router would only refuse again, so the next account goes without a second try on this one.
    expect(synced.transientRetryable).toBeUndefined();
    expect(getActiveModelCooldown(store, via, model, NOW)).toBeUndefined();

    // The router's own key, with every account behind it.
    const shared = await report(store, "cliproxy", "cliproxy:default", model, body);
    expect(shared).toMatchObject({ failoverReason: "overloaded", profileFailureReason: null });
    expect(shared.cooldownUntil).toBeUndefined();
    expect(getActiveModelCooldown(store, "cliproxy:default", model, NOW)).toBeUndefined();
    expect(store.usageStats?.["cliproxy:default"]?.cooldownUntil).toBeUndefined();
  });

  it("tells the reader the service is overloaded, never that a limit was reached", () => {
    const text = formatAssistantErrorText({
      role: "assistant",
      stopReason: "error",
      errorMessage: OVERLOADED,
      provider: "openai-codex",
      model: "gpt-6.3-astra",
    } as Parameters<typeof formatAssistantErrorText>[0]);
    expect(text).toBe("The AI service is temporarily overloaded. Please try again in a moment.");
  });

  it.each(NOT_OVERLOADS)("is not an overload: %s", (_name, body) => {
    expect(isRouterUpstreamOverload(body)).toBe(false);
  });

  it.each([
    ["no upstream error", openAi503(undefined)],
    ["a quoted usage limit", SPENT],
    ["a quoted 404", openAi503("404 page not found")],
  ])("still cools the model down for the default minute: %s", async (_name, body) => {
    const { store, via } = storeFor("openai-codex", "gpt-6.3-astra");
    const verdict = await report(store, "openai-codex", via, "gpt-6.3-astra", body);
    expect(verdict).toMatchObject({ failoverReason: "rate_limit", cooldownUntil: NOW + 60_000 });
    expect(getActiveModelCooldown(store, via, "gpt-6.3-astra", NOW)?.until).toBe(NOW + 60_000);
  });

  describe("a Claude model the router lists and the account doesn't have", () => {
    const MODEL = "claude-opus-5-6";
    const ANTHROPIC_404 = `404 ${JSON.stringify({
      type: "error",
      error: { type: "not_found_error", message: `model: ${MODEL}` },
    })}`;
    const QUOTED = `503 ${JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        message: `auth_unavailable: no auth available (providers=claude, model=a1/${MODEL}; last upstream error: not_found_error: model: ${MODEL})`,
      },
    })}`;
    const FORBIDDEN = `403 ${JSON.stringify({
      type: "error",
      error: { type: "permission_error", message: `Your account may not use model ${MODEL}.` },
    })}`;
    const GOOGLE_404 = `404 ${JSON.stringify({ error: { code: 404, message: "Requested entity was not found." } })}`;
    const ORGANISATION = `403 ${JSON.stringify({
      type: "error",
      error: {
        type: "permission_error",
        message: "OAuth authentication is currently not allowed for this organization.",
      },
    })}`;

    beforeEach(clearModelAccountRefusals);
    afterEach(clearModelAccountRefusals);

    it.each([
      ["Anthropic's 404", ANTHROPIC_404],
      ["the router's 503 that quotes it", QUOTED],
      ["a permission refusal that names the model", FORBIDDEN],
    ])("is refused by this account for the day, and nothing rests: %s", async (_name, body) => {
      const { store, via } = storeFor("anthropic", MODEL);
      const verdict = await report(store, "anthropic", via, MODEL, body, Number(body.slice(0, 3)));
      expect(verdict).toMatchObject({
        failoverReason: "model_unavailable_on_account",
        profileFailureReason: null,
        shouldRotate: true,
      });
      expect(verdict.cooldownUntil).toBeUndefined();
      const ref = { provider: "anthropic", modelId: MODEL, profileId: via };
      expect(isModelRefusedByAccount({ ...ref, now: NOW })).toBe(true);
      expect(isModelRefusedByAccount({ ...ref, modelId: "claude-opus-5-5", now: NOW })).toBe(false);
      expect(getActiveModelCooldown(store, via, MODEL, NOW)).toBeUndefined();
      expect(store.usageStats?.[via]?.disabledUntil).toBeUndefined();
    });

    it.each([
      ["Anthropic's 404", ANTHROPIC_404],
      ["the router's 503 that quotes it", QUOTED],
    ])("only rests for a minute where the account has served it: %s", async (_name, body) => {
      const { store, via } = storeFor("anthropic", MODEL);
      const ref = { provider: "anthropic", modelId: MODEL, profileId: via };
      noteModelServedByAccount(ref);
      const verdict = await report(store, "anthropic", via, MODEL, body, Number(body.slice(0, 3)));
      expect(verdict).toMatchObject({ failoverReason: "rate_limit", cooldownUntil: NOW + 60_000 });
      expect(isModelRefusedByAccount({ ...ref, now: NOW })).toBe(false);
    });

    it("reads no refusal into another vendor's plain 404, nor into a refusal of the whole organisation", async () => {
      const { store, via } = storeFor("anthropic", MODEL);
      const ref = { provider: "anthropic", modelId: MODEL, profileId: via, now: NOW };
      expect((await report(store, "anthropic", via, MODEL, GOOGLE_404, 404)).failoverReason).toBe("rate_limit");
      expect((await report(store, "anthropic", via, MODEL, ORGANISATION, 403)).failoverReason).toBe("auth_permanent");
      expect(isModelRefusedByAccount(ref)).toBe(false);
    });
  });

  it("still cools a real 429 usage limit down until its own reset", async () => {
    const { store, via } = storeFor("openai-codex", "gpt-6.3-astra");
    const body = `OpenAI API error (429): ${JSON.stringify({
      type: "usage_limit_reached",
      message: "The usage limit has been reached",
      resets_in_seconds: 7_200,
    })}`;
    const verdict = await createProviderAccountFailureReporter({
      provider: "openai-codex",
      profileId: via,
      modelId: "gpt-6.3-astra",
      store,
      cfg: {},
      agentDir: tempDir,
      now: () => NOW,
    }).report(Object.assign(new Error(body), { status: 429 }));
    expect(verdict.failoverReason).toBe("rate_limit");
    expect(getActiveModelCooldown(store, via, "gpt-6.3-astra", NOW)?.until).toBe(NOW + 7_200_000);
  });

  it.each([
    [
      "refused to this client version",
      "400 Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.",
    ],
    ["not listed", "404 model_not_found: The model `gpt-6.3-astra` does not exist, please try again later"],
  ])("still reads a model that is %s as a missing model", (_name, upstream) => {
    const body = openAi503(upstream);
    expect(isRouterUpstreamOverload(body)).toBe(false);
    expect(classifyFailoverReason(body)).toBe("model_not_found");
  });
});
