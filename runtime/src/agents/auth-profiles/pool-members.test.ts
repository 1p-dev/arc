/**
 * An account that only drops off the Accounts rows temporarily (an expired sign-in token, a switched-off keyless
 * provider, a transient read error) must keep its pool memberships and never be moved into Default Pool (D-1207).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import {
  beginProviderPoolRemoval,
  isPoolMembershipCandidate,
  isProviderBeingRemovedFromPools,
  reconcileAccountPoolMembership,
  startAccountPoolMembershipWatcher,
} from "./pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

let stateDir = "";
let agentDir = "";
const saved: Record<string, string | undefined> = {};

function writeAuthProfiles(profiles: Record<string, unknown>) {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function seedPools(g1: string[]) {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:a"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({ id: "g1", name: "G1", isDefault: false, accountOrder: g1, strategy: { kind: "inherit" } });
}

beforeEach(() => {
  // A released removal guard schedules a reconcile: keep it inside each test, never after its state dir is gone.
  vi.useFakeTimers();
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    saved[k] = process.env[k];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-members-keep-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  // Run a reconcile a released guard scheduled while this test's state is still here (it also frees the schedule).
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("reconcileAccountPoolMembership: temporarily absent accounts keep their pools", () => {
  it("a G1-only sign-in token that expires and is renewed stays in G1 and out of Default", () => {
    const apiKey = { type: "api_key", provider: "anthropic", key: "test-a" }; // secret-scan-ok -- inert test fixture
    const token = (expires: number) => ({ type: "token", provider: "anthropic", token: "test-g1", expires }); // secret-scan-ok -- inert test fixture
    writeAuthProfiles({ "anthropic:a": apiKey, "anthropic:g1": token(Date.now() + 3_600_000) });
    seedPools(["anthropic:g1"]);
    reconcileAccountPoolMembership({ stateDir });

    writeAuthProfiles({ "anthropic:a": apiKey, "anthropic:g1": token(Date.now() - 1_000) });
    reconcileAccountPoolMembership({ stateDir });

    writeAuthProfiles({ "anthropic:a": apiKey, "anthropic:g1": token(Date.now() + 3_600_000) });
    reconcileAccountPoolMembership({ stateDir });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
  });

  it("a G1-only keyless store-only provider switched off and on again stays in G1 and out of Default", () => {
    writeAuthProfiles({ "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" } }); // secret-scan-ok -- inert test fixture
    const saveRow = (enabled: boolean) =>
      upsertProvider(
        {
          id: "t-local",
          type: "openai_compat",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          enabled,
          discovery: true,
        },
        "connect",
      );
    saveRow(true);
    seedPools(["t-local:config"]);
    reconcileAccountPoolMembership({ stateDir });

    saveRow(false);
    reconcileAccountPoolMembership({ stateDir });

    saveRow(true);
    reconcileAccountPoolMembership({ stateDir });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["t-local:config"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
  });

  it("a switched-off keyless provider in no pool joins Default, where its row offers the switch", () => {
    writeAuthProfiles({ "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" } }); // secret-scan-ok -- inert test fixture
    seedPools([]);
    upsertProvider({ id: "t-local", type: "openai_compat", enabled: false, discovery: false }, "connect");
    reconcileAccountPoolMembership({ stateDir });

    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a", "t-local:config"]);
  });

  it("excludes type: machine sign-ins from candidates, strips pre-existing rows once, and never adds new ones", () => {
    const apiKey = { type: "api_key", provider: "anthropic", key: "test-a" }; // secret-scan-ok -- inert test fixture
    const existingMachine = {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-win",
      status: "signed-in",
      statusAt: Date.now(),
    };
    const newMachine = {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-wsl",
      status: "signed-in",
      statusAt: Date.now(),
    };
    expect(
      isPoolMembershipCandidate(
        { version: 1, profiles: { "google-antigravity:node-win": existingMachine as never } },
        "google-antigravity:node-win",
      ),
    ).toBe(false);

    writeAuthProfiles({ "anthropic:a": apiKey, "google-antigravity:node-win": existingMachine });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", "google-antigravity:node-win"],
      strategy: { kind: "inherit" },
    });
    reconcileAccountPoolMembership({ stateDir });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);

    writeAuthProfiles({
      "anthropic:a": apiKey,
      "google-antigravity:node-win": existingMachine,
      "google-antigravity:node-wsl": newMachine,
    });
    reconcileAccountPoolMembership({ stateDir });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
  });

  it("skips candidates of a provider currently being removed while reconciling other providers normally", () => {
    const apiKey = { type: "api_key", provider: "anthropic", key: "test-a" }; // secret-scan-ok -- inert test fixture
    const openaiKey = { type: "api_key", provider: "openai", key: "test-o" }; // secret-scan-ok -- inert test fixture
    writeAuthProfiles({ "anthropic:a": apiKey });
    // Router row still in providers.db after its auth profile was deleted, before deleteProvider runs.
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://router.example.com/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });

    const releaseOuter = beginProviderPoolRemoval(["cliproxy"]);
    const releaseInner = beginProviderPoolRemoval(["CLIProxy"]);
    expect(isProviderBeingRemovedFromPools("cliproxy")).toBe(true);

    // Mid-remove reconcile must not place cliproxy:config, yet must still place an unrelated new account.
    writeAuthProfiles({ "anthropic:a": apiKey, "openai:default": openaiKey });
    const mid = reconcileAccountPoolMembership({ stateDir });
    expect(mid.placed).toEqual([{ id: "openai:default", poolId: DEFAULT_ACCOUNT_POOL_ID }]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a", "openai:default"]);

    // Releasing once (or calling release twice) keeps the guard active until the outer handle releases.
    releaseInner();
    releaseInner();
    expect(isProviderBeingRemovedFromPools("cliproxy")).toBe(true);
    expect(reconcileAccountPoolMembership({ stateDir }).placed).toEqual([]);

    releaseOuter();
    expect(isProviderBeingRemovedFromPools("cliproxy")).toBe(false);
  });
  it("places a same-provider re-add made during the removal once the removal ends", () => {
    const apiKey = { type: "api_key", provider: "anthropic", key: "test-a" }; // secret-scan-ok -- inert test fixture
    const openaiKey = { type: "api_key", provider: "openai", key: "test-o" }; // secret-scan-ok -- inert test fixture
    writeAuthProfiles({ "anthropic:a": apiKey });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });

    // As on a gateway: account writes reconcile through the watcher.
    const stop = startAccountPoolMembershipWatcher();
    try {
      const release = beginProviderPoolRemoval(["openai"]);
      // The operator connects openai again while its removal is still in flight: every reconcile skips it.
      writeAuthProfiles({ "anthropic:a": apiKey, "openai:default": openaiKey });
      expect(reconcileAccountPoolMembership({ stateDir }).placed).toEqual([]);
      vi.advanceTimersByTime(1000);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);

      release();
      vi.advanceTimersByTime(250);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a", "openai:default"]);
    } finally {
      stop();
    }
  });

  it("without the watcher a released removal places nothing by itself", () => {
    const apiKey = { type: "api_key", provider: "anthropic", key: "test-a" }; // secret-scan-ok -- inert test fixture
    const openaiKey = { type: "api_key", provider: "openai", key: "test-o" }; // secret-scan-ok -- inert test fixture
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAuthProfiles({ "anthropic:a": apiKey, "openai:default": openaiKey });

    beginProviderPoolRemoval(["byteplus"])();
    vi.advanceTimersByTime(1000);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
  });
});
