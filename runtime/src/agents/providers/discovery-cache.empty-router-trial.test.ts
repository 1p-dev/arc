import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, PLAYER_ONE_PLAN_META_KEY } from "../../canon/player-one-plans.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { ProviderRecord } from "./store.js";

const mocks = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  calls: [] as string[],
  removePlansAfterChatUse: vi.fn(async (_profileId: string, _overrides?: unknown) => ({
    status: "no-plans" as const,
  })),
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readProviders: () => mocks.records,
}));

vi.mock("../../gateway/player-one-plans-own-account.js", () => ({
  removePlansAfterChatUse: mocks.removePlansAfterChatUse,
}));

import { installProviderDiscoveryNotices } from "../../gateway/provider-discovery-notices.js";
import {
  type DiscoverFns,
  hasDiscoveredModelList,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  setWaitingTrialRouterSink,
} from "./discovery-cache.js";
import { removePlayerOnePlansForWaitingRouter } from "./player-one-plans-own-account.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const model = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

const routerRow: ProviderRecord = {
  id: "cliproxy",
  type: "cliproxy",
  baseUrl: "http://127.0.0.1:8317/v1",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
};

const discover: DiscoverFns = {
  ollama: async () => [],
  openaiCompat: async () => [model("claude-sonnet-4-5")],
};

let uninstallGatewayNotices: (() => void) | null = null;

afterEach(() => {
  uninstallGatewayNotices?.();
  uninstallGatewayNotices = null;
  setWaitingTrialRouterSink(null);
  resetDiscoveryCacheForTests();
  mocks.records = [];
  mocks.calls = [];
  mocks.removePlansAfterChatUse.mockReset();
});

describe("discovery pass triggers waiting-router trial removal after account sync", () => {
  it("runs removePlansAfterChatUse with removePlayerOnePlansForWaitingRouter via gateway wiring after syncDerived and waits for it", async () => {
    uninstallGatewayNotices = installProviderDiscoveryNotices();
    mocks.records = [
      routerRow,
      {
        id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        enabled: true,
        discovery: false,
        position: 1,
        meta: {
          [PLAYER_ONE_PLAN_META_KEY]: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
            waitingRouters: ["cliproxy"],
          },
        },
      },
    ];
    let listedWhenCalled = false;
    let releaseRemoval!: () => void;
    let removalStarted = false;
    mocks.removePlansAfterChatUse.mockImplementationOnce(async (id: string) => {
      mocks.calls.push(`remove:${id}`);
      listedWhenCalled = hasDiscoveredModelList(id);
      removalStarted = true;
      await new Promise<void>((done) => {
        releaseRemoval = done;
      });
      mocks.calls.push(`remove-done:${id}`);
      return { status: "no-plans" as const };
    });

    let passDone = false;
    const pass = refreshProviderDiscovery({
      discover,
      providers: [routerRow],
      readManagement: async () => ({ observedAt: 1, accounts: [] }),
      syncDerived: async () => {
        mocks.calls.push("syncDerived");
      },
      now: 1,
    }).then(() => {
      passDone = true;
    });

    await vi.waitFor(() => expect(removalStarted).toBe(true));
    expect(passDone).toBe(false);
    releaseRemoval();
    await pass;

    expect(mocks.calls).toEqual(["syncDerived", "remove:cliproxy", "remove-done:cliproxy"]);
    expect(listedWhenCalled).toBe(true);
    expect(mocks.removePlansAfterChatUse).toHaveBeenCalledWith("cliproxy", {
      remove: removePlayerOnePlansForWaitingRouter,
    });
  });

  it("leaves the trial and waiting router untouched when no hook is wired, and the next pass removes once wired", async () => {
    mocks.records = [
      routerRow,
      {
        id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        enabled: true,
        discovery: false,
        position: 1,
        meta: {
          [PLAYER_ONE_PLAN_META_KEY]: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
            waitingRouters: ["cliproxy"],
          },
        },
      },
    ];

    await refreshProviderDiscovery({
      discover,
      providers: [routerRow],
      readManagement: async () => ({ observedAt: 1, accounts: [] }),
      syncDerived: async () => {
        mocks.calls.push("syncDerived:1");
      },
      now: 1,
    });
    expect(mocks.calls).toEqual(["syncDerived:1"]);
    expect(mocks.removePlansAfterChatUse).not.toHaveBeenCalled();

    uninstallGatewayNotices = installProviderDiscoveryNotices();
    await refreshProviderDiscovery({
      discover,
      providers: [routerRow],
      readManagement: async () => ({ observedAt: 2, accounts: [] }),
      syncDerived: async () => {
        mocks.calls.push("syncDerived:2");
      },
      now: 2,
    });
    expect(mocks.calls).toEqual(["syncDerived:1", "syncDerived:2"]);
    expect(mocks.removePlansAfterChatUse).toHaveBeenCalledTimes(1);
    expect(mocks.removePlansAfterChatUse).toHaveBeenCalledWith("cliproxy", {
      remove: removePlayerOnePlansForWaitingRouter,
    });
  });

  it("twin: does not call removePlansAfterChatUse when nothing is remembered", async () => {
    uninstallGatewayNotices = installProviderDiscoveryNotices();
    mocks.records = [
      routerRow,
      {
        id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        enabled: true,
        discovery: false,
        position: 1,
        meta: {
          [PLAYER_ONE_PLAN_META_KEY]: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
          },
        },
      },
    ];

    await refreshProviderDiscovery({
      discover,
      providers: [routerRow],
      readManagement: async () => ({ observedAt: 1, accounts: [] }),
      syncDerived: async () => {
        mocks.calls.push("syncDerived");
      },
      now: 1,
    });

    expect(mocks.calls).toEqual(["syncDerived"]);
    expect(mocks.removePlansAfterChatUse).not.toHaveBeenCalled();
  });

  it("fails open when the gateway-wired removal rejects and clears the sink on uninstall", async () => {
    uninstallGatewayNotices = installProviderDiscoveryNotices();
    mocks.records = [
      routerRow,
      {
        id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        enabled: true,
        discovery: false,
        position: 1,
        meta: {
          [PLAYER_ONE_PLAN_META_KEY]: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
            waitingRouters: ["cliproxy"],
          },
        },
      },
    ];
    mocks.removePlansAfterChatUse.mockRejectedValueOnce(new Error("trial removal boom"));

    await expect(
      refreshProviderDiscovery({
        discover,
        providers: [routerRow],
        readManagement: async () => ({ observedAt: 1, accounts: [] }),
        syncDerived: async () => {},
        now: 1,
      }),
    ).resolves.toBeUndefined();
    expect(mocks.removePlansAfterChatUse).toHaveBeenCalledTimes(1);

    uninstallGatewayNotices();
    uninstallGatewayNotices = null;
    resetDiscoveryCacheForTests();
    mocks.removePlansAfterChatUse.mockClear();

    await refreshProviderDiscovery({
      discover,
      providers: [routerRow],
      readManagement: async () => ({ observedAt: 2, accounts: [] }),
      syncDerived: async () => {},
      now: 2,
    });
    expect(mocks.removePlansAfterChatUse).not.toHaveBeenCalled();
  });

  it("keeps installProviderDiscoveryNotices wired at gateway startup", () => {
    const serverImpl = readFileSync(resolve(HERE, "../../gateway/server.impl.ts"), "utf8");
    expect(serverImpl).toMatch(
      /import\s+\{[^}]*installProviderDiscoveryNotices[^}]*\}\s+from\s+"\.\/provider-discovery-notices\.js"/,
    );
    expect(serverImpl).toMatch(/installProviderDiscoveryNotices\(\)/);
  });
});
