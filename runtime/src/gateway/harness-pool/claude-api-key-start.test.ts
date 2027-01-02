/**
 * End-to-end start and setup readiness for Claude Code on an install without the Claude sign-in add-on:
 * - A switched-on Claude API key starts Claude Code with nothing else set (no model or routing profile).
 * - A switched-off Claude API key (Chat off or turned off) is not used, and the start refuses saying what to do.
 * - `harness_setup` reports ready when the key is on, and names only ways to connect that exist on that install.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeHarnessSession } from "../../acp/control-plane/harness-endpoint.js";
import type { AcpRuntime } from "../../acp/runtime/types.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessCatalogueModels } from "../../agents/harness-model.js";
import { createHarnessCliInstaller } from "../../agents/harnesses/cli-install.js";
import { reportHarnessSetup } from "../../agents/harnesses/setup-report.js";
import { readRoutingProfile } from "../../agents/routing/profiles.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearActiveProviderManifestsCacheForTests, isProviderExtensionInstalled } from "../../plugins/providers.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { captureEnv } from "../../test-utils/env.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";
import { readHarnessEndpointModels } from "./served-models.js";

const CFG: PlayerOneConfig = {};
const FAMILY = (provider: string) => (provider === "anthropic" ? ["claude"] : []);
const SERVED_ANTHROPIC = async () =>
  curatedRowsForProvider("anthropic").map((row) => ({
    model: { provider: "anthropic", id: row.id, api: row.api ?? "anthropic-messages" },
  }));
const RUNTIME: AcpRuntime = {
  routesThroughEndpoint: () => true,
} as unknown as AcpRuntime;

const ENV_KEYS = [
  "HOME",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_BUNDLED_PLUGINS_DIR",
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;

function apiKeyStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:key": { type: "api_key", provider: "anthropic", key: "test-key" }, // secret-scan-ok
    },
    ...extra,
  };
  saveAuthProfileStore(store);
  clearRuntimeAuthProfileStoreSnapshots();
  return store;
}

beforeEach(() => {
  envSnapshot = captureEnv(ENV_KEYS);
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-api-key-start-"));
  const stateDir = path.join(root, "state");
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const configPath = path.join(stateDir, "1p.json");
  const bundledDir = path.join(root, "bundled-plugins");
  const anthropicDir = path.join(bundledDir, "anthropic");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(anthropicDir, { recursive: true });
  fs.writeFileSync(configPath, "{}\n");
  fs.writeFileSync(
    path.join(anthropicDir, "1p.plugin.json"),
    JSON.stringify({ id: "anthropic", providers: ["anthropic"], configSchema: { type: "object" } }),
  );
  fs.writeFileSync(path.join(anthropicDir, "index.ts"), "export default {};\n");
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = bundledDir;
  clearConfigCache();
  clearPluginManifestRegistryCache();
  clearActiveProviderManifestsCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  resetHarnessSessionKeysForTests();
});

afterEach(() => {
  clearConfigCache();
  clearPluginManifestRegistryCache();
  clearActiveProviderManifestsCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  resetHarnessSessionKeysForTests();
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Claude Code without the Claude sign-in add-on", () => {
  it("starts and reports ready with a switched-on Claude API key and nothing else set", async () => {
    expect(isProviderExtensionInstalled("anthropic", "api_key", { config: CFG })).toBe(true);

    const store = apiKeyStore({ accountPlace: { "anthropic:key": "routable" } });

    const catalogue = harnessCatalogueModels("claude");
    expect(catalogue.length).toBeGreaterThan(0);
    expect(catalogue.every((ref) => ref.startsWith("anthropic/"))).toBe(true);
    expect(readRoutingProfile("claude-code", { cfg: CFG })?.models).toEqual(catalogue);

    let boundMain: string | undefined;
    const routed = await routeHarnessSession({
      cfg: CFG,
      sessionKey: "agent:claude:acp:key-on",
      agent: "claude",
      runtime: RUNTIME,
      starting: true,
      forOperator: true,
      deps: {
        routingAccount: async (params) => harnessPoolRoutingAccount({ ...params, store, familyHarnessesOf: FAMILY }),
        wasRouted: async () => false,
        servedModels: async (params) =>
          await readHarnessEndpointModels({
            ...params,
            store,
            familyHarnessesOf: FAMILY,
            listServed: SERVED_ANTHROPIC,
          }),
        ensureKey: async ({ models }) => {
          boundMain = models?.main;
          return true;
        },
        endKey: async () => {},
      },
    });
    expect(routed).toBe(true);
    expect(boundMain).toBeTruthy();

    const setup = await reportHarnessSetup({
      harness: HARNESSES.claude,
      deps: {
        cli: createHarnessCliInstaller({
          find: () => null,
          npm: async () => ({ code: 0, timedOut: false }),
          prefix: () => path.join(root, "tools"),
          now: () => 0,
        }),
        readiness: {
          config: () => CFG,
          allowed: () => true,
          agentRow: () => ({
            agentId: "claude",
            harness: "claude",
            machine: null,
            reach: "folder",
            readOnly: false,
            model: null,
            models: [],
            effort: null,
            mcpServers: [],
            modelSetBy: null,
            routingProfile: null,
          }),
          agentRows: () => [],
          routingAccount: async (params) => harnessPoolRoutingAccount({ ...params, store, familyHarnessesOf: FAMILY }),
          servedModels: async (params) =>
            await readHarnessEndpointModels({
              ...params,
              store,
              familyHarnessesOf: FAMILY,
              listServed: SERVED_ANTHROPIC,
            }),
          poolView: async () => ({
            list: [
              {
                profileId: "anthropic:key",
                provider: "anthropic",
                phrase: "pay_per_use",
                canBill: true,
                state: "ready",
              },
            ],
            addable: [],
          }),
        },
      },
    });
    expect(setup.ready).toBe(true);
    expect(setup.options.map((o) => o.says).join(" ")).not.toMatch(/sign-in|subscription/i);
  });

  it("refuses to use a Claude API key with Chat switched off and says what to do", async () => {
    const store = apiKeyStore({ accountPlace: { "anthropic:key": "not_routable" } });

    expect(harnessCatalogueModels("claude")).toEqual([]);
    let ensuredKey = false;
    await expect(
      routeHarnessSession({
        cfg: CFG,
        sessionKey: "agent:claude:acp:key-off",
        agent: "claude",
        runtime: RUNTIME,
        starting: true,
        forOperator: true,
        deps: {
          routingAccount: async (params) => harnessPoolRoutingAccount({ ...params, store, familyHarnessesOf: FAMILY }),
          wasRouted: async () => false,
          servedModels: async (params) =>
            await readHarnessEndpointModels({
              ...params,
              store,
              familyHarnessesOf: FAMILY,
              listServed: SERVED_ANTHROPIC,
            }),
          payer: async () => ({ listOf: "claude" }),
          ensureKey: async () => {
            ensuredKey = true;
            return true;
          },
          endKey: async () => {},
        },
      }),
    ).rejects.toThrow(
      /no account in Claude Code's account list can serve its models now.*add one to that list, switch Chat on for one there/i,
    );
    expect(ensuredKey).toBe(false);
  });

  it("refuses to use a Claude API key with Use in Arc switched off and says what to do", async () => {
    const store = apiKeyStore({
      accountPlace: { "anthropic:key": "routable" },
      arcUse: { "anthropic:key": { allowed: false, by: "operator", at: "2026-12-28T00:00:00.000Z" } },
    });

    expect(harnessCatalogueModels("claude")).toEqual([]);
    let ensuredKey = false;
    await expect(
      routeHarnessSession({
        cfg: CFG,
        sessionKey: "agent:claude:acp:key-use-off",
        agent: "claude",
        runtime: RUNTIME,
        starting: true,
        forOperator: true,
        deps: {
          routingAccount: async (params) => harnessPoolRoutingAccount({ ...params, store, familyHarnessesOf: FAMILY }),
          wasRouted: async () => false,
          servedModels: async (params) =>
            await readHarnessEndpointModels({
              ...params,
              store,
              familyHarnessesOf: FAMILY,
              listServed: SERVED_ANTHROPIC,
            }),
          payer: async () => ({ listOf: "claude" }),
          ensureKey: async () => {
            ensuredKey = true;
            return true;
          },
          endKey: async () => {},
        },
      }),
    ).rejects.toThrow(/no account in Claude Code's account list can serve its models now/i);
    expect(ensuredKey).toBe(false);
  });

  it("refuses to use a Claude API key that is turned off (parked) and says what to do", async () => {
    const store = apiKeyStore({
      accountPlace: { "anthropic:key": "routable" },
      operatorDisabled: { "anthropic:key": { setAt: 1 } },
    });

    let ensuredKey = false;
    await expect(
      routeHarnessSession({
        cfg: CFG,
        sessionKey: "agent:claude:acp:key-disabled",
        agent: "claude",
        runtime: RUNTIME,
        starting: true,
        forOperator: true,
        deps: {
          routingAccount: async (params) => harnessPoolRoutingAccount({ ...params, store, familyHarnessesOf: FAMILY }),
          wasRouted: async () => false,
          servedModels: async (params) =>
            await readHarnessEndpointModels({
              ...params,
              store,
              familyHarnessesOf: FAMILY,
              listServed: SERVED_ANTHROPIC,
            }),
          payer: async () => ({ listOf: "claude" }),
          ensureKey: async () => {
            ensuredKey = true;
            return true;
          },
          endKey: async () => {},
        },
      }),
    ).rejects.toThrow(/no account in Claude Code's account list can serve its models now/i);
    expect(ensuredKey).toBe(false);
  });
});
