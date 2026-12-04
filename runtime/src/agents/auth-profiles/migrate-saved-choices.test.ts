import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../../config/sessions/session-store.js";
import { saveSessionStore } from "../../config/sessions/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { redirectMigratedSessionModelPin } from "../../sessions/migrated-model-pin.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import type { VirtualAccountSnapshot } from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountMigrationMarkerForTests,
  lookupMigratedModelRef,
  readVirtualAccountSavedChoicesMarker,
  writeMigratedModelRefs,
  writeMigratedProfiles,
  writeVirtualAccountMigrationMarker,
} from "../routing/migration-redirects.js";
import { readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../routing/store.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import {
  buildMigratedModelRefPlan,
  rewriteConfigSavedChoices,
  rewriteMigratedModelChain,
  rewriteMigratedModelEntry,
} from "./migrate-saved-choices.js";
import {
  migrateVirtualAccountsIfNeeded,
  resetVirtualAccountMigrationForTests,
  ROUTER_UNPINNED_DEFAULT_OFF_KEY,
} from "./migrate-virtual-accounts.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const NOW = Date.parse("2026-12-04T09:10:00Z");

function virtualCred(params: {
  provider: string;
  prefix: string;
  ref: string;
  servedModels: string[];
  wireModelIds?: Record<string, string>;
}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: params.provider,
    keyRef: { ...KEY_REF },
    accountKind: "subscription",
    servedModels: params.servedModels,
    servedKinds: ["chat", "image-description", "pdf-reading"],
    ...(params.wireModelIds ? { wireModelIds: params.wireModelIds } : {}),
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: params.prefix,
      ref: params.ref,
      label: "CLIProxyAPI",
    },
  };
}

/** A migrated install: `a1` (anthropic) held not_routable, `a8` (antigravity) + `a6` (codex) routable, plus direct anthropic. */
function makeMigratedStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        keyRef: KEY_REF,
        metadata: { [ROUTER_UNPINNED_DEFAULT_OFF_KEY]: "1" },
      },
      "anthropic:direct": {
        type: "oauth",
        provider: "anthropic",
        expires: NOW + 86_400_000,
      },
      "anthropic:via:cliproxy:a1": virtualCred({
        provider: "anthropic",
        prefix: "a1",
        ref: "ref-a1",
        servedModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
      }),
      "openai-codex:via:cliproxy:a6": virtualCred({
        provider: "openai-codex",
        prefix: "a6",
        ref: "ref-a6",
        servedModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-image-2"],
      }),
      "google-antigravity:via:cliproxy:a8": virtualCred({
        provider: "google-antigravity",
        prefix: "a8",
        ref: "ref-a8",
        servedModels: [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gemini-4-carbon",
          "gemini-4-neon-xhigh",
          "gemini-3.1-flash-image",
        ],
        wireModelIds: {
          "claude-opus-5-5": "claude-opus-5-5-high",
          "claude-sonnet-5-5": "claude-sonnet-5-5-high",
          "gemini-4-carbon": "gemini-4-carbon-high",
        },
      }),
    },
    accountPlace: {
      "cliproxy:default": "not_routable",
      "anthropic:direct": "routable",
      "anthropic:via:cliproxy:a1": "not_routable",
      "openai-codex:via:cliproxy:a6": "routable",
      "google-antigravity:via:cliproxy:a8": "routable",
    },
  };
}

