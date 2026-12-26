/**
 * A pin on `<router>/<model>` from the chat's own model selection to the walk, by who pinned it. Only the operator's
 * own pick (a pin with no actor stamp: their picker or `/model`) may use the router: its copies when one serves the
 * model, the router connection itself when none does. Auto's, an agent's and a rule's pins are refused plainly, never moved
 * to the route's model unseen.
 */

import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "cliproxy" },
    { id: "unprefixed-model", name: "Unprefixed", provider: "cliproxy" },
  ]),
}));

import * as authProfilesRuntime from "../../agents/auth-profiles.runtime.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../../agents/context-cache.js";
import { getApiKeyForModel } from "../../agents/model-auth.js";
import {
  formatTerminalModelFailureForUser,
  type ModelFallbackFailureError,
} from "../../agents/model-fallback-failure.js";
import { runWithModelFallback } from "../../agents/model-fallback.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import * as poolsStore from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createModelSelectionState } from "./model-selection.js";

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture

const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  key: ROUTER_KEY,
  accountKind: "subscription",
  servedModels: ["claude-opus-5-5"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

const STORE = {
  version: 1,
  profiles: {
    "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
    "anthropic:via:cliproxy:a1": routerCopy("a1"),
    "anthropic:via:cliproxy:a2": routerCopy("a2"),
    "anthropic:direct": { type: "api_key", provider: "anthropic", key: "fixture-anthropic-key" }, // secret-scan-ok: inert fixture
  },
} as unknown as AuthProfileStore;

const SESSION_KEY = "agent:main:telegram:router-pin";

async function selectionFor(model: string, modelInitiatedBy?: "auto" | "agent" | "rule") {
  const entry: SessionEntry = {
    sessionId: "router-pin",
    updatedAt: Date.now(),
    providerOverride: "cliproxy",
    modelOverride: model,
    ...(modelInitiatedBy ? { modelInitiatedBy } : {}),
  };
  return createModelSelectionState({
    cfg: {},
    agentId: "main",
    agentCfg: undefined,
    sessionEntry: entry,
    sessionStore: { [SESSION_KEY]: entry },
    sessionKey: SESSION_KEY,
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    hasModelDirective: false,
    route: {
      primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
      fallbacks: [],
      source: "default",
      poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      poolName: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
    },
  });
}

describe("a <router>/<model> pin by who pinned it", () => {
  let tmpDir = "";
  let agentDir = "";
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-router-pin-source-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(STORE), "utf8");
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    flushRouterCaches();
    vi.restoreAllMocks();
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => ({
        baseUrl: "http://127.0.0.1:8317",
        api: "anthropic-messages",
        token: ROUTER_KEY, // secret-scan-ok: inert fixture
        wireModelId: "a1/claude-opus-5-5",
        headers: {},
      }),
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(STORE);
    // A single-pool install with a pool list: Default holds every router copy, never the connection itself.
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2", "anthropic:direct"],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("the operator's pin of a model no copy serves keeps the pin and runs on the router connection", async () => {
    const state = await selectionFor("unprefixed-model");
    expect({ provider: state.provider, model: state.model }).toEqual({
      provider: "cliproxy",
      model: "unprefixed-model",
    });
    expect(state.pinned).toBe(true);
    expect(state.operatorPinned).toBe(true);

    const run = vi.fn(async () => "ok");
    await runWithModelFallback({
      cfg: {},
      agentDir,
      provider: state.provider,
      model: state.model ?? "",
      pickedModel: true,
      operatorPickedModel: state.operatorPinned === true,
      poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      fallbacksOverride: [],
      run,
    });
    expect(run).toHaveBeenCalledWith(
      "cliproxy",
      "unprefixed-model",
      expect.objectContaining({ operatorPickedModel: true }),
    );
    // The runner asks with the same pick and gets the connection's key.
    const resolved = await getApiKeyForModel({
      model: { id: "unprefixed-model", provider: "cliproxy", api: "openai-completions" } as never,
      store: STORE,
      poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      routableFor: "chat",
      use: "on-purpose",
    });
    expect(resolved.profileId).toBe("cliproxy:default");
  });

  it("the operator's pin of a model a copy serves keeps the pin and runs on the copies", async () => {
    const state = await selectionFor("claude-opus-5-5");
    expect({ provider: state.provider, model: state.model }).toEqual({
      provider: "cliproxy",
      model: "claude-opus-5-5",
    });
    expect(state.operatorPinned).toBe(true);

    const run = vi.fn(async () => "ok");
    await runWithModelFallback({
      cfg: {},
      agentDir,
      provider: state.provider,
      model: state.model ?? "",
      pickedModel: true,
      operatorPickedModel: true,
      poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      fallbacksOverride: [],
      run,
    });
    expect(run).toHaveBeenCalledWith(
      "anthropic",
      "claude-opus-5-5",
      expect.objectContaining({ allowedProfileIds: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"] }),
    );
  });

  it.each([
    ["unprefixed-model", { provider: "cliproxy", operatorPickedModel: true }],
    [
      "claude-opus-5-5",
      { provider: "anthropic", allowedProfileIds: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"] },
    ],
  ])("compacts a chat too long for the operator's pin of %s on the accounts its turn runs on", async (model, asked) => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`cliproxy/${model}`, 32_000);
    let projected = 40_000;
    const beforeUndersizedCandidate = vi.fn(async () => {
      projected = 4_000;
      return { compacted: true, projectedInputTokens: projected };
    });
    try {
      await runWithModelFallback({
        cfg: {},
        agentDir,
        provider: "cliproxy",
        model,
        pickedModel: true,
        operatorPickedModel: true,
        poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        fallbacksOverride: [],
        sessionInputTokens: projected,
        getProjectedInputTokens: () => projected,
        beforeUndersizedCandidate,
        run: vi.fn(async () => "ok"),
      });
    } finally {
      MODEL_CONTEXT_TOKEN_CACHE.delete(`cliproxy/${model}`);
    }
    expect(beforeUndersizedCandidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model, ...asked }));
  });

  const owners = { auto: "Auto's", agent: "an agent's", rule: "a rule's" };
  for (const by of ["auto", "agent", "rule"] as const) {
    for (const model of ["unprefixed-model", "claude-opus-5-5"]) {
      it(`${owners[by]} pin of cliproxy/${model} is kept, not operator's, and refused plainly`, async () => {
        const state = await selectionFor(model, by);
        // Kept, so the turn does not move to the route's model unseen.
        expect({ provider: state.provider, model: state.model }).toEqual({ provider: "cliproxy", model });
        expect(state.pinned).toBe(true);
        expect(state.operatorPinned).toBeUndefined();

        const run = vi.fn(async () => "unexpected");
        const failure = await runWithModelFallback({
          cfg: {},
          agentDir,
          provider: state.provider,
          model: state.model ?? "",
          pickedModel: true,
          ...(state.operatorPinned ? { operatorPickedModel: true } : {}),
          poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
          fallbacksOverride: ["anthropic/claude-sonnet-4-6"],
          run,
        }).then(
          () => undefined,
          (error: unknown) => error as ModelFallbackFailureError,
        );
        // What the person reads: the refusal's own words, never advice to reconnect.
        const text = formatTerminalModelFailureForUser(failure!);
        expect(text).toMatch(/only the operator's own pick may use it/);
        expect(text).not.toMatch(/reconnect/i);
        expect(run).not.toHaveBeenCalled();
      });
    }
  }
});
