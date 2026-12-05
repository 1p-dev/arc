import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../extensions/cliproxy/src/virtual-account-errors.js";
import { getActiveModelCooldown } from "../agents/auth-profiles/model-cooldowns.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import {
  clearVirtualAccountFailureTracesForTests,
  getLastVirtualAccountFailureTrace,
} from "../agents/providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { attemptAccounts } from "./protocol-proxy-account-attempts.js";
import { createAccountWalk } from "./protocol-proxy-account-walk.js";
import {
  buildVirtualAnthropicHeaders,
  buildVirtualAnthropicUrl,
  buildVirtualGoogleHeaders,
  buildVirtualGoogleUrl,
  buildVirtualResponsesHeaders,
  buildVirtualResponsesUrl,
  virtualTransportNetworkRefusal,
} from "./protocol-proxy-virtual-transport.js";

const CLIENT_KEY = "cpa-proxy-client-key-42"; // secret-scan-ok: unit test fixture
const ROUTER_CFG = {
  models: {
    providers: {
      cliproxy: { baseUrl: "http://127.0.0.1:8317/v1", models: [] },
    },
  },
};

function makeViaProfile(params: {
  provider: string;
  prefix: string;
  ref: string;
  servedModels: string[];
  connectionProfileId?: string;
}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: params.provider,
    key: CLIENT_KEY,
    accountKind: "subscription",
    servedModels: params.servedModels,
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: params.connectionProfileId ?? "cliproxy:default",
      prefix: params.prefix,
      ref: params.ref,
      label: "CLIProxyAPI",
    },
  };
}

function inactivePool(store: AuthProfileStore, listed?: string[]): HarnessPool {
  return {
    caller: undefined,
    onLimit: "fallover",
    walkOptions: {
      probeStatedRest: true,
      ...(listed ? { listed } : {}),
    },
    store,
    limitMet: () => undefined,
    accountRefused: () => {},
    served: async () => {},
    limitAtEnd: () => undefined,
    announce: async () => {},
  };
}

