import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
    { id: "gpt-5", name: "GPT-5", provider: "openai" },
  ]),
}));

import * as authProfilesRuntime from "../../agents/auth-profiles.runtime.js";
import * as poolsStore from "../../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { buildEmbeddedRunBaseParams, resolveModelFallbackOptions } from "./agent-runner-utils.js";
import { createModelSelectionState } from "./model-selection.js";
import type { FollowupRun } from "./queue/types.js";

describe("channel turn pool payer fence", () => {
  let routingTempDir = "";

  beforeEach(() => {
    routingTempDir = mkdtempSync(path.join(os.tmpdir(), "p1-chan-pool-fence-"));
    setRoutingDbPathForTests(path.join(routingTempDir, "routing.db"));
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setRoutingDbPathForTests(null);
    if (routingTempDir) {
      rmSync(routingTempDir, { recursive: true, force: true });
      routingTempDir = "";
    }
  });

  it("blocks an out-of-pool stored model pin and clears a stale out-of-pool authProfileOverride", async () => {
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b", "openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });

    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" },
        "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
      },
    });

    const cfg: PlayerOneConfig = {};
    const entry: SessionEntry = {
      sessionId: "chan-sess-1",
      updatedAt: Date.now(),
      poolId: "pool-2",
      // Stored pin targets openai (zero accounts in Pool #2), plus stale authProfileOverride from Default Pool.
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "anthropic:acct-a",
      authProfileOverrideSource: "auto",
    };
    const sessionStore: Record<string, SessionEntry> = { "agent:main:telegram:1": entry };

    const state = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore,
      sessionKey: "agent:main:telegram:1",
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        poolId: "pool-2",
        poolName: "Pool #2",
      },
    });

    // Out-of-pool openai pin must NOT override Pool #2's anthropic route.
    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-sonnet-4-6");
    // Stale out-of-pool authProfileOverride must be cleared.
    expect(entry.authProfileOverride).toBeUndefined();
  });

  it("threads poolId through resolveModelFallbackOptions and buildEmbeddedRunBaseParams", () => {
    const run = {
      agentId: "main",
      agentDir: "/tmp/agent",
      sessionId: "chan-sess-2",
      sessionKey: "agent:main:telegram:2",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/ws",
      config: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      poolId: "pool-2",
      timeoutMs: 30_000,
      blockReplyBreak: "text_end",
    } as FollowupRun["run"];

    const fallbackOpts = resolveModelFallbackOptions(run);
    expect(fallbackOpts).toMatchObject({ poolId: "pool-2" });

    const baseParams = buildEmbeddedRunBaseParams({
      run,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      runId: "run-1",
      authProfile: {},
    });
    expect(baseParams).toMatchObject({ poolId: "pool-2" });
  });
});