describe("migrate-saved-choices: pooled router refs, suffixes, and boot replay", () => {
  let tmpDir: string;
  let agentDir: string;
  let authPath: string;
  let routingDbPath: string;
  let configPath: string;
  let playerOneDbPath: string;
  let prevSingleStore: string | undefined;
  let prevConfigPath: string | undefined;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-choices-mig-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    routingDbPath = path.join(tmpDir, "routing.db");
    configPath = path.join(tmpDir, "1p.json");
    playerOneDbPath = path.join(tmpDir, "1p.db");
    setRoutingDbPathForTests(routingDbPath);
  });

  afterEach(async () => {
    await settleOffPathEntryWrites();
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountMigrationMarkerForTests();
    resetVirtualAccountMigrationForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeStore = (store: AuthProfileStore) => {
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  };

  it("preserves [thinking] and remaps @profile, handles two-upstream expansion in Default Pool order, never adds direct accounts, and leaves unknown/direct refs untouched", () => {
    const bothRoutableStore = makeMigratedStore();
    bothRoutableStore.accountPlace!["anthropic:via:cliproxy:a1"] = "routable";

    const profileMap = new Map<string, string>([
      ["cliproxy:a1", "anthropic:via:cliproxy:a1"],
      ["cliproxy:a6", "openai-codex:via:cliproxy:a6"],
      ["cliproxy:a8", "google-antigravity:via:cliproxy:a8"],
    ]);

    // Default Pool order puts a1 before a8 -> anthropic first, google-antigravity second.
    const planA1First = buildMigratedModelRefPlan({
      store: bothRoutableStore,
      defaultPoolAccountOrder: [
        "anthropic:direct",
        "anthropic:via:cliproxy:a1",
        "google-antigravity:via:cliproxy:a8",
        "openai-codex:via:cliproxy:a6",
      ],
    });
    expect(
      rewriteMigratedModelChain(
        [
          "cliproxy/gemini-4-neon-xhigh[high]",
          "cliproxy/gemini-4-carbon-high[high]",
          "cliproxy/claude-opus-5-5[xhigh]",
          "cliproxy/gemini-4-neon-xhigh@cliproxy:a8[high]",
          "cliproxy/claude-opus-5-5@cliproxy:a1[high]",
          "cliproxy/gemini-4-carbon-high@cliproxy:default[medium]",
          "cliproxy/no-such-model[high]",
          "anthropic/claude-opus-5-5[high]",
        ],
        planA1First,
        profileMap,
      ),
    ).toEqual([
      "google-antigravity/gemini-4-neon-xhigh[high]",
      "google-antigravity/gemini-4-carbon[high]",
      "anthropic/claude-opus-5-5[xhigh]",
      "google-antigravity/claude-opus-5-5[xhigh]",
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
      "cliproxy/no-such-model[high]",
    ]);

    // When a1 is held not_routable and a8 is routable (a migrated install), routable synced via-account comes first.
    const planMigrated = buildMigratedModelRefPlan({
      store: makeMigratedStore(),
      defaultPoolAccountOrder: ["anthropic:direct", "anthropic:via:cliproxy:a1", "google-antigravity:via:cliproxy:a8"],
    });
    expect(planMigrated.chainRefs["cliproxy/claude-opus-5-5"]).toEqual([
      "google-antigravity/claude-opus-5-5",
      "anthropic/claude-opus-5-5",
    ]);
    expect(planMigrated.singleRefs["cliproxy/claude-opus-5-5"]).toBe("google-antigravity/claude-opus-5-5");

    // Same accounts, same payer: when only google-antigravity via-account serves claude-opus-5-5 on the router,
    // a direct anthropic:direct account in auth-profiles.json MUST NEVER be added to the expansion.
    const antigravityOnlyStore = makeMigratedStore();
    delete antigravityOnlyStore.profiles["anthropic:via:cliproxy:a1"];
    const planAgOnly = buildMigratedModelRefPlan({
      store: antigravityOnlyStore,
      defaultPoolAccountOrder: ["anthropic:direct", "google-antigravity:via:cliproxy:a8"],
    });
    expect(planAgOnly.chainRefs["cliproxy/claude-opus-5-5"]).toEqual(["google-antigravity/claude-opus-5-5"]);
    expect(rewriteMigratedModelEntry("anthropic/claude-opus-5-5[high]", planAgOnly, profileMap)).toBeUndefined();
  });

  it("heals an already-migrated install on boot across default, rules, profiles, pools, kinds, 1p.json, agent_harness, and lazy session pins", async () => {
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    setPlayerOneDbPathForTests(playerOneDbPath);
    migratePlayerOneDb(getPlayerOneDb());

    writeStore(makeMigratedStore());

    // Simulate roll 69 already having stamped virtualAccountMigrationV1 + migrated_profiles + unambiguous migrated_model_refs.
    writeMigratedProfiles(
      {
        "cliproxy:a1": "anthropic:via:cliproxy:a1",
        "cliproxy:a6": "openai-codex:via:cliproxy:a6",
        "cliproxy:a8": "google-antigravity:via:cliproxy:a8",
      },
      NOW - 10_000,
    );
    writeMigratedModelRefs(
      {
        "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon-xhigh",
        "cliproxy/gemini-4-carbon-high": "google-antigravity/gemini-4-carbon",
      },
      NOW - 10_000,
    );
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 10_000, migratedCount: 3 });

    // Seed routing.db with broken shapes + extra pool/kind/profile shapes.
    writeRoutingTable({
      default: {
        auto: true,
        models: [
          "cliproxy/gemini-4-neon-xhigh[high]",
          "cliproxy/gemini-4-carbon-high[high]",
          "openai-codex/gpt-6.2-sol[high]",
        ],
      },
      lists: {
        "custom-profile": {
          label: "Custom",
          models: ["cliproxy/gemini-4-neon-xhigh@cliproxy:a8[high]", "cliproxy/claude-opus-5-5[high]"],
        },
      },
      rules: [
        {
          id: "coding-scope",
          enabled: true,
          when: [{ provider: "scope", value: "coding" }],
          use: { models: ["cliproxy/gemini-4-neon-xhigh[high]", "openai-codex/gpt-6.2-astra[high]"] },
        },
        {
          id: "agent-planner",
          enabled: true,
          when: [{ provider: "agent", value: "planner" }],
          use: {
            models: [
              "cliproxy/gemini-4-neon-xhigh[high]",
              "cliproxy/gemini-4-carbon-high[high]",
              "cliproxy/unserved-ghost[high]",
            ],
          },
        },
        {
          id: "harness-claude",
          enabled: true,
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["cliproxy/claude-opus-5-5@cliproxy:a1[high]"] },
        },
      ],
    });

    // Seed Default Pool + custom pool with auto strategy naming cliproxy models.
    writeAccountPool(
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [
          "anthropic:direct",
          "anthropic:via:cliproxy:a1",
          "google-antigravity:via:cliproxy:a8",
          "openai-codex:via:cliproxy:a6",
          "cliproxy:default",
        ],
        strategy: { kind: "auto", models: ["cliproxy/gemini-4-neon-xhigh[high]", "cliproxy/gpt-6.2-sol"] },
      },
      { now: NOW - 10_000 },
    );

    // Seed other-uses kind order, switches (`never` moves, `always` stays untouched for billing safety), and `|`-joined kindSeed.
    const handle = openRoutingStoreHandle()!;
    handle.db
      .prepare(`INSERT INTO routing_kind_order (kind, row_key, position) VALUES (?, ?, ?)`)
      .run("image-generation", "cliproxy/gpt-image-2", 0);
    handle.db
      .prepare(`INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES (?, ?, ?, ?)`)
      .run("chat", "cliproxy/claude-opus-5-5", "never", NOW - 10_000);
    handle.db
      .prepare(`INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES (?, ?, ?, ?)`)
      .run("image-generation", "cliproxy/gpt-image-2", "always", NOW - 10_000);
    handle.db
      .prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?)`)
      .run("kindSeed:image-generation", JSON.stringify("cliproxy/gpt-image-2|xai/grok-imagine-image-2.0"));

    // Seed 1p.json with agents' own model lists, model map, and media model `{ provider, model }`.
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agents: {
            defaults: {
              model: {
                primary: "cliproxy/gemini-4-neon-xhigh[high]",
                fallbacks: ["cliproxy/gemini-4-carbon-high[high]", "openai-codex/gpt-6.2-sol[high]"],
              },
              models: {
                "cliproxy/gemini-4-neon-xhigh": { alias: "neon" },
              },
              imageModel: { primary: "cliproxy/gemini-3.1-flash-image" },
            },
            list: [
              {
                id: "researcher",
                model: {
                  primary: "cliproxy/claude-opus-5-5[high]",
                  fallbacks: ["cliproxy/gpt-6.2-sol"],
                },
              },
            ],
          },
          tools: {
            media: {
              image: {
                models: [{ provider: "cliproxy", model: "gemini-3.1-flash-image" }],
              },
            },
          },
          models: {
            providers: {
              cliproxy: { baseUrl: "http://127.0.0.1:8317/v1", models: [] },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Seed 1p.db agent_harness row naming cliproxy models.
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-agent", "claude"),
      model: "cliproxy/claude-opus-5-5@cliproxy:a1[high]",
      models: ["cliproxy/gemini-4-neon-xhigh[high]", "cliproxy/gpt-6.2-sol"],
    });

    // Run boot-time migration replay (legacyEntries.length === 0, marker already set, savedChoicesMarker unset).
    const first = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(first.status).toBe("already_migrated");
    expect(readVirtualAccountSavedChoicesMarker()).toEqual({
      version: 1,
      completedAt: NOW,
      modelRefCount: Object.keys(first.migratedModelRefs).length,
    });

    // 1. Default chain, rules, and custom routing profile healed with [high] + @profile intact, unserved left untouched.
    const table = readRoutingTable();
    expect(table.default).toEqual({
      auto: true,
      models: [
        "google-antigravity/gemini-4-neon-xhigh[high]",
        "google-antigravity/gemini-4-carbon[high]",
        "openai-codex/gpt-6.2-sol[high]",
      ],
    });
    expect(table.lists?.["custom-profile"]?.models).toEqual([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      "google-antigravity/claude-opus-5-5[high]",
      "anthropic/claude-opus-5-5[high]",
    ]);
    expect(table.rules?.find((r) => r.id === "coding-scope")?.use).toEqual({
      models: ["google-antigravity/gemini-4-neon-xhigh[high]", "openai-codex/gpt-6.2-astra[high]"],
    });
    expect(table.rules?.find((r) => r.id === "agent-planner")?.use).toEqual({
      models: [
        "google-antigravity/gemini-4-neon-xhigh[high]",
        "google-antigravity/gemini-4-carbon[high]",
        "cliproxy/unserved-ghost[high]",
      ],
    });
    expect(table.rules?.find((r) => r.id === "harness-claude")?.use).toEqual({
      models: ["anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]"],
    });

    // 2. account_pools.strategy_json rewritten.
    expect(readAccountPool("default")?.strategy).toEqual({
      kind: "auto",
      models: ["google-antigravity/gemini-4-neon-xhigh[high]", "openai-codex/gpt-6.2-sol"],
    });

    // 3. Other-uses kind order, switches (`never` moved, `always` kept), and `|`-joined kindSeed rewritten.
    const kindOrderRow = openRoutingStoreHandle()!
      .stmt(`SELECT row_key FROM routing_kind_order WHERE kind = 'image-generation'`)
      .get() as { row_key: string };
    expect(kindOrderRow.row_key).toBe("openai-codex/gpt-image-2");

    const chatSwitchRow = openRoutingStoreHandle()!
      .stmt(`SELECT row_key, model_switch FROM routing_model_switches WHERE kind = 'chat'`)
      .get() as { row_key: string; model_switch: string };
    expect(chatSwitchRow).toEqual({ row_key: "google-antigravity/claude-opus-5-5", model_switch: "never" });

    const alwaysSwitchRow = openRoutingStoreHandle()!
      .stmt(`SELECT row_key, model_switch FROM routing_model_switches WHERE kind = 'image-generation'`)
      .get() as { row_key: string; model_switch: string };
    expect(alwaysSwitchRow).toEqual({ row_key: "cliproxy/gpt-image-2", model_switch: "always" });

    const seedRow = openRoutingStoreHandle()!
      .stmt(`SELECT value_json FROM routing_settings WHERE key = 'kindSeed:image-generation'`)
      .get() as { value_json: string };
    expect(JSON.parse(seedRow.value_json)).toBe("openai-codex/gpt-image-2|xai/grok-imagine-image-2.0");

    // 4. 1p.json atomically updated via mutateConfigFile; models.providers.cliproxy untouched.
    const nextConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      agents: {
        defaults: {
          model: { primary: string; fallbacks: string[] };
          models: Record<string, { alias: string }>;
          imageModel: { primary: string };
        };
        list: Array<{ id: string; model: { primary: string; fallbacks: string[] } }>;
      };
      tools: { media: { image: { models: Array<{ provider: string; model: string }> } } };
      models: { providers: { cliproxy: { baseUrl: string; models: unknown[] } } };
    };
    expect(nextConfig.agents.defaults.model).toEqual({
      primary: "google-antigravity/gemini-4-neon-xhigh[high]",
      fallbacks: ["google-antigravity/gemini-4-carbon[high]", "openai-codex/gpt-6.2-sol[high]"],
    });
    expect(nextConfig.agents.defaults.models).toEqual({
      "google-antigravity/gemini-4-neon-xhigh": { alias: "neon" },
    });
    expect(nextConfig.agents.defaults.imageModel).toEqual({ primary: "google-antigravity/gemini-3.1-flash-image" });
    expect(nextConfig.agents.list[0].model).toEqual({
      primary: "google-antigravity/claude-opus-5-5[high]",
      fallbacks: ["anthropic/claude-opus-5-5[high]", "openai-codex/gpt-6.2-sol"],
    });
    expect(nextConfig.tools.media.image.models).toEqual([
      { provider: "google-antigravity", model: "gemini-3.1-flash-image" },
    ]);
    expect(nextConfig.models.providers.cliproxy).toEqual({ baseUrl: "http://127.0.0.1:8317/v1", models: [] });

    // 5. 1p.db agent_harness rewritten.
    const harness = getAgentHarness("coder-agent");
    expect(harness?.model).toBe("anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]");
    expect(harness?.models).toEqual(["google-antigravity/gemini-4-neon-xhigh[high]", "openai-codex/gpt-6.2-sol"]);

    // 6. Lazy single-session pin redirect (zero full scans) works for both unambiguous and multi-upstream pooled refs.
    expect(lookupMigratedModelRef("cliproxy/claude-opus-5-5")).toBe("google-antigravity/claude-opus-5-5");
    const sessionsPath = path.join(tmpDir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-pooled";
    const entry = {
      sessionId: "sess-pooled",
      updatedAt: NOW,
      providerOverride: "cliproxy",
      modelOverride: "claude-opus-5-5",
    };
    await saveSessionStore(sessionsPath, { [sessionKey]: entry });
    expect(redirectMigratedSessionModelPin({ entry, storePath: sessionsPath, sessionKey })).toBe(true);
    expect(entry.providerOverride).toBe("google-antigravity");
    expect(entry.modelOverride).toBe("claude-opus-5-5");
    await settleOffPathEntryWrites();
    expect(SessionStore.get(sessionsPath, sessionKey)).toMatchObject({
      providerOverride: "google-antigravity",
      modelOverride: "claude-opus-5-5",
    });

    // 7. Durable idempotency: second boot call is a strict no-op.
    const second = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW + 1000 });
    expect(second.status).toBe("already_migrated");
    expect(second.migratedModelRefs).toEqual({});
  });

  it("heals identically when cliproxy:default is switched back on (routable) without changing any account switches", async () => {
    const storeWithDefaultOn = makeMigratedStore();
    storeWithDefaultOn.accountPlace!["cliproxy:default"] = "routable";
    storeWithDefaultOn.accountPlace!["openai-codex:via:cliproxy:a6"] = "not_routable";
    delete storeWithDefaultOn.profiles["cliproxy:default"].metadata;
    writeStore(storeWithDefaultOn);

    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 10_000, migratedCount: 3 });
    writeRoutingTable({
      default: {
        auto: true,
        models: [
          "cliproxy/gemini-4-neon-xhigh[high]",
          "cliproxy/gemini-4-carbon-high[high]",
          "openai-codex/gpt-6.2-sol[high]",
        ],
      },
    });

    const planWithDefaultOn = buildMigratedModelRefPlan({ store: storeWithDefaultOn });
    const planWithDefaultOff = buildMigratedModelRefPlan({ store: makeMigratedStore() });
    expect(planWithDefaultOn.singleRefs).toEqual(planWithDefaultOff.singleRefs);
    expect(planWithDefaultOn.chainRefs).toEqual(planWithDefaultOff.chainRefs);

    const res = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(res.status).toBe("already_migrated");
    expect(readRoutingTable().default).toEqual({
      auto: true,
      models: [
        "google-antigravity/gemini-4-neon-xhigh[high]",
        "google-antigravity/gemini-4-carbon[high]",
        "openai-codex/gpt-6.2-sol[high]",
      ],
    });
    // Account switches (`cliproxy:default` routable, `a6` not_routable) are untouched by the heal.
    const afterStore = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(afterStore.accountPlace?.["cliproxy:default"]).toBe("routable");
    expect(afterStore.accountPlace?.["openai-codex:via:cliproxy:a6"]).toBe("not_routable");
  });

  it("leaves savedChoicesMarker unset on transient failure during replay and succeeds on retry", async () => {
    writeStore(makeMigratedStore());
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 10_000, migratedCount: 3 });
    writeRoutingTable({
      default: { models: ["cliproxy/gemini-4-neon-xhigh[high]"] },
    });

    const failed = await migrateVirtualAccountsIfNeeded({
      agentDir,
      skipLiveRead: true,
      routingDeps: { rewriteConfig: async () => false },
      now: () => NOW,
    });
    expect(failed.status).toBe("store_unavailable");
    expect(readVirtualAccountSavedChoicesMarker()).toBeUndefined();

    const recovered = await migrateVirtualAccountsIfNeeded({
      agentDir,
      skipLiveRead: true,
      routingDeps: { rewriteConfig: async () => true },
      now: () => NOW + 500,
    });
    expect(recovered.status).toBe("already_migrated");
    expect(readVirtualAccountSavedChoicesMarker()?.version).toBe(1);
    expect(readRoutingTable().default).toEqual({ models: ["google-antigravity/gemini-4-neon-xhigh[high]"] });
  });

  it("heals saved choices when adapter-sync switches unpinned cliproxy:default off for the first time", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
      accountPlace: { "cliproxy:default": "routable" },
    });
    writeRoutingTable({
      default: { models: ["cliproxy/gemini-4-neon-xhigh[high]"] },
    });

    const snapshots: VirtualAccountSnapshot[] = [
      {
        provider: "google-antigravity",
        accountKind: "subscription",
        ref: "ref-a8",
        prefix: "a8",
        servedModels: ["gemini-4-neon-xhigh"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
    ];

    const synced = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots,
      now: () => NOW,
    });
    expect(synced?.unpinnedDefaultOff).toBe(true);
    expect(readRoutingTable().default).toEqual({ models: ["google-antigravity/gemini-4-neon-xhigh[high]"] });
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe("google-antigravity/gemini-4-neon-xhigh");
  });

  it("pure rewriteConfigSavedChoices leaves unrelated config and direct models untouched", () => {
    const plan = buildMigratedModelRefPlan({ store: makeMigratedStore() });
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5-5[high]", fallbacks: ["openai-codex/gpt-6.2-sol"] },
        },
      },
    };
    const res = rewriteConfigSavedChoices(cfg, plan, new Map());
    expect(res.changed).toBe(false);
    expect(res.next).toBe(cfg);
  });
});
