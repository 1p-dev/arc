import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { readPlayerOneProviderAccountLimit } from "../../../extensions/player-one-provider/refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getActiveModelCooldown, isProfileModelInCooldown } from "../auth-profiles/model-cooldowns.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { describeUnavailableAccounts } from "../auth-profiles/unavailable-accounts.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { FailoverError } from "../failover-error.js";
import { formatTerminalModelFailureForUser, isModelFallbackFailureError } from "../model-fallback-failure.js";
import { runWithModelFallback } from "../model-fallback.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { createProviderAccountFailureReporter } from "./provider-account-failure.js";

const ROUTER_TEST_KEY = "router-client-test-key"; // secret-scan-ok: inert test fixture
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" } as const;
const CODEX_RESETS_IN_SECONDS = 46_186;
const MODEL_COOLDOWN_RESET_SECONDS = 46_184;

const REAL_USAGE_LIMIT_REACHED_BODY = JSON.stringify({
  limit_window_minutes: 10080,
  message: "The usage limit has been reached",
  plan_type: "plus",
  resets_in_seconds: CODEX_RESETS_IN_SECONDS,
  type: "usage_limit_reached",
});

const REAL_MODEL_COOLDOWN_BODY = JSON.stringify({
  code: "model_cooldown",
  last_upstream_error: "usage_limit_reached",
  message: "All credentials for model gpt-6.2-astra are cooling down",
  model: "gpt-6.2-astra",
  reset_seconds: MODEL_COOLDOWN_RESET_SECONDS,
});

const REAL_KEY_QUOTA_EXHAUSTED_BODY = JSON.stringify({
  error: {
    type: "rate_limit_error",
    code: "rate_limit_exceeded",
    message: 'API key subscription quota exhausted: "weekly" 100% of $20. Quota resets at 2026-12-10T10:53:00Z.',
  },
});

const REAL_KEY_CONCURRENCY_BODY = JSON.stringify({
  error: {
    type: "rate_limit_error",
    code: "rate_limit_exceeded",
    message: "API key concurrency limit reached: 5 active requests of 5 allowed.",
  },
});

const REAL_AUTH_401_BODY = JSON.stringify({
  error: {
    type: "authentication_error",
    code: "invalid_api_key",
    message: "Invalid API key",
  },
});

type FakeRouterMode =
  | "usage_limit_reached"
  | "model_cooldown"
  | "key_quota_exhausted"
  | "key_concurrency"
  | "auth_401"
  | "upstream_anthropic_rate_limit";

type RecordedRequest = { model: string; auth?: string };

let server: http.Server;
let baseUrl: string;
let fakeMode: FakeRouterMode = "usage_limit_reached";
let recordedRequests: RecordedRequest[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let model = "";
      try {
        const parsed = JSON.parse(raw) as { model?: unknown };
        model = typeof parsed.model === "string" ? parsed.model : "";
      } catch {
        model = "";
      }
      recordedRequests.push({ model, auth: req.headers.authorization });

      if (fakeMode === "auth_401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(REAL_AUTH_401_BODY);
        return;
      }
      if (fakeMode === "key_quota_exhausted") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
        res.end(REAL_KEY_QUOTA_EXHAUSTED_BODY);
        return;
      }
      if (fakeMode === "key_concurrency") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(REAL_KEY_CONCURRENCY_BODY);
        return;
      }
      if (model === "gpt-6.2-astra") {
        if (fakeMode === "model_cooldown") {
          res.writeHead(429, {
            "content-type": "application/json",
            "retry-after": String(MODEL_COOLDOWN_RESET_SECONDS),
          });
          res.end(REAL_MODEL_COOLDOWN_BODY);
          return;
        }
        if (fakeMode === "upstream_anthropic_rate_limit") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "180" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "rate_limit_error",
                message: "This request would exceed your organization's rate limit.",
              },
            }),
          );
          return;
        }
        res.writeHead(429, { "content-type": "application/json" });
        res.end(REAL_USAGE_LIMIT_REACHED_BODY);
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp-ok", model, output_text: `served by ${model}` }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

