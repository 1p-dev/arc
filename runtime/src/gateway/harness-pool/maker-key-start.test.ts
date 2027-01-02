/**
 * End-to-end start for Codex with only an OpenAI API key and Kimi Code with only a Moonshot API key:
 * - When the harness's own provider has no usable account and its maker's other provider has a switched-on key, the
 *   harness starts with no model or routing profile chosen, using curated coding models from that other provider.
 * - When the harness's own provider has a usable account, its own provider stays in charge.
 * - When the key is off (Chat off, Use in Arc off, or parked), it is not used and the start refuses saying what to do.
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
import { readRoutingProfile } from "../../agents/routing/profiles.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { captureEnv } from "../../test-utils/env.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";
import { readHarnessEndpointModels } from "./served-models.js";

const CFG: PlayerOneConfig = {};
const FAMILY = (provider: string) => {
  if (provider === "openai-codex" || provider === "openai") {
    return ["codex"];
  }
  if (provider === "kimi" || provider === "moonshot") {
    return ["kimi"];
  }
  return [];
};
const SERVED = (provider: string) => async () =>
  curatedRowsForProvider(provider).map((row) => ({
    model: { provider, id: row.id, api: row.api ?? "openai-completions" },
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
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;

function writeStore(store: AuthProfileStore): AuthProfileStore {
  saveAuthProfileStore(store);
  clearRuntimeAuthProfileStoreSnapshots();
  return store;
}

beforeEach(() => {
  envSnapshot = captureEnv(ENV_KEYS);
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-maker-key-start-"));
  const stateDir = path.join(root, "state");
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const configPath = path.join(stateDir, "1p.json");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(configPath, "{}\n");
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  clearConfigCache();
  clearRuntimeAuthProfileStoreSnapshots();
  resetHarnessSessionKeysForTests();
});

afterEach(() => {
  clearConfigCache();
  clearRuntimeAuthProfileStoreSnapshots();
  resetHarnessSessionKeysForTests();
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each([
  {
    name: "Codex with an OpenAI API key",
    harness: "codex",
    displayName: "Codex",
    profileId: "codex",
    ownProvider: "openai-codex",
    otherProvider: "openai",
    ownAccount: {
      id: "openai-codex:plan",
      cred: {
        type: "oauth" as const,
        provider: "openai-codex",
        access: "tok",
        refresh: "ref",
        expires: Date.now() + 60_000,
      }, // secret-scan-ok
    },
    otherKeyId: "openai:key",
  },
  {
    name: "Kimi Code with a Moonshot API key",
    harness: "kimi",
    displayName: "Kimi Code",
    profileId: "kimi-code",
    ownProvider: "kimi",
    otherProvider: "moonshot",
    ownAccount: {
      id: "kimi:plan",
      cred: { type: "api_key" as const, provider: "kimi", key: "plan-key" }, // secret-scan-ok
    },
    otherKeyId: "moonshot:key",
  },
])("$name", ({ harness, displayName, profileId, ownProvider, otherProvider, ownAccount, otherKeyId }) => {
  function startSession(store: AuthProfileStore, sessionKey: string) {
    let bound: { provider?: string; main?: string } | undefined;
    let ensuredKey = false;
    const run = routeHarnessSession({
      cfg: CFG,
      sessionKey,
      agent: harness,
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
            listServed: SERVED(otherProvider),
          }),
        payer: async () => ({ listOf: harness }),
        ensureKey: async ({ models }) => {
          ensuredKey = true;
          bound = { provider: models?.provider, main: models?.main };
          return true;
        },
        endKey: async () => {},
      },
    });
    return { run, getBound: () => bound, getEnsuredKey: () => ensuredKey };
  }

  it("starts with no model chosen when the maker's other provider key is switched on", async () => {
    const store = writeStore({
      version: 1,
      profiles: {
        [otherKeyId]: { type: "api_key", provider: otherProvider, key: "test-key" }, // secret-scan-ok
      },
      accountPlace: { [otherKeyId]: "routable" },
    });

    const catalogue = harnessCatalogueModels(harness);
    expect(catalogue.length).toBeGreaterThan(0);
    expect(catalogue.every((ref) => ref.startsWith(`${otherProvider}/`))).toBe(true);
    expect(readRoutingProfile(profileId, { cfg: CFG })?.models).toEqual(catalogue);

    const { run, getBound, getEnsuredKey } = startSession(store, `agent:${harness}:acp:maker-key-on`);
    expect(await run).toBe(true);
    expect(getEnsuredKey()).toBe(true);
    expect(getBound()?.provider).toBe(otherProvider);
    expect(getBound()?.main).toBeTruthy();
  });

  it("keeps its own provider's models when its own provider has a usable account", () => {
    writeStore({
      version: 1,
      profiles: {
        [ownAccount.id]: ownAccount.cred,
        [otherKeyId]: { type: "api_key", provider: otherProvider, key: "test-key" }, // secret-scan-ok
      },
      accountPlace: { [ownAccount.id]: "routable", [otherKeyId]: "routable" },
    });

    const catalogue = harnessCatalogueModels(harness);
    expect(catalogue.length).toBeGreaterThan(0);
    expect(catalogue.every((ref) => ref.startsWith(`${ownProvider}/`))).toBe(true);
  });

  it("keeps its own provider in charge when its own account is resting at a limit", () => {
    writeStore({
      version: 1,
      profiles: {
        [ownAccount.id]: ownAccount.cred,
        [otherKeyId]: { type: "api_key", provider: otherProvider, key: "test-key" }, // secret-scan-ok
      },
      accountPlace: { [ownAccount.id]: "routable", [otherKeyId]: "routable" },
      usageStats: {
        [ownAccount.id]: { cooldownUntil: Date.now() + 60_000, usageCooldownReason: "5h-limit" },
      },
    });

    const catalogue = harnessCatalogueModels(harness);
    expect(catalogue.length).toBeGreaterThan(0);
    expect(catalogue.every((ref) => ref.startsWith(`${ownProvider}/`))).toBe(true);
  });

  it.each([
    [
      "turned off",
      {
        operatorDisabled: { [ownAccount.id]: { setAt: 1 } },
      },
    ],
    [
      "signed out",
      {
        usageStats: {
          [ownAccount.id]: {
            cooldownUntil: Date.now() + 60_000,
            oauthRefreshFailure: {
              credentialHash: "hash",
              kind: "terminal" as const,
              attemptCount: 1,
              failedAt: Date.now(),
            },
          },
        },
      },
    ],
  ])("uses the maker's other provider key when its own account is %s", async (label, ownState) => {
    const store = writeStore({
      version: 1,
      profiles: {
        [ownAccount.id]: ownAccount.cred,
        [otherKeyId]: { type: "api_key", provider: otherProvider, key: "test-key" }, // secret-scan-ok
      },
      accountPlace: { [ownAccount.id]: "routable", [otherKeyId]: "routable" },
      ...ownState,
    });

    const catalogue = harnessCatalogueModels(harness);
    expect(catalogue.length).toBeGreaterThan(0);
    expect(catalogue.every((ref) => ref.startsWith(`${otherProvider}/`))).toBe(true);

    const { run, getBound, getEnsuredKey } = startSession(store, `agent:${harness}:acp:own-${label}`);
    expect(await run).toBe(true);
    expect(getEnsuredKey()).toBe(true);
    expect(getBound()?.provider).toBe(otherProvider);
    expect(getBound()?.main).toBeTruthy();
  });

  it.each([
    ["Chat switched off", { accountPlace: { [otherKeyId]: "not_routable" as const } }],
    [
      "Use in Arc switched off",
      {
        accountPlace: { [otherKeyId]: "routable" as const },
        arcUse: { [otherKeyId]: { allowed: false, by: "operator" as const, at: "2026-12-28T00:00:00.000Z" } },
      },
    ],
    [
      "turned off (parked)",
      {
        accountPlace: { [otherKeyId]: "routable" as const },
        operatorDisabled: { [otherKeyId]: { setAt: 1 } },
      },
    ],
  ])("refuses to use the key when %s and says what to do", async (label, extra) => {
    const store = writeStore({
      version: 1,
      profiles: {
        [otherKeyId]: { type: "api_key", provider: otherProvider, key: "test-key" }, // secret-scan-ok
      },
      ...extra,
    });

    const { run, getEnsuredKey } = startSession(store, `agent:${harness}:acp:maker-key-off-${label}`);
    await expect(run).rejects.toThrow(
      new RegExp(
        `no account in ${displayName}'s account list can serve its models now.*add one to that list, switch Chat on for one there`,
        "i",
      ),
    );
    expect(getEnsuredKey()).toBe(false);
  });
});
