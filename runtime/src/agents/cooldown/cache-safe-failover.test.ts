import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { isProfileModelInCooldown } from "../auth-profiles/model-cooldowns.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { createProviderAccountFailureReporter } from "./provider-account-failure.js";

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: "sk-router-client", // secret-scan-ok
      },
      "anthropic:via:cliproxy:a1": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-router-client", // secret-scan-ok
        accountKind: "subscription",
        servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "auth-1",
          label: "CLIProxyAPI",
        },
      },
      "anthropic:via:cliproxy:a2": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-router-client", // secret-scan-ok
        accountKind: "subscription",
        servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "auth-2",
          label: "CLIProxyAPI",
        },
      },
      "anthropic:direct": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-direct", // secret-scan-ok
        refresh: "ref-direct", // secret-scan-ok
        expires: Date.now() + 3_600_000,
      },
    },
    usageStats: {},
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-2-cache-safe-failover-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  clearVirtualAccountAdaptersForTests();
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  setRoutingDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("cache-safe same-model failover (D-1203)", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "walks same-model accounts in exact active pool flat order and keeps sticky account while healthy",
    () => {
      registerVirtualAccountAdapter({
        id: "cliproxy",
        listAccounts: async () => [],
        nameAccounts: async () => ({ ok: true, results: [] }),
        prepareRequest: () => null,
        fetchAccountUsage: async () => {
          throw new Error("unused");
        },
        classifyError: () => ({
          kind: "upstream_error",
          retryable: false,
          reason: "test",
          trace: { connectionProfileId: "cliproxy:default", status: 500 },
        }),
        connectionHealth: () => ({ healthy: true }),
      });
      const store = makeStore();
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:direct", "anthropic:via:cliproxy:a1"],
        strategy: { kind: "inherit" },
      });

      const ordered = resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
      });
      expect(ordered).toEqual(["anthropic:via:cliproxy:a2", "anthropic:direct", "anthropic:via:cliproxy:a1"]);

      // Sticky account stays first while healthy.
      const sticky = selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        preferredProfile: "anthropic:direct",
        preferredSource: "auto",
      });
      expect(sticky.profileId).toBe("anthropic:direct");
      expect(sticky.allInCooldown).toBe(false);
    },
  );

  it("records per-model Retry-After cooldown via adapter.classifyError and rotates immediately to next sibling account", async () => {
    const store = makeStore();
    saveAuthProfileStore(store, tempDir);
    const now = Date.now();
    const retryAt = now + 120_000;

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2", "anthropic:direct"],
      strategy: { kind: "inherit" },
    });

    const fakeAdapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => {
        throw new Error("unused");
      },
      classifyError: (_conn, via, err) => ({
        kind: "account_model_cooldown",
        retryAt,
        reason: "auth_unavailable",
        trace: {
          traceId: "cpa-trace-1",
          connectionProfileId: via?.connectionProfileId ?? "cliproxy:default",
          profileId: err.profileId,
          viaRef: via?.ref,
          modelId: err.modelId,
          status: 503,
          upstreamError: "upstream 404 wrapped in 503 auth_unavailable",
          retryAfterSec: 120,
        },
      }),
      connectionHealth: () => ({ healthy: true }),
    };
    registerVirtualAccountAdapter(fakeAdapter);

    const reporter = createProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a1",
      modelId: "claude-opus-5-5",
      store,
      agentDir: tempDir,
      now: () => now,
    });
    const verdict = await reporter.report(
      Object.assign(new Error("503 auth_unavailable: upstream 404"), { status: 503 }),
    );

    // Must rotate immediately — NEVER misclassified as `model_not_found` (`rotate: false`).
    expect(verdict.shouldRotate).toBe(true);
    expect(verdict.failoverReason).toBe("rate_limit");
    expect(isProfileModelInCooldown(store, "anthropic:via:cliproxy:a1", "claude-opus-5-5", now)).toBe(true);
    // Other models on a1 are NOT cooled!
    expect(isProfileModelInCooldown(store, "anthropic:via:cliproxy:a1", "claude-sonnet-5-5", now)).toBe(false);

    // Next selection for claude-opus-5-5 immediately picks sibling a2 (skipping cooled a1).
    const nextOpus = selectAuthProfile({
      store,
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      now,
    });
    expect(nextOpus.profileId).toBe("anthropic:via:cliproxy:a2");

    // Selection for claude-sonnet-5-5 still uses a1 (first in pool order).
    const nextSonnet = selectAuthProfile({
      store,
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      now,
    });
    expect(nextSonnet.profileId).toBe("anthropic:via:cliproxy:a1");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "skips sibling accounts on an unreachable router without cooling them and fails over to direct account of same model",
    async () => {
      const store = makeStore();
      const now = 1_700_000_000_000;
      let holdUntil = 0;

      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2", "anthropic:direct"],
        strategy: { kind: "inherit" },
      });

      const fakeAdapter: VirtualAccountAdapter = {
        id: "cliproxy",
        listAccounts: async () => [],
        nameAccounts: async () => ({ ok: true, results: [] }),
        prepareRequest: () => null,
        fetchAccountUsage: async () => {
          throw new Error("unused");
        },
        classifyError: (_conn, via, err) => {
          holdUntil = now + 20_000;
          return {
            kind: "connection_unreachable",
            holdUntil,
            reason: "ECONNREFUSED",
            trace: {
              connectionProfileId: via?.connectionProfileId ?? "cliproxy:default",
              profileId: err.profileId,
              viaRef: via?.ref,
              modelId: err.modelId,
            },
          };
        },
        connectionHealth: (_connId, ts = Date.now()) =>
          holdUntil > ts ? { healthy: false, reason: "connection_unreachable", until: holdUntil } : { healthy: true },
      };
      registerVirtualAccountAdapter(fakeAdapter);

      const reporter = createProviderAccountFailureReporter({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        modelId: "claude-opus-5-5",
        store,
        agentDir: tempDir,
        now: () => now,
      });
      const verdict = await reporter.report(new Error("fetch failed: ECONNREFUSED"));

      expect(verdict.shouldRotate).toBe(true);
      expect(verdict.connectionUnreachable).toEqual({
        connectionProfileId: "cliproxy:default",
        holdUntil: now + 20_000,
      });
      // Neither a1 nor a2 was cooled!
      expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.cooldownUntil).toBeUndefined();
      expect(store.usageStats?.["anthropic:via:cliproxy:a2"]?.cooldownUntil).toBeUndefined();

      // Next selection immediately skips BOTH a1 and a2 on the down router and lands on anthropic:direct.
      const next = selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now: now + 1_000,
      });
      expect(next.profileId).toBe("anthropic:direct");

      // After 20 s hold expires, a1 is healthy again automatically.
      const recovered = selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now: now + 21_000,
      });
      expect(recovered.profileId).toBe("anthropic:via:cliproxy:a1");
    },
  );

  it("marks transient 5xx without cooldown as transientRetryable for 1 bounded in-place retry", async () => {
    const store = makeStore();
    const now = 1_700_000_000_000;
    const reporter = createProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:direct",
      modelId: "claude-opus-5-5",
      store,
      agentDir: tempDir,
      now: () => now,
    });
    const verdict = await reporter.report(Object.assign(new Error("502 Bad Gateway"), { status: 502 }));
    expect(verdict.transientRetryable).toBe(true);
  });

  it("marks 408 and transient network/stream-drop failures as transientRetryable, but not stall guards, rate limits, or auth errors", async () => {
    const now = 1_700_000_000_000;
    const reportOnce = (error: unknown) =>
      createProviderAccountFailureReporter({
        provider: "anthropic",
        profileId: "anthropic:direct",
        modelId: "claude-opus-5-5",
        store: makeStore(),
        agentDir: tempDir,
        now: () => now,
      }).report(error);

    for (const err of [
      Object.assign(new Error("408 Request timed out."), { status: 408 }),
      new Error("408 Request timed out."),
      new Error("Connection error."),
      new Error("connect ECONNRESET"),
      new Error("Anthropic stream ended before message_stop"),
    ]) {
      const verdict = await reportOnce(err);
      expect(verdict.failoverReason).toBe("timeout");
      expect(verdict.transientRetryable).toBe(true);
    }

    for (const err of [
      new Error("Provider response stalled before first content (180s)."),
      new Error("Provider response stalled mid-stream (no events for 300s)."),
      new Error("429 rate limit exceeded"),
      new Error("401 unauthorized"),
      new Error("402 payment required"),
    ]) {
      const verdict = await reportOnce(err);
      expect(verdict.transientRetryable).not.toBe(true);
    }
  });
});