async function callFakeRouter(params: {
  provider: string;
  model: string;
  profileId: string;
  store: AuthProfileStore;
  agentDir: string;
  now?: () => number;
}): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ROUTER_TEST_KEY}`,
    },
    body: JSON.stringify({ model: params.model, input: "hello" }),
  });
  const text = await res.text();
  if (res.ok) {
    return text;
  }
  const formattedError =
    res.status === 429 && text.includes("usage_limit_reached")
      ? `OpenAI API error (429): ${text}`
      : `${res.status} ${text}`;
  const wireErr = Object.assign(new Error(formattedError), {
    status: res.status,
    headers: res.headers,
  });
  const reporter = createProviderAccountFailureReporter({
    provider: params.provider,
    profileId: params.profileId,
    modelId: params.model,
    store: params.store,
    agentDir: params.agentDir,
    ...(params.now ? { now: params.now } : {}),
  });
  const verdict = await reporter.report(wireErr);
  const nowMs = params.now?.() ?? Date.now();
  const retryAfterMs =
    verdict.cooldownUntil !== undefined && verdict.cooldownUntil > nowMs
      ? verdict.cooldownUntil - nowMs
      : undefined;
  throw new FailoverError(formattedError, {
    reason: verdict.failoverReason ?? "unknown",
    provider: params.provider,
    model: params.model,
    profileId: params.profileId,
    status: res.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

function makeClientKeyRouterStore(provider: "cliproxy" | "player-one-provider", profileSuffix = "default"): AuthProfileStore {
  const profileId = `${provider}:${profileSuffix}`;
  return {
    version: 1,
    profiles: {
      [profileId]: {
        type: "api_key",
        provider,
        key: ROUTER_TEST_KEY,
        ownerBilling: { mode: "flat_rate", setAt: "2026-12-09T22:00:00Z" },
      },
    },
    accountPlaces: {
      [profileId]: { chat: "routable" },
    },
    arcUse: {
      [profileId]: ARC_USE_ON,
    },
    usageStats: {},
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-model-429-isolation-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  recordedRequests = [];
  fakeMode = "usage_limit_reached";
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  setRoutingDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("router model-scoped 429 isolation (T-1209)", () => {
  it("cools only gpt-6.2-astra for resets_in_seconds on client-key-only cliproxy while claude-sonnet-5-5 serves", async () => {
    const store = makeClientKeyRouterStore("cliproxy");
    saveAuthProfileStore(store, tempDir);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["cliproxy:default"],
      strategy: { kind: "inherit" },
    });

    const beforeMs = Date.now();
    const cfg = {} as PlayerOneConfig;
    const firstTurn = await runWithModelFallback({
      cfg,
      provider: "cliproxy",
      model: "gpt-6.2-astra",
      agentDir: tempDir,
      fallbacksOverride: ["cliproxy/claude-sonnet-5-5"],
      run: async (provider, model) =>
        await callFakeRouter({
          provider,
          model,
          profileId: "cliproxy:default",
          store,
          agentDir: tempDir,
        }),
    });

    expect(firstTurn.provider).toBe("cliproxy");
    expect(firstTurn.model).toBe("claude-sonnet-5-5");
    expect(firstTurn.result).toContain("served by claude-sonnet-5-5");
    expect(recordedRequests.map((r) => r.model)).toEqual(["gpt-6.2-astra", "claude-sonnet-5-5"]);

    // Whole profile stays healthy; only gpt-6.2-astra is cooled for ~46186 seconds.
    expect(isProfileInCooldown(store, "cliproxy:default")).toBe(false);
    expect(store.usageStats?.["cliproxy:default"]?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.["cliproxy:default"]?.usageCooldownUntil).toBeUndefined();
    expect(isProfileModelInCooldown(store, "cliproxy:default", "claude-sonnet-5-5")).toBe(false);
    const modelCooldown = getActiveModelCooldown(store, "cliproxy:default", "gpt-6.2-astra");
    expect(modelCooldown).toBeDefined();
    expect(modelCooldown!.until).toBeGreaterThanOrEqual(beforeMs + CODEX_RESETS_IN_SECONDS * 1000 - 2_000);
    expect(modelCooldown!.until).toBeLessThanOrEqual(Date.now() + CODEX_RESETS_IN_SECONDS * 1000 + 2_000);

    // Second turn skips gpt-6.2-astra immediately without calling the router for it, and serves claude-sonnet-5-5.
    recordedRequests = [];
    const secondTurn = await runWithModelFallback({
      cfg,
      provider: "cliproxy",
      model: "gpt-6.2-astra",
      agentDir: tempDir,
      fallbacksOverride: ["cliproxy/claude-sonnet-5-5"],
      run: async (provider, model) =>
        await callFakeRouter({
          provider,
          model,
          profileId: "cliproxy:default",
          store,
          agentDir: tempDir,
        }),
    });
    expect(secondTurn.model).toBe("claude-sonnet-5-5");
    expect(recordedRequests.map((r) => r.model)).toEqual(["claude-sonnet-5-5"]);
  });

  it("cools only the named model on router model_cooldown 429 while sibling models keep serving", async () => {
    fakeMode = "model_cooldown";
    const store = makeClientKeyRouterStore("cliproxy");
    saveAuthProfileStore(store, tempDir);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["cliproxy:default"],
      strategy: { kind: "inherit" },
    });

    const beforeMs = Date.now();
    const res = await runWithModelFallback({
      cfg: {} as PlayerOneConfig,
      provider: "cliproxy",
      model: "gpt-6.2-astra",
      agentDir: tempDir,
      fallbacksOverride: ["cliproxy/claude-sonnet-5-5"],
      run: async (provider, model) =>
        await callFakeRouter({
          provider,
          model,
          profileId: "cliproxy:default",
          store,
          agentDir: tempDir,
        }),
    });

    expect(res.model).toBe("claude-sonnet-5-5");
    expect(isProfileInCooldown(store, "cliproxy:default")).toBe(false);
    const cd = getActiveModelCooldown(store, "cliproxy:default", "gpt-6.2-astra");
    expect(cd?.reason).toBe("model_cooldown");
    expect(cd!.until).toBeGreaterThanOrEqual(beforeMs + MODEL_COOLDOWN_RESET_SECONDS * 1000 - 2_000);
    expect(isProfileModelInCooldown(store, "cliproxy:default", "claude-sonnet-5-5")).toBe(false);
  });

  it("cools only the exhausted model on Player One Provider (both default and plan profiles) while other models keep serving", async () => {
    for (const suffix of ["default", "plan-pro"] as const) {
      recordedRequests = [];
      const profileId = `player-one-provider:${suffix}`;
      const store = makeClientKeyRouterStore("player-one-provider", suffix);
      saveAuthProfileStore(store, tempDir);
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [profileId],
        strategy: { kind: "inherit" },
      });

      fakeMode = "usage_limit_reached";
      const beforeMs = Date.now();
      const res = await runWithModelFallback({
        cfg: {} as PlayerOneConfig,
        provider: "player-one-provider",
        model: "gpt-6.2-astra",
        agentDir: tempDir,
        fallbacksOverride: ["player-one-provider/claude-sonnet-5-5"],
        run: async (provider, model) =>
          await callFakeRouter({
            provider,
            model,
            profileId,
            store,
            agentDir: tempDir,
          }),
      });

      expect(res.provider).toBe("player-one-provider");
      expect(res.model).toBe("claude-sonnet-5-5");
      expect(isProfileInCooldown(store, profileId)).toBe(false);
      expect(store.usageStats?.[profileId]?.cooldownUntil).toBeUndefined();
      expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBeUndefined();
      const cd = getActiveModelCooldown(store, profileId, "gpt-6.2-astra");
      expect(cd).toBeDefined();
      expect(cd!.until).toBeGreaterThanOrEqual(beforeMs + CODEX_RESETS_IN_SECONDS * 1000 - 2_000);
      expect(isProfileModelInCooldown(store, profileId, "claude-sonnet-5-5")).toBe(false);
    }

    // Upstream Anthropic rate_limit_error passed through Player One Provider is not misread as key-wide plan exhaustion.
    expect(
      readPlayerOneProviderAccountLimit({
        status: 429,
        headers: new Headers({ "retry-after": "180" }),
        body: JSON.stringify({
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "This request would exceed your organization's rate limit.",
          },
        }),
        now: Date.now(),
      }),
    ).toBeUndefined();
  });

  it("preserves per-model isolation and exact resets_in_seconds on synced :via: accounts", async () => {
    const now = Date.UTC(2026, 11, 9, 22, 3, 16);
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: ROUTER_TEST_KEY,
        },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key",
          provider: "openai-codex",
          key: ROUTER_TEST_KEY,
          accountKind: "subscription",
          servedModels: ["gpt-6.2-astra", "gpt-6-sol"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "codex-plus.json",
            label: "CLIProxyAPI",
          },
        },
      },
      arcUse: { "openai-codex:via:cliproxy:a6": ARC_USE_ON },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);

    fakeMode = "usage_limit_reached";
    await expect(
      callFakeRouter({
        provider: "openai-codex",
        model: "gpt-6.2-astra",
        profileId: "openai-codex:via:cliproxy:a6",
        store,
        agentDir: tempDir,
        now: () => now,
      }),
    ).rejects.toBeInstanceOf(FailoverError);

    expect(isProfileInCooldown(store, "openai-codex:via:cliproxy:a6", now)).toBe(false);
    expect(isProfileModelInCooldown(store, "openai-codex:via:cliproxy:a6", "gpt-6-sol", now)).toBe(false);
    const cd = getActiveModelCooldown(store, "openai-codex:via:cliproxy:a6", "gpt-6.2-astra", now);
    expect(cd?.until).toBe(now + CODEX_RESETS_IN_SECONDS * 1000);
  });

  it("still cools the whole profile on a 401 auth refusal and on cpa-key-billing key-wide quota exhaustion", async () => {
    for (const provider of ["cliproxy", "player-one-provider"] as const) {
      const profileId = `${provider}:default`;
      const store = makeClientKeyRouterStore(provider);
      saveAuthProfileStore(store, tempDir);
      fakeMode = "auth_401";

      await expect(
        callFakeRouter({
          provider,
          model: "gpt-6.2-astra",
          profileId,
          store,
          agentDir: tempDir,
        }),
      ).rejects.toBeInstanceOf(FailoverError);

      expect(isProfileInCooldown(store, profileId)).toBe(true);
      expect(getActiveModelCooldown(store, profileId, "gpt-6.2-astra")).toBeUndefined();
    }

    // Key-wide cpa-key-billing subscription quota exhaustion cools the whole profile until reset.
    const quotaStore = makeClientKeyRouterStore("cliproxy");
    saveAuthProfileStore(quotaStore, tempDir);
    fakeMode = "key_quota_exhausted";
    await expect(
      callFakeRouter({
        provider: "cliproxy",
        model: "gpt-6.2-astra",
        profileId: "cliproxy:default",
        store: quotaStore,
        agentDir: tempDir,
      }),
    ).rejects.toBeInstanceOf(FailoverError);
    expect(isProfileInCooldown(quotaStore, "cliproxy:default")).toBe(true);
    expect(quotaStore.usageStats?.["cliproxy:default"]?.usageCooldownUntil).toBeGreaterThan(Date.now());

    // Key-wide concurrency limit (Retry-After: 1) is transient and does not cool the whole profile.
    const concStore = makeClientKeyRouterStore("cliproxy");
    saveAuthProfileStore(concStore, tempDir);
    fakeMode = "key_concurrency";
    await expect(
      callFakeRouter({
        provider: "cliproxy",
        model: "gpt-6.2-astra",
        profileId: "cliproxy:default",
        store: concStore,
        agentDir: tempDir,
      }),
    ).rejects.toBeInstanceOf(FailoverError);
    expect(isProfileInCooldown(concStore, "cliproxy:default")).toBe(false);
    expect(getActiveModelCooldown(concStore, "cliproxy:default", "gpt-6.2-astra")).toBeUndefined();
  });

  it("keeps direct provider accounts cooling the whole profile on usage_limit_reached", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "tok", // secret-scan-ok: inert fixture
          refresh: "ref", // secret-scan-ok: inert fixture
          expires: Date.now() + 3_600_000,
        },
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);
    fakeMode = "usage_limit_reached";

    await expect(
      callFakeRouter({
        provider: "openai-codex",
        model: "gpt-6.2-astra",
        profileId: "openai-codex:default",
        store,
        agentDir: tempDir,
      }),
    ).rejects.toBeInstanceOf(FailoverError);

    expect(isProfileInCooldown(store, "openai-codex:default")).toBe(true);
    expect(getActiveModelCooldown(store, "openai-codex:default", "gpt-6.2-astra")).toBeUndefined();
  });

  it("names the model, account, reset clock, and next step when nothing can serve", async () => {
    for (const provider of ["cliproxy", "player-one-provider"] as const) {
      const profileId = `${provider}:default`;
      const store = makeClientKeyRouterStore(provider);
      saveAuthProfileStore(store, tempDir);
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [profileId],
        strategy: { kind: "inherit" },
      });
      fakeMode = "usage_limit_reached";

      let caught: unknown;
      try {
        await runWithModelFallback({
          cfg: {} as PlayerOneConfig,
          provider,
          model: "gpt-6.2-astra",
          agentDir: tempDir,
          fallbacksOverride: [],
          run: async (prov, model) =>
            await callFakeRouter({
              provider: prov,
              model,
              profileId,
              store,
              agentDir: tempDir,
            }),
        });
      } catch (err) {
        caught = err;
      }

      expect(isModelFallbackFailureError(caught)).toBe(true);
      if (!isModelFallbackFailureError(caught)) {
        continue;
      }
      const userMessage = formatTerminalModelFailureForUser(caught);
      expect(userMessage).toContain(`${provider}/gpt-6.2-astra`);
      expect(userMessage).toContain("(default)");
      expect(userMessage).toMatch(/resets (?:on \d{4}-\d{2}-\d{2} )?at \d{2}:\d{2} UTC/);
      expect(userMessage).toContain("pick another model");

      // Unavailable-account wording also names the model rather than blaming the whole account.
      const unavailable = describeUnavailableAccounts({
        store,
        profileIds: [profileId],
        providerLabel: provider === "player-one-provider" ? "Player One Provider" : "CLIProxyAPI",
        modelId: "gpt-6.2-astra",
      });
      expect(unavailable.message).toContain("gpt-6.2-astra");
      expect(unavailable.message).toContain("(default)");
      expect(unavailable.message).toMatch(/UTC\)\./);
      expect(unavailable.message).not.toContain("cooling down after failed requests");
    }

    // Mixed-causes walk (like Example Org's log: cliproxy/gpt-6.2-astra rate-limited + openai-codex/gpt-6-luna signed out).
    const mixedStore = makeClientKeyRouterStore("cliproxy");
    saveAuthProfileStore(mixedStore, tempDir);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["cliproxy:default"],
      strategy: { kind: "inherit" },
    });
    fakeMode = "usage_limit_reached";

    let mixedErr: unknown;
    try {
      await runWithModelFallback({
        cfg: {} as PlayerOneConfig,
        provider: "cliproxy",
        model: "gpt-6.2-astra",
        agentDir: tempDir,
        fallbacksOverride: ["openai-codex/gpt-6-luna"],
        run: async (prov, model) => {
          if (prov === "openai-codex") {
            throw new FailoverError("OAuth token expired", {
              reason: "auth",
              provider: prov,
              model,
              status: 401,
            });
          }
          return await callFakeRouter({
            provider: prov,
            model,
            profileId: "cliproxy:default",
            store: mixedStore,
            agentDir: tempDir,
          });
        },
      });
    } catch (err) {
      mixedErr = err;
    }

    expect(isModelFallbackFailureError(mixedErr)).toBe(true);
    if (isModelFallbackFailureError(mixedErr)) {
      const text = formatTerminalModelFailureForUser(mixedErr);
      expect(text).toContain("cliproxy/gpt-6.2-astra: rate-limited, about 13 hours to go");
      expect(text).toContain("openai-codex/gpt-6-luna: signed out on every usable account, needs reconnecting");
      expect(text).toMatch(/Next reset (?:on \d{4}-\d{2}-\d{2} )?at \d{2}:\d{2} UTC\./);
      expect(text).toContain("Admin → Routing & Models");
    }
  });
});