describe("protocol-proxy virtual account transport seam (/proxy/anthropic, /proxy/responses, /proxy/google)", () => {
  let tempAgentDir: string;

  beforeEach(() => {
    tempAgentDir = mkdtempSync(path.join(tmpdir(), "p1-5-proxy-vt-"));
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    clearVirtualAccountFailureTracesForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    clearVirtualAccountFailureTracesForTests();
    rmSync(tempAgentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("wires /proxy/anthropic via accounts, records per-model modelCooldowns on 503 auth_unavailable, and rotates to sibling", async () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        "anthropic:via:cliproxy:a1": makeViaProfile({
          provider: "anthropic",
          prefix: "a1",
          ref: "auth-a1",
          servedModels: ["claude-sonnet-5-5"],
        }),
        "anthropic:via:cliproxy:a2": makeViaProfile({
          provider: "anthropic",
          prefix: "a2",
          ref: "auth-a2",
          servedModels: ["claude-sonnet-5-5"],
        }),
      },
      order: { anthropic: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"] },
    };
    saveAuthProfileStore(store, tempAgentDir);

    const walk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
      modelId: "claude-sonnet-5-5",
      api: "anthropic-messages",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now,
    });

    const attempted: Array<{ profileId?: string; url?: string; wireModelId?: string; xApiKey?: string }> = [];
    const req = {
      headers: { "anthropic-beta": "prompt-caching-2024-07-31", accept: "text/event-stream" },
    } as unknown as IncomingMessage;

    const result = await attemptAccounts<string>({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      cfg: ROUTER_CFG,
      pool: inactivePool(store),
      walk,
      modelCall: true,
      now: () => now,
      attempt: async (account) => {
        const vt = account.virtualTransport;
        const url = vt ? buildVirtualAnthropicUrl(vt.baseUrl, "messages") : undefined;
        const headers = vt ? buildVirtualAnthropicHeaders(req, vt) : undefined;
        attempted.push({
          profileId: account.profileId,
          url,
          wireModelId: vt?.wireModelId,
          xApiKey: headers?.["x-api-key"],
        });
        if (account.profileId === "anthropic:via:cliproxy:a1") {
          return {
            refusal: {
              status: 503,
              headers: new Headers({
                "retry-after": "120",
                "x-cpa-trace-id": "20261204000000-abcdef0123456789-req-11",
              }),
              body: JSON.stringify({
                error: { code: "auth_unavailable", message: "account a1 cooling for claude-sonnet-5-5" },
              }),
            },
          };
        }
        return { served: "ok-from-a2" };
      },
    });

    expect(result).toEqual({ served: "ok-from-a2", profileId: "anthropic:via:cliproxy:a2" });
    expect(attempted).toEqual([
      {
        profileId: "anthropic:via:cliproxy:a1",
        url: "http://127.0.0.1:8317/v1/messages",
        wireModelId: "a1/claude-sonnet-5-5",
        xApiKey: CLIENT_KEY,
      },
      {
        profileId: "anthropic:via:cliproxy:a2",
        url: "http://127.0.0.1:8317/v1/messages",
        wireModelId: "a2/claude-sonnet-5-5",
        xApiKey: CLIENT_KEY,
      },
    ]);

    // Per-model cooldown recorded on a1 ONLY for claude-sonnet-5-5 (not account-wide cooldownUntil, not a2).
    const cd = getActiveModelCooldown(store, "anthropic:via:cliproxy:a1", "claude-sonnet-5-5", now);
    expect(cd).toBeDefined();
    expect(cd?.until).toBe(now + 120_000);
    expect(cd?.reason).toBe("auth_unavailable");
    expect(cd?.traceId).toBe("20261204000000-abcdef0123456789-req-11");
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.cooldownUntil).toBeUndefined();
    expect(getActiveModelCooldown(store, "anthropic:via:cliproxy:a2", "claude-sonnet-5-5", now)).toBeUndefined();
    expect(getLastVirtualAccountFailureTrace("anthropic:via:cliproxy:a1")?.traceId).toBe(
      "20261204000000-abcdef0123456789-req-11",
    );
  });

  it("sets 20 s connectionHealth hold on network failure and fails over immediately to direct account without cooling sibling router accounts", async () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        "openai-codex:via:cliproxy:a6": makeViaProfile({
          provider: "openai-codex",
          prefix: "a6",
          ref: "auth-a6",
          servedModels: ["gpt-6-codex"],
        }),
        "openai-codex:via:cliproxy:a7": makeViaProfile({
          provider: "openai-codex",
          prefix: "a7",
          ref: "auth-a7",
          servedModels: ["gpt-6-codex"],
        }),
        "openai-codex:direct": {
          type: "oauth",
          provider: "openai-codex",
          access: "direct-codex-token",
          refresh: "direct-codex-refresh",
          expires: now + 3_600_000,
        },
      },
      order: {
        "openai-codex": ["openai-codex:via:cliproxy:a6", "openai-codex:via:cliproxy:a7", "openai-codex:direct"],
      },
    };

    const walk = createAccountWalk({
      provider: "openai-codex",
      model: { provider: "openai-codex", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      modelId: "gpt-6-codex",
      api: "openai-responses",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now,
    });

    const triedProfiles: string[] = [];
    const result = await attemptAccounts<string>({
      provider: "openai-codex",
      modelId: "gpt-6-codex",
      cfg: ROUTER_CFG,
      pool: inactivePool(store),
      walk,
      modelCall: true,
      now: () => now,
      attempt: async (account) => {
        triedProfiles.push(account.profileId ?? "unknown");
        if (account.virtualTransport) {
          expect(buildVirtualResponsesUrl(account.virtualTransport.baseUrl)).toBe("http://127.0.0.1:8317/v1/responses");
          const headers = buildVirtualResponsesHeaders(true, account.virtualTransport);
          expect(headers.authorization).toBe(`Bearer ${CLIENT_KEY}`);
          expect(headers["chatgpt-account-id"]).toBeUndefined();
          return { refusal: virtualTransportNetworkRefusal(new Error("connect ECONNREFUSED 127.0.0.1:8317")) };
        }
        return { served: "ok-from-direct" };
      },
    });

    expect(result).toEqual({ served: "ok-from-direct", profileId: "openai-codex:direct" });
    // Sibling a7 on the same dead router was skipped immediately!
    expect(triedProfiles).toEqual(["openai-codex:via:cliproxy:a6", "openai-codex:direct"]);
    // Neither a6 nor a7 received a per-model or account cooldown.
    expect(getActiveModelCooldown(store, "openai-codex:via:cliproxy:a6", "gpt-6-codex", now)).toBeUndefined();
    expect(getActiveModelCooldown(store, "openai-codex:via:cliproxy:a7", "gpt-6-codex", now)).toBeUndefined();
    expect(store.usageStats?.["openai-codex:via:cliproxy:a6"]).toBeUndefined();
    expect(store.usageStats?.["openai-codex:via:cliproxy:a7"]).toBeUndefined();

    // A second request 5 seconds later skips both router accounts straight to direct because of the 20 s hold.
    const secondWalk = createAccountWalk({
      provider: "openai-codex",
      model: { provider: "openai-codex", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      modelId: "gpt-6-codex",
      api: "openai-responses",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now + 5_000,
    });
    const firstCandidate = await secondWalk.next();
    expect(firstCandidate?.profileId).toBe("openai-codex:direct");
    expect(secondWalk.routerUnreachable?.()).toBe(true);
  });

  it("wires /proxy/google via accounts onto /v1beta/models/<prefix>/<model>:<method> and records 429 Retry-After cooldowns", async () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        "google:via:cliproxy:a4": makeViaProfile({
          provider: "google",
          prefix: "a4",
          ref: "auth-g4",
          servedModels: ["gemini-3.1-pro"],
        }),
        "google:direct": {
          type: "api_key",
          provider: "google",
          key: "direct-google-key",
        },
      },
      order: { google: ["google:via:cliproxy:a4", "google:direct"] },
    };
    saveAuthProfileStore(store, tempAgentDir);

    const walk = createAccountWalk({
      provider: "google",
      model: {
        provider: "google",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      },
      modelId: "gemini-3.1-pro",
      api: "google-generative-ai",
      apiKeyOnly: true,
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now,
    });

    const seenUrls: string[] = [];
    const result = await attemptAccounts<string>({
      provider: "google",
      modelId: "gemini-3.1-pro",
      cfg: ROUTER_CFG,
      pool: inactivePool(store),
      walk,
      modelCall: true,
      now: () => now,
      attempt: async (account) => {
        if (account.virtualTransport) {
          const url = buildVirtualGoogleUrl(
            account.virtualTransport.baseUrl,
            account.virtualTransport.wireModelId,
            "streamGenerateContent",
          );
          expect(url).toBe("http://127.0.0.1:8317/v1beta/models/a4/gemini-3.1-pro:streamGenerateContent?alt=sse");
          const headers = buildVirtualGoogleHeaders(true, account.virtualTransport);
          expect(headers["x-goog-api-key"]).toBe(CLIENT_KEY);
          seenUrls.push(url!);
          return {
            refusal: {
              status: 429,
              headers: new Headers({ "retry-after": "90" }),
              body: JSON.stringify({ error: { message: "RESOURCE_EXHAUSTED" } }),
            },
          };
        }
        return { served: "ok-from-google-direct" };
      },
    });

    expect(result).toEqual({ served: "ok-from-google-direct", profileId: "google:direct" });
    expect(seenUrls).toHaveLength(1);
    const cd = getActiveModelCooldown(store, "google:via:cliproxy:a4", "gemini-3.1-pro", now);
    expect(cd?.until).toBe(now + 90_000);
    expect(cd?.reason).toBe("rate_limit");
  });

  it("skips not_serving virtual accounts in the proxy walk and falls through", async () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        "anthropic:via:cliproxy:a1": {
          ...makeViaProfile({
            provider: "anthropic",
            prefix: "a1",
            ref: "auth-empty",
            servedModels: [],
          }),
          display: { status: "not_serving" },
        },
        "anthropic:direct": {
          type: "api_key",
          provider: "anthropic",
          key: "direct-anthropic-key",
        },
      },
      order: { anthropic: ["anthropic:via:cliproxy:a1", "anthropic:direct"] },
    };
    saveAuthProfileStore(store, tempAgentDir);

    const walk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
      modelId: "claude-sonnet-5-5",
      api: "anthropic-messages",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now,
    });
    const first = await walk.next();
    expect(first?.profileId).toBe("anthropic:direct");
  });
});
