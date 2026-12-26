import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../extensions/cliproxy/src/virtual-account-errors.js";
import { clearRestingAccountsForTests } from "../agents/auth-profiles/account-rest.js";
import { getActiveModelCooldown } from "../agents/auth-profiles/model-cooldowns.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import {
  clearVirtualAccountFailureTracesForTests,
  getLastVirtualAccountFailureTrace,
  type ResolvedVirtualTransport,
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

function makeVirtualTransport(headers: Record<string, string>): ResolvedVirtualTransport {
  const adapter = createCliProxyVirtualAccountAdapter();
  const conn = {
    providerId: "cliproxy",
    connectionProfileId: "cliproxy:default",
    baseUrl: "http://127.0.0.1:8317/v1",
  };
  const via = {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "auth-a1",
    label: "CLIProxyAPI",
  };
  return {
    adapter,
    conn,
    via,
    profileId: "anthropic:via:cliproxy:a1",
    provider: "anthropic",
    modelId: "claude-sonnet-5-5",
    baseUrl: "http://127.0.0.1:8317",
    api: "anthropic-messages",
    token: CLIENT_KEY,
    wireModelId: "a1/claude-sonnet-5-5",
    headers,
    fetch: globalThis.fetch,
    classifyError: (err) => adapter.classifyError(conn, via, err),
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

describe("protocol-proxy virtual account transport seam (/proxy/anthropic, /proxy/responses)", () => {
  let tempAgentDir: string;

  beforeEach(() => {
    tempAgentDir = mkdtempSync(path.join(tmpdir(), "p1-5-proxy-vt-"));
    clearRestingAccountsForTests();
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

    const limited = vi.fn(() => undefined);
    const attempted: Array<{ profileId?: string; url?: string; wireModelId?: string; xApiKey?: string }> = [];
    const req = {
      headers: { "anthropic-beta": "prompt-caching-2024-07-31", accept: "text/event-stream" },
    } as unknown as IncomingMessage;

    const result = await attemptAccounts<string>({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      cfg: ROUTER_CFG,
      pool: { ...inactivePool(store), limitMet: limited },
      walk,
      modelCall: true,
      now: () => now,
      attempt: async (account) => {
        const vt = account.virtualTransport;
        const url = vt ? buildVirtualAnthropicUrl(vt.baseUrl, "messages") : undefined;
        const headers = vt ? buildVirtualAnthropicHeaders(req, vt, { harnessKey: false }) : undefined;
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
    // The pool is told which model it was met on, so it finds that rest and why.
    expect(limited).toHaveBeenCalledExactlyOnceWith("anthropic:via:cliproxy:a1", {
      until: now + 120_000,
      reason: "auth_unavailable",
      modelId: "claude-sonnet-5-5",
    });
    expect(cd?.traceId).toBe("20261204000000-abcdef0123456789-req-11");
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.cooldownUntil).toBeUndefined();
    expect(getActiveModelCooldown(store, "anthropic:via:cliproxy:a2", "claude-sonnet-5-5", now)).toBeUndefined();
    expect(getLastVirtualAccountFailureTrace("anthropic:via:cliproxy:a1")?.traceId).toBe(
      "20261204000000-abcdef0123456789-req-11",
    );
  });

  it.each(["fallover", "wait"] as const)(
    "cools nothing on an auth_unavailable that quotes a provider overload, and keeps to the harness's own setting (%s)",
    async (onLimit) => {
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
      // What a pool set to wait answers: the session stays on this account.
      const limited = vi.fn(() => (onLimit === "wait" ? {} : undefined));
      const refused = vi.fn();

      const result = await attemptAccounts<string>({
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        cfg: ROUTER_CFG,
        pool: { ...inactivePool(store), onLimit, limitMet: limited, accountRefused: refused },
        walk,
        modelCall: true,
        now: () => now,
        attempt: async (account) =>
          account.profileId === "anthropic:via:cliproxy:a1"
            ? {
                refusal: {
                  status: 503,
                  headers: new Headers(),
                  body: JSON.stringify({
                    type: "error",
                    error: {
                      type: "api_error",
                      message:
                        "auth_unavailable: no auth available (providers=claude, model=a1/claude-sonnet-5-5; last upstream error: overloaded_error: Overloaded)",
                    },
                  }),
                },
              }
            : { served: "ok-from-a2" },
      });

      if (onLimit === "wait") {
        expect(result).toMatchObject({ refusal: { status: 503, profileId: "anthropic:via:cliproxy:a1" } });
      } else {
        expect(result).toEqual({ served: "ok-from-a2", profileId: "anthropic:via:cliproxy:a2" });
      }
      expect(getActiveModelCooldown(store, "anthropic:via:cliproxy:a1", "claude-sonnet-5-5", now)).toBeUndefined();
      expect(limited).toHaveBeenCalledExactlyOnceWith("anthropic:via:cliproxy:a1", undefined, "paused");
      expect(refused).not.toHaveBeenCalled();
    },
  );

  // The next request of a harness: one that moves on starts from an account that can answer, one set to wait from its own.
  it.each([
    ["fallover", ["a1", "a2", "a2"]],
    ["wait", ["a1", "a1"]],
  ] as const)("asks a resting account again only when the harness is held to it (%s)", async (onLimit, asked) => {
    const now = Date.now();
    const first = "anthropic:via:cliproxy:a1";
    const account = (prefix: string) =>
      makeViaProfile({ provider: "anthropic", prefix, ref: `auth-${prefix}`, servedModels: ["claude-sonnet-5-5"] });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        [first]: account("a1"),
        "anthropic:via:cliproxy:a2": account("a2"),
      },
      order: { anthropic: [first, "anthropic:via:cliproxy:a2"] },
    };
    saveAuthProfileStore(store, tempAgentDir);
    const prefixes: string[] = [];
    const request = async () =>
      await attemptAccounts<string>({
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        cfg: ROUTER_CFG,
        pool: { ...inactivePool(store), onLimit, limitMet: () => (onLimit === "wait" ? {} : undefined) },
        walk: createAccountWalk({
          provider: "anthropic",
          model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
          modelId: "claude-sonnet-5-5",
          api: "anthropic-messages",
          cfg: ROUTER_CFG,
          agentDir: tempAgentDir,
          store,
          now: () => now,
          preferredProfile: first,
          ...(onLimit === "wait" ? { restrictTo: first } : {}),
        }),
        modelCall: true,
        now: () => now,
        attempt: async (attempted) => {
          prefixes.push(attempted.profileId === first ? "a1" : "a2");
          return attempted.profileId === first
            ? {
                refusal: {
                  status: 503,
                  headers: new Headers(),
                  body: '{"error":{"message":"auth_unavailable: no auth available (last upstream error: overloaded_error: Overloaded)"}}',
                },
              }
            : { served: "ok" };
        },
      });

    await request();
    await request();

    expect(prefixes).toEqual(asked);
  });

  it("sets 20 s connectionHealth hold on network failure and fails over immediately to direct account without cooling sibling router accounts", async () => {
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        "openai:via:cliproxy:a6": makeViaProfile({
          provider: "openai",
          prefix: "a6",
          ref: "auth-a6",
          servedModels: ["gpt-6-codex"],
        }),
        "openai:via:cliproxy:a7": makeViaProfile({
          provider: "openai",
          prefix: "a7",
          ref: "auth-a7",
          servedModels: ["gpt-6-codex"],
        }),
        "openai:direct": {
          type: "api_key",
          provider: "openai",
          key: "direct-openai-key",
        },
      },
      order: {
        openai: ["openai:via:cliproxy:a6", "openai:via:cliproxy:a7", "openai:direct"],
      },
    };

    const walk = createAccountWalk({
      provider: "openai",
      model: { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      modelId: "gpt-6-codex",
      api: "openai-responses",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now,
    });

    const triedProfiles: string[] = [];
    const result = await attemptAccounts<string>({
      provider: "openai",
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

    expect(result).toEqual({ served: "ok-from-direct", profileId: "openai:direct" });
    // Sibling a7 on the same dead router was skipped immediately!
    expect(triedProfiles).toEqual(["openai:via:cliproxy:a6", "openai:direct"]);
    // Neither a6 nor a7 received a per-model or account cooldown.
    expect(getActiveModelCooldown(store, "openai:via:cliproxy:a6", "gpt-6-codex", now)).toBeUndefined();
    expect(getActiveModelCooldown(store, "openai:via:cliproxy:a7", "gpt-6-codex", now)).toBeUndefined();
    expect(store.usageStats?.["openai:via:cliproxy:a6"]).toBeUndefined();
    expect(store.usageStats?.["openai:via:cliproxy:a7"]).toBeUndefined();

    // A second request 5 seconds later skips both router accounts straight to direct because of the 20 s hold.
    const secondWalk = createAccountWalk({
      provider: "openai",
      model: { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      modelId: "gpt-6-codex",
      api: "openai-responses",
      cfg: ROUTER_CFG,
      agentDir: tempAgentDir,
      store,
      now: () => now + 5_000,
    });
    const firstCandidate = await secondWalk.next();
    expect(firstCandidate?.profileId).toBe("openai:direct");
    expect(secondWalk.routerUnreachable?.()).toBe(true);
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

  function claudeCodeShapedRequest(): IncomingMessage {
    return {
      headers: {
        accept: "text/event-stream",
        "anthropic-beta": "claude-code-20250219,effort-2025-11-24",
        "anthropic-version": "2023-06-01",
        "user-agent": "claude-cli/2.1.328 (external, cli)",
        "x-app": "cli",
        "x-stainless-lang": "js",
        "x-stainless-package-version": "0.74.0",
        "x-stainless-os": "Linux",
        "x-stainless-arch": "x64",
        "x-stainless-runtime": "node",
        "x-stainless-runtime-version": "v22.19.0",
        "x-stainless-retry-count": ["0", "1"],
        authorization: "Bearer caller-seat-token",
        "x-api-key": "caller-api-key",
        cookie: "session=secret",
        "proxy-authorization": "Basic abc",
        host: "127.0.0.1:8080",
        "content-length": "999",
        "x-claude-code-session-id": "sess-123",
        "x-claude-code-agent-id": "agent-456",
        "x-unrelated": "drop-me",
        "x-app-extra": "drop-me-too",
        "user-agent-extra": "drop-me-too",
        "x-stainlessx": "drop-me-too",
      },
    } as unknown as IncomingMessage;
  }

  it("forwards User-Agent, X-App, and X-Stainless-* for a harness key while stripping credentials and unrelated headers", () => {
    const headers = buildVirtualAnthropicHeaders(
      claudeCodeShapedRequest(),
      makeVirtualTransport({ "x-api-key": CLIENT_KEY }),
      { harnessKey: true },
    );

    expect(headers).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-dangerous-direct-browser-access": "true",
      "anthropic-beta": "claude-code-20250219,effort-2025-11-24",
      "anthropic-version": "2023-06-01",
      "user-agent": "claude-cli/2.1.328 (external, cli)",
      "x-app": "cli",
      "x-stainless-lang": "js",
      "x-stainless-package-version": "0.74.0",
      "x-stainless-os": "Linux",
      "x-stainless-arch": "x64",
      "x-stainless-runtime": "node",
      "x-stainless-runtime-version": "v22.19.0",
      "x-stainless-retry-count": "0,1",
      "x-api-key": CLIENT_KEY,
    });
  });

  it("omits empty caller identity headers and lets transport.headers win last in buildVirtualAnthropicHeaders", () => {
    const req = {
      headers: {
        "user-agent": "   ",
        "x-app": "",
        "x-stainless-os": "Linux",
      },
    } as unknown as IncomingMessage;

    const headers = buildVirtualAnthropicHeaders(
      req,
      makeVirtualTransport({ "x-api-key": CLIENT_KEY, "x-stainless-os": "override" }),
      { harnessKey: true },
    );

    expect(headers["user-agent"]).toBeUndefined();
    expect(headers["x-app"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["x-stainless-os"]).toBe("override");
    expect(headers["x-api-key"]).toBe(CLIENT_KEY);
  });
  it("strips User-Agent, X-App, and X-Stainless-* for a key that is not a harness's, whatever the request claims", () => {
    const headers = buildVirtualAnthropicHeaders(
      claudeCodeShapedRequest(),
      makeVirtualTransport({ "x-api-key": CLIENT_KEY }),
      { harnessKey: false },
    );

    expect(headers).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-dangerous-direct-browser-access": "true",
      "anthropic-beta": "claude-code-20250219,effort-2025-11-24",
      "anthropic-version": "2023-06-01",
      "x-api-key": CLIENT_KEY,
    });
  });
});
