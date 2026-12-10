import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { saveSessionStore } from "../../config/sessions/store.js";
import { resolveCronModelSelection } from "../../cron/isolated-agent/model-selection.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { redirectMigratedSessionModelPin } from "../../sessions/migrated-model-pin.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import { runWithModelFallback } from "../model-fallback.js";
import { pickChainEntries, pickFor } from "../model-picks.js";
import { resolveModelForJob } from "../model-selection.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountMigrationMarkerForTests,
  lookupMigratedModelRef,
  readVirtualAccountSavedChoicesMarker,
  writeMigratedModelRefs,
  writeMigratedProfiles,
  writeVirtualAccountMigrationMarker,
  writeVirtualAccountSavedChoicesMarker,
} from "../routing/migration-redirects.js";
import { readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches, resolveRoute } from "../routing/router.js";
import {
  closeRoutingStore,
  flagModelUnavailable,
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
  ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY,
  ROUTER_UNPINNED_DEFAULT_OFF_KEY,
} from "./migrate-virtual-accounts.js";
import { resolveStoredSessionPinProfileId } from "./payer-affinity.js";
import { selectAuthProfile } from "./select.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// Stand in bundled catalog-hook plugins through Vitest rather than letting
// `resolveCronModelSelection -> loadModelCatalog` jiti-transpile their source
// graphs synchronously on one core (~85 s cold on a runner).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin, playerOneModelsPlugin]);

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

  function makeStubAdapter(id: string): VirtualAccountAdapter {
    return {
      id,
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: id, displayName: id, windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: `${id}:default`, status: 500 },
      }),
      connectionHealth: () => ({ healthy: true }),
    };
  }

  beforeEach(() => {
    registerVirtualAccountAdapter(makeStubAdapter("cliproxy"));
    registerVirtualAccountAdapter(makeStubAdapter("other-router"));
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
    clearVirtualAccountAdaptersForTests();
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
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[xhigh]",
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8[xhigh]",
      "cliproxy/no-such-model[high]",
      "anthropic/claude-opus-5-5[high]",
    ]);

    // When a1 is held not_routable and a8 is routable (a migrated install), routable synced via-account comes first.
    const planMigrated = buildMigratedModelRefPlan({
      store: makeMigratedStore(),
      defaultPoolAccountOrder: ["anthropic:direct", "anthropic:via:cliproxy:a1", "google-antigravity:via:cliproxy:a8"],
    });
    expect(planMigrated.chainRefs["cliproxy/claude-opus-5-5"]).toEqual([
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8",
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1",
    ]);
    expect(planMigrated.singleRefs["cliproxy/claude-opus-5-5"]).toBe(
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8",
    );

    // Same accounts, same payer: when only google-antigravity via-account serves claude-opus-5-5 on the router,
    // a direct anthropic:direct account in auth-profiles.json MUST NEVER be added to the expansion.
    const antigravityOnlyStore = makeMigratedStore();
    delete antigravityOnlyStore.profiles["anthropic:via:cliproxy:a1"];
    const planAgOnly = buildMigratedModelRefPlan({
      store: antigravityOnlyStore,
      defaultPoolAccountOrder: ["anthropic:direct", "google-antigravity:via:cliproxy:a8"],
    });
    expect(planAgOnly.chainRefs["cliproxy/claude-opus-5-5"]).toEqual([
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8",
    ]);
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
      version: 2,
      completedAt: NOW,
      modelRefCount: Object.keys(first.migratedModelRefs).length,
    });

    // 1. Default chain, rules, and custom routing profile healed with [high] + payer-pinned `@<viaProfileId>` intact.
    const table = readRoutingTable();
    expect(table.default).toEqual({
      auto: true,
      models: [
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
        "openai-codex/gpt-6.2-sol[high]",
      ],
    });
    expect(table.lists?.["custom-profile"]?.models).toEqual([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8[high]",
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
    ]);
    expect(table.rules?.find((r) => r.id === "coding-scope")?.use).toEqual({
      models: [
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "openai-codex/gpt-6.2-astra[high]",
      ],
    });
    expect(table.rules?.find((r) => r.id === "agent-planner")?.use).toEqual({
      models: [
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
        "cliproxy/unserved-ghost[high]",
      ],
    });
    expect(table.rules?.find((r) => r.id === "harness-claude")?.use).toEqual({
      models: ["anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]"],
    });

    // 2. account_pools.strategy_json rewritten with payer-pinned `@<viaProfileId>` entries.
    expect(readAccountPool("default")?.strategy).toEqual({
      kind: "auto",
      models: [
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6",
      ],
    });

    // 3. Other-uses kind order, switches (`never` moved, `always` kept), and `|`-joined kindSeed rewritten
    //    (safe here because google-antigravity and openai-codex have zero direct/other-router accounts).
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
      primary: "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      fallbacks: [
        "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
        "openai-codex/gpt-6.2-sol[high]",
      ],
    });
    expect(nextConfig.agents.defaults.models).toEqual({
      "google-antigravity/gemini-4-neon-xhigh": { alias: "neon" },
    });
    expect(nextConfig.agents.defaults.imageModel).toEqual({
      primary: "google-antigravity/gemini-3.1-flash-image@google-antigravity:via:cliproxy:a8",
    });
    expect(nextConfig.agents.list[0].model).toEqual({
      primary: "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8[high]",
      fallbacks: [
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
        "openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6",
      ],
    });
    expect(nextConfig.tools.media.image.models).toEqual([
      { provider: "google-antigravity", model: "gemini-3.1-flash-image" },
    ]);
    expect(nextConfig.models.providers.cliproxy).toEqual({ baseUrl: "http://127.0.0.1:8317/v1", models: [] });

    // 5. 1p.db agent_harness rewritten.
    const harness = getAgentHarness("coder-agent");
    expect(harness?.model).toBe("anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]");
    expect(harness?.models).toEqual([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
      "openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6",
    ]);

    // 6. Lazy single-session pin redirect (zero full scans) carries `@<viaProfileId>` for payer affinity.
    expect(lookupMigratedModelRef("cliproxy/claude-opus-5-5")).toBe(
      "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8",
    );
    const sessionsPath = path.join(tmpDir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-pooled";
    const entry = {
      sessionId: "sess-pooled",
      updatedAt: NOW,
      providerOverride: "cliproxy",
      modelOverride: "claude-opus-5-5",
    };
    await saveSessionStore(sessionsPath, { [sessionKey]: entry });
    expect(redirectMigratedSessionModelPin({ entry, storePath: sessionsPath, sessionKey, agentDir })).toBe(true);
    expect(entry.providerOverride).toBe("google-antigravity");
    expect(entry.modelOverride).toBe("claude-opus-5-5@google-antigravity:via:cliproxy:a8");
    await settleOffPathEntryWrites();
    expect(SessionStore.get(sessionsPath, sessionKey)).toMatchObject({
      providerOverride: "google-antigravity",
      modelOverride: "claude-opus-5-5@google-antigravity:via:cliproxy:a8",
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
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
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
    expect(readVirtualAccountSavedChoicesMarker()?.version).toBe(2);
    expect(readRoutingTable().default).toEqual({
      models: ["google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]"],
    });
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
    expect(readRoutingTable().default).toEqual({
      models: ["google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]"],
    });
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe(
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8",
    );
    const afterStore = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(
      afterStore.profiles["cliproxy:default"]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY],
    ).toBeUndefined();
  });

  it("P1: isolates migrated router choices from a same-upstream direct pay-per-use API key and another router across resolution, fallback, and sibling rotation with zero false fallback notices", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: KEY_REF,
          metadata: { [ROUTER_UNPINNED_DEFAULT_OFF_KEY]: "1" },
        },
        // Same-upstream direct pay-per-use API key, already approved/routable and ranked FIRST in Default Pool!
        "anthropic:api": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-ant-direct-pay-per-use", // secret-scan-ok
          accountKind: "api",
        },
        // Another router connection serving the same upstream model
        "anthropic:via:other-router:r1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...KEY_REF },
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "other-router",
            connectionProfileId: "other-router:default",
            prefix: "r1",
            ref: "ref-r1",
            label: "OtherRouter",
          },
        },
        // Source router connection (`cliproxy:default`) has two `:via:` subscription accounts for anthropic
        "anthropic:via:cliproxy:a1": virtualCred({
          provider: "anthropic",
          prefix: "a1",
          ref: "ref-a1",
          servedModels: ["claude-opus-5-5"],
        }),
        "anthropic:via:cliproxy:a2": virtualCred({
          provider: "anthropic",
          prefix: "a2",
          ref: "ref-a2",
          servedModels: ["claude-opus-5-5"],
        }),
      },
      accountPlace: {
        "cliproxy:default": "not_routable",
        "anthropic:api": "routable",
        "anthropic:via:other-router:r1": "routable",
        "anthropic:via:cliproxy:a1": "routable",
        "anthropic:via:cliproxy:a2": "routable",
      },
    };
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    writeStore(store);
    saveAuthProfileStore(store);
    flushRouterCaches();

    writeAccountPool(
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [
          "anthropic:api",
          "anthropic:via:other-router:r1",
          "anthropic:via:cliproxy:a1",
          "anthropic:via:cliproxy:a2",
        ],
        strategy: { kind: "inherit" },
      },
      { now: NOW - 1000 },
    );
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 10_000, migratedCount: 2 });
    writeRoutingTable({
      default: { models: ["cliproxy/claude-opus-5-5[high]"] },
      rules: [
        {
          id: "parent-pinned-rule",
          enabled: true,
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["cliproxy/claude-opus-5-5@cliproxy:default[high]"] },
        },
      ],
    });

    await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });

    const table = readRoutingTable();
    expect(table.default).toEqual({
      models: [
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2[high]",
      ],
    });
    expect(table.rules?.[0]?.use).toEqual({
      models: [
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2[high]",
      ],
    });

    // Real resolution via `resolveRoute` preserves primaryProfileId + sibling `@profileId` fallback.
    flushRouterCaches();
    const route = resolveRoute({
      cfg: { auth: { profiles: { "anthropic:api": { provider: "anthropic", mode: "api_key" } } } },
      context: {},
    });
    expect(route.source).toBe("default");
    if (route.source !== "none") {
      expect(route.primary).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
      expect(route.primaryProfileId).toBe("anthropic:via:cliproxy:a1");
      expect(route.fallbacks).toEqual(["anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2"]);

      // Even when BOTH cliproxy accounts are marked not_routable while `anthropic:api` and `other-router:r1`
      // stay routable, `resolveRoute` must refuse to fall back onto the direct API key or the other router.
      const heldStore: AuthProfileStore = {
        ...store,
        accountPlace: {
          ...store.accountPlace,
          "anthropic:via:cliproxy:a1": "not_routable",
          "anthropic:via:cliproxy:a2": "not_routable",
        },
      };
      saveAuthProfileStore(heldStore);
      flushRouterCaches();
      const heldRoute = resolveRoute({
        cfg: { auth: { profiles: { "anthropic:api": { provider: "anthropic", mode: "api_key" } } } },
        context: {},
      });
      expect(heldRoute.source).toBe("none");
      // Restore routable cliproxy accounts for the fallback + sibling-rotation assertions below.
      saveAuthProfileStore(store);
      flushRouterCaches();

      // Real fallback + account selection dispatch: merges same-model `@a1` + `@a2` into ONE candidate
      // with ZERO false `fallbackTransition` notices, and strictly excludes `anthropic:api` and `other-router:r1`.
      const observedRuns: Array<{
        provider: string;
        model: string;
        allowedProfileIds?: readonly string[];
        selectedProfileId?: string;
        hasFallbackTransition: boolean;
      }> = [];
      await runWithModelFallback({
        cfg: {},
        provider: route.primary.provider,
        model: route.primary.model,
        primaryAllowedProfileIds: route.primaryProfileId ? [route.primaryProfileId] : undefined,
        fallbacksOverride: route.fallbacks,
        agentDir,
        includeFallbackTransition: true,
        run: async (p, m, opts) => {
          const picked = selectAuthProfile({
            store,
            provider: p,
            modelId: m,
            allowedProfiles: opts?.allowedProfileIds,
            routableFor: "chat",
            now: NOW,
          });
          observedRuns.push({
            provider: p,
            model: m,
            allowedProfileIds: opts?.allowedProfileIds,
            selectedProfileId: picked.profileId,
            hasFallbackTransition: opts?.fallbackTransition !== undefined,
          });
          return "ok";
        },
      });
      expect(observedRuns).toEqual([
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          allowedProfileIds: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
          selectedProfileId: "anthropic:via:cliproxy:a1",
          hasFallbackTransition: false,
        },
      ]);

      // When a1 cools down, in-run selection rotates to same-router sibling `a2` — NEVER `anthropic:api` or `other-router:r1`,
      // and STILL produces ZERO model fallback transition!
      store.usageStats = { "anthropic:via:cliproxy:a1": { cooldownUntil: NOW + 60_000 } };
      writeStore(store);
      const afterA1Cooled = selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        allowedProfiles: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
        routableFor: "chat",
        now: NOW,
      });
      expect(afterA1Cooled.profileId).toBe("anthropic:via:cliproxy:a2");
      expect(afterA1Cooled.order).toEqual(["anthropic:via:cliproxy:a2", "anthropic:via:cliproxy:a1"]);

      // When BOTH a1 and a2 are cooled, `anthropic:api` (direct pay-per-use, healthy & #1 in pool) is NEVER selected!
      store.usageStats = {
        "anthropic:via:cliproxy:a1": { cooldownUntil: NOW + 60_000 },
        "anthropic:via:cliproxy:a2": { cooldownUntil: NOW + 60_000 },
      };
      writeStore(store);
      const afterBothCooled = selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        allowedProfiles: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
        routableFor: "chat",
        now: NOW,
      });
      expect(afterBothCooled.allInCooldown).toBe(true);
      expect(afterBothCooled.order).not.toContain("anthropic:api");
      expect(afterBothCooled.order).not.toContain("anthropic:via:other-router:r1");
    }

    // Session pin lazy redirect + same-connection sibling failover: when a1 cools, the redirected session pin
    // stays eligible via sibling `a2` (same router connection) and NEVER selects `anthropic:api` or `other-router:r1`.
    store.usageStats = { "anthropic:via:cliproxy:a1": { cooldownUntil: NOW + 60_000 } };
    writeStore(store);
    const sessionEntry = {
      sessionId: "sess-payer",
      updatedAt: NOW,
      providerOverride: "cliproxy",
      modelOverride: "claude-opus-5-5",
    };
    const reconciled = reconcileSessionModelPinDetailed({
      entry: sessionEntry,
      cfg: {},
      deps: {
        evaluateDeps: { store, providers: [{ id: "anthropic", enabled: true }], now: () => NOW },
        now: () => NOW,
      },
    });
    expect(reconciled.migrated).toBe(true);
    expect(reconciled.repinned).toBe(false);
    expect(sessionEntry.providerOverride).toBe("anthropic");
    expect(sessionEntry.modelOverride).toBe("claude-opus-5-5@anthropic:via:cliproxy:a1");

    // Verify `runWithModelFallback` with `pickedModel: true` expands same-connection sibling `a2` while excluding `anthropic:api`.
    let sessionDispatchedAllowed: readonly string[] | undefined;
    await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-opus-5-5@anthropic:via:cliproxy:a1",
      pickedModel: true,
      fallbacksOverride: [],
      agentDir,
      run: async (_p, _m, opts) => {
        sessionDispatchedAllowed = opts?.allowedProfileIds;
        return "ok";
      },
    });
    expect(sessionDispatchedAllowed).toEqual(["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"]);
  });

  it("P1: v1->v2 upgrade tightens router-exclusive bare refs and upgrades migrated_model_refs while NEVER touching pre-existing direct routes (smart-fold)", async () => {
    const store = makeMigratedStore();
    // Direct openai-codex subscription alongside cliproxy:a6
    store.profiles["openai-codex:direct"] = {
      type: "oauth",
      provider: "openai-codex",
      expires: NOW + 86_400_000,
    };
    store.accountPlace!["openai-codex:direct"] = "routable";
    writeStore(store);

    // Simulate an already-migrated v1 install: version 1 marker + bare migrated_model_refs + bare saved choices.
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 20_000, migratedCount: 3 });
    writeVirtualAccountSavedChoicesMarker({ version: 1, completedAt: NOW - 10_000, modelRefCount: 4 });
    writeMigratedModelRefs(
      {
        "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon-xhigh",
        "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5",
        "cliproxy/gpt-6.2-sol": "openai-codex/gpt-6.2-sol",
      },
      NOW - 10_000,
    );
    writeRoutingTable({
      default: {
        models: ["google-antigravity/gemini-4-neon-xhigh[high]", "openai-codex/gpt-6.2-sol[high]"],
      },
      rules: [
        {
          id: "smart-fold",
          enabled: true,
          when: [{ provider: "scope", value: "fold" }],
          use: { models: ["anthropic/claude-haiku-5-5"] },
        },
      ],
    });

    const res = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(res.status).toBe("already_migrated");
    expect(readVirtualAccountSavedChoicesMarker()?.version).toBe(2);

    const table = readRoutingTable();
    // google-antigravity is 100% router-exclusive -> tightened to `@google-antigravity:via:cliproxy:a8`.
    // openai-codex has a direct account -> left untouched.
    expect(table.default).toEqual({
      models: [
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
        "openai-codex/gpt-6.2-sol[high]",
      ],
    });
    // Pre-existing direct `smart-fold` rule MUST NEVER be touched!
    expect(table.rules?.find((r) => r.id === "smart-fold")?.use).toEqual({
      models: ["anthropic/claude-haiku-5-5"],
    });
    // `migrated_model_refs` is upgraded to payer-pinned `@<viaProfileId>` for future lazy session redirects!
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe(
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8",
    );
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    );
    expect(lookupMigratedModelRef("cliproxy/gpt-6.2-sol")).toBe(
      "openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6",
    );
  });

  it("P2: keeps first-sync repair durably pending across partial failures and replays on next sync AND on boot even when v2 markers exist", async () => {
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;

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

    // Part A: Partial failure on first sync (1p.json rewrite fails) -> pending flag persists -> next sync replays & clears it.
    writeStore({
      version: 1,
      profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
      accountPlace: { "cliproxy:default": "routable" },
    });
    writeRoutingTable({ default: { models: ["cliproxy/gemini-4-neon-xhigh[high]"] } });
    fs.writeFileSync(
      configPath,
      JSON.stringify({ agents: { defaults: { model: { primary: "cliproxy/gemini-4-neon-xhigh[high]" } } } }),
      "utf8",
    );

    const firstSync = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots,
      repairDeps: { rewriteConfig: async () => false },
      now: () => NOW,
    });
    expect(firstSync?.unpinnedDefaultOff).toBe(true);
    const afterPartialFail = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(afterPartialFail.profiles["cliproxy:default"]?.metadata?.[ROUTER_UNPINNED_DEFAULT_OFF_KEY]).toBe("1");
    expect(afterPartialFail.profiles["cliproxy:default"]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY]).toBe(
      "1",
    );

    // Second sync sees `unpinnedDefaultOff === false`, yet STILL replays saved-choice repair because pending flag is set!
    const retrySync = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots,
      now: () => NOW + 1000,
    });
    expect(retrySync?.unpinnedDefaultOff).toBe(false);
    const repairedConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      agents: { defaults: { model: { primary: string } } };
    };
    expect(repairedConfig.agents.defaults.model.primary).toBe(
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
    );
    const afterRetrySync = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(
      afterRetrySync.profiles["cliproxy:default"]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY],
    ).toBeUndefined();

    // Part B: Partial failure during first sync (retargetRoutingReferences returns null) on an install that ALREADY has
    // BOTH boot markers (`virtualAccountMigrationV1` + `virtualAccountSavedChoicesV1` v2) -> boot MUST replay and clear pending!
    writeStore({
      version: 1,
      profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
      accountPlace: { "cliproxy:default": "routable" },
    });
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW - 5000, migratedCount: 0 });
    writeVirtualAccountSavedChoicesMarker({ version: 2, completedAt: NOW - 5000, modelRefCount: 0 });
    writeRoutingTable({ default: { models: ["cliproxy/gemini-4-neon-xhigh[high]"] } });

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots,
      repairDeps: { retargetRoutingReferences: async () => null },
      now: () => NOW + 2000,
    });
    // Routing table was NOT rewritten yet, and pending flag remains set.
    expect(readRoutingTable().default).toEqual({ models: ["cliproxy/gemini-4-neon-xhigh[high]"] });
    const pendingBeforeBoot = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(pendingBeforeBoot.profiles["cliproxy:default"]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY]).toBe(
      "1",
    );

    // Gateway boot runs `migrateVirtualAccountsIfNeeded` despite both markers already existing -> replays & clears pending!
    const bootReplay = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW + 3000 });
    expect(bootReplay.status).toBe("already_migrated");
    expect(readRoutingTable().default).toEqual({
      models: ["google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]"],
    });
    const clearedAfterBoot = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(
      clearedAfterBoot.profiles["cliproxy:default"]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY],
    ).toBeUndefined();
  });

  it("P1: isolates two router connections on explicit parent pins and leaves bare-only slots untouched when a same-upstream direct account exists", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:work": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "anthropic:api": { type: "api_key", provider: "anthropic", key: "sk-ant-direct", accountKind: "api" }, // secret-scan-ok
        "anthropic:via:cliproxy:a1": {
          ...virtualCred({ provider: "anthropic", prefix: "a1", ref: "ref-a1", servedModels: ["claude-opus-5-5"] }),
        },
        "anthropic:via:cliproxy:w1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...KEY_REF },
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:work",
            prefix: "w1",
            ref: "ref-w1",
            label: "CLIProxyWork",
          },
        },
      },
      accountPlace: {
        "anthropic:api": "routable",
        "anthropic:via:cliproxy:a1": "routable",
        "anthropic:via:cliproxy:w1": "routable",
      },
    };
    const plan = buildMigratedModelRefPlan({ store });

    // Explicit parent pin `@cliproxy:default` ONLY targets `a1` (never `cliproxy:work`'s `w1`).
    expect(
      rewriteMigratedModelEntry("cliproxy/claude-opus-5-5@cliproxy:default[high]", plan, new Map(), {
        expandChain: true,
      }),
    ).toEqual(["anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]"]);
    // Explicit parent pin `@cliproxy:default` for a model only served by `cliproxy:work` stays untouched (never crosses routers).
    expect(
      rewriteMigratedModelEntry("cliproxy/claude-sonnet-5-5@cliproxy:default[high]", plan, new Map(), {
        expandChain: true,
      }),
    ).toBeUndefined();
    // Bare-only slots (e.g. `tools.media`, `agents.defaults.models`) stay untouched when direct `anthropic:api` exists!
    const cfg = {
      agents: { defaults: { models: { "cliproxy/claude-opus-5-5": { alias: "opus" } } } },
      tools: { media: { image: { models: [{ provider: "cliproxy", model: "claude-opus-5-5" }] } } },
    };
    const rewritten = rewriteConfigSavedChoices(cfg, plan, new Map());
    expect(rewritten.changed).toBe(false);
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

  it("P1 #1+#2: preserves @<viaProfileId> across cron selection, sessions.patch subagent/UI pins, and resolveStoredSessionPinProfileId", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:api": { type: "api_key", provider: "anthropic", key: "sk-ant-direct", accountKind: "api" }, // secret-scan-ok
        "anthropic:via:cliproxy:a1": virtualCred({
          provider: "anthropic",
          prefix: "a1",
          ref: "ref-a1",
          servedModels: ["claude-opus-5-5"],
        }),
        "anthropic:via:cliproxy:a2": virtualCred({
          provider: "anthropic",
          prefix: "a2",
          ref: "ref-a2",
          servedModels: ["claude-opus-5-5"],
        }),
      },
      accountPlace: {
        "anthropic:api": "routable",
        "anthropic:via:cliproxy:a1": "routable",
        "anthropic:via:cliproxy:a2": "routable",
      },
    };
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    writeStore(store);
    saveAuthProfileStore(store);
    writeRoutingTable({
      default: {
        models: [
          "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1",
          "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2",
        ],
      },
    });
    flushRouterCaches();

    // P1 #1: routed cron run carries `route.primaryProfileId`.
    const routedCron = await resolveCronModelSelection({
      cfg: {},
      cfgWithAgentDefaults: {},
      sessionEntry: {},
      routingContext: { agentId: "main", scope: "cron" },
      payload: { kind: "agentTurn", message: "ping" },
      isGmailHook: false,
    });
    expect(routedCron.ok).toBe(true);
    if (routedCron.ok) {
      expect(routedCron.decidedBy).toBe("route");
      expect(routedCron.profileId).toBe("anthropic:via:cliproxy:a1");
    }

    // P1 #1: cron session pin with `:via:` in `authProfileOverride` (as written by `sessions.patch`) carries `profileId`.
    const pinnedCron = await resolveCronModelSelection({
      cfg: {},
      cfgWithAgentDefaults: {},
      sessionEntry: {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:via:cliproxy:a1",
        authProfileOverrideSource: "user",
      },
      routingContext: { agentId: "main", scope: "cron" },
      payload: { kind: "agentTurn", message: "ping" },
      isGmailHook: false,
    });
    expect(pinnedCron.ok).toBe(true);
    if (pinnedCron.ok) {
      expect(pinnedCron.profileId).toBe("anthropic:via:cliproxy:a1");
    }

    // P1 #2: `sessions.patch` writes `:via:` profile into `authProfileOverride` (`user`) and rejects non-serving model.
    const patchedStore: Record<string, { sessionId: string; updatedAt: number }> = {
      "agent:main:sub": { sessionId: "sub-1", updatedAt: NOW },
    };
    const okPatch = await applySessionsPatchToStore({
      cfg: {},
      store: patchedStore,
      storeKey: "agent:main:sub",
      patch: { key: "agent:main:sub", model: "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1" },
      loadGatewayModelCatalog: async () => [
        { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      ],
    });
    expect(okPatch.ok).toBe(true);
    if (okPatch.ok) {
      expect(
        resolveStoredSessionPinProfileId({
          modelOverride: okPatch.entry.modelOverride,
          authProfileOverride: okPatch.entry.authProfileOverride,
          authProfileOverrideSource: okPatch.entry.authProfileOverrideSource,
          store,
        }),
      ).toBe("anthropic:via:cliproxy:a1");
    }
    // Auto-placed `authProfileOverrideSource: "auto"` must NOT be treated as a hard pin.
    expect(
      resolveStoredSessionPinProfileId({
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:via:cliproxy:a1",
        authProfileOverrideSource: "auto",
        store,
      }),
    ).toBeUndefined();
    const badModelPatch = await applySessionsPatchToStore({
      cfg: {},
      store: patchedStore,
      storeKey: "agent:main:sub",
      patch: { key: "agent:main:sub", model: "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1" },
      loadGatewayModelCatalog: async () => [
        { provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      ],
    });
    expect(badModelPatch.ok).toBe(false);
  });

  it("P1 #4 + P2 #5: preserves @<viaProfileId> through quarantine fail-open, resolveModelForJob, model-picks, and merges ONLY adjacent same-router siblings", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:api": { type: "api_key", provider: "anthropic", key: "sk-ant-direct", accountKind: "api" }, // secret-scan-ok
        "anthropic:via:cliproxy:a1": virtualCred({
          provider: "anthropic",
          prefix: "a1",
          ref: "ref-a1",
          servedModels: ["claude-opus-5-5", "claude-haiku-5-5"],
        }),
        "anthropic:via:cliproxy:a2": virtualCred({
          provider: "anthropic",
          prefix: "a2",
          ref: "ref-a2",
          servedModels: ["claude-opus-5-5"],
        }),
        "anthropic:via:other-router:r1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...KEY_REF },
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "other-router",
            connectionProfileId: "other-router:default",
            prefix: "r1",
            ref: "ref-r1",
            label: "OtherRouter",
          },
        },
        "openai:api": { type: "api_key", provider: "openai", key: "sk-oai-direct", accountKind: "api" }, // secret-scan-ok
      },
      accountPlace: {
        "anthropic:api": "routable",
        "anthropic:via:cliproxy:a1": "routable",
        "anthropic:via:cliproxy:a2": "routable",
        "anthropic:via:other-router:r1": "routable",
        "openai:api": "routable",
      },
    };
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    writeStore(store);
    saveAuthProfileStore(store);

    // P1 #4a: `resolveModelForJob` strips `@profileId` cleanly from `fallback.ref.model` and carries `allowedProfileIds`.
    writeRoutingTable({
      default: {
        models: [
          "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1[high]",
          "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2[high]",
          "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1[low]",
        ],
      },
    });
    flushRouterCaches();
    const job = resolveModelForJob({ cfg: {}, agentId: "main" });
    expect(job && !("refused" in job && job.refused)).toBe(true);
    if (job && job.ref) {
      expect(job.ref).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
      expect(job.allowedProfileIds).toEqual(["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"]);
      expect(job.fallbacks?.[0]?.ref).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
      expect(job.fallbacks?.[0]?.profileId).toBe("anthropic:via:cliproxy:a2");
      expect(job.fallbacks?.[1]?.ref).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
      expect(job.fallbacks?.[1]?.profileId).toBe("anthropic:via:cliproxy:a1");
    }

    // P1 #4b: Quarantine fail-open preserves `@<viaProfileId>` on restored primary & fallbacks (never bare!).
    flagModelUnavailable({ modelKey: "anthropic/claude-opus-5-5", reason: "model_not_found", catalogSignature: "" });
    flagModelUnavailable({ modelKey: "anthropic/claude-haiku-5-5", reason: "model_not_found", catalogSignature: "" });
    flushRouterCaches();
    const restoredRoute = resolveRoute({ cfg: {}, context: {} });
    expect(restoredRoute.source).not.toBe("none");
    if (restoredRoute.source !== "none") {
      expect(restoredRoute.primary).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
      expect(restoredRoute.primaryProfileId).toBe("anthropic:via:cliproxy:a1");
      expect(restoredRoute.fallbacks).toContain("anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2");
      expect(restoredRoute.fallbacks).not.toContain("anthropic/claude-opus-5-5");
    }

    // P1 #4c: `model-picks` (`entryOf` + `pickChainEntries`) parses `@<viaProfileId>` cleanly without corrupting `ref.model`.
    const pick = pickFor("fast", {
      cfg: {
        agents: { defaults: { modelPicks: { fast: "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1[low]" } } },
      },
      account: { provider: "anthropic" },
      attended: true,
    });
    expect(pick.source).toBe("modelPicks");
    if (pick.ref) {
      expect(pick.ref).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
      expect(pick.profileId).toBe("anthropic:via:cliproxy:a1");
      expect(pick.thinking).toBe("low");
      expect(pickChainEntries(pick)[0]).toBe("anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1[low]");
    }

    // P2 #5: Non-adjacent / cross-router pinned entries are NEVER merged out of order ahead of intervening models.
    const seenSequence: Array<{ key: string; allowed?: readonly string[] }> = [];
    await runWithModelFallback({
      cfg: {},
      provider: "anthropic",
      model: "claude-opus-5-5",
      primaryAllowedProfileIds: ["anthropic:via:cliproxy:a1"],
      fallbacksOverride: [
        "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2",
        "openai/gpt-5",
        "anthropic/claude-opus-5-5@anthropic:via:other-router:r1",
      ],
      agentDir,
      run: async (p, m, opts) => {
        seenSequence.push({ key: `${p}/${m}`, allowed: opts?.allowedProfileIds });
        if (seenSequence.length < 3) {
          throw new Error("force next candidate");
        }
        return "done";
      },
    });
    expect(seenSequence).toEqual([
      {
        key: "anthropic/claude-opus-5-5",
        allowed: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      },
      { key: "openai/gpt-5", allowed: undefined },
      { key: "anthropic/claude-opus-5-5", allowed: ["anthropic:via:other-router:r1"] },
    ]);
  });

  it("buildMigratedModelRefPlan demotes durably unusable virtual accounts while keeping cooling accounts in pool order (T-1209, P2-2)", () => {
    const baseStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: { ...KEY_REF } },
        "anthropic:via:cliproxy:a1": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a1",
            ref: "ref-a1",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "d2@example.com", status: "sign_in_failed" },
        },
        "anthropic:via:cliproxy:a2": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a2",
            ref: "ref-a2",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "d3@example.com", status: "disabled_upstream" },
        },
        "anthropic:via:cliproxy:a3": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a3",
            ref: "ref-a3",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "d4@example.com", status: "not_serving" },
        },
        "anthropic:via:cliproxy:a4": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a4",
            ref: "ref-a4",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "d1@example.com", status: "active" },
        },
      },
    };

    const unusableFirstPlan = buildMigratedModelRefPlan({
      store: baseStore,
      defaultPoolAccountOrder: [
        "anthropic:via:cliproxy:a1",
        "anthropic:via:cliproxy:a2",
        "anthropic:via:cliproxy:a3",
        "anthropic:via:cliproxy:a4",
      ],
      now: NOW,
    });
    expect(unusableFirstPlan.singleRefs["cliproxy/claude-sonnet-5-5"]).toBe(
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a4",
    );
    expect(unusableFirstPlan.chainRefs["cliproxy/claude-sonnet-5-5"]?.[0]).toBe(
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a4",
    );

    // Transient cooldown on a1 (first in Default Pool) must NOT demote a1 in saved choices.
    const coolingStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: { ...KEY_REF } },
        "anthropic:via:cliproxy:a1": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a1",
            ref: "ref-a1",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "a1@example.com", status: "active" },
        },
        "anthropic:via:cliproxy:a2": {
          ...virtualCred({
            provider: "anthropic",
            prefix: "a2",
            ref: "ref-a2",
            servedModels: ["claude-sonnet-5-5"],
          }),
          display: { email: "a2@example.com", status: "active" },
        },
      },
      usageStats: {
        "anthropic:via:cliproxy:a1": { cooldownUntil: NOW + 3_600_000 },
      },
    };
    const coolingPlan = buildMigratedModelRefPlan({
      store: coolingStore,
      defaultPoolAccountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      now: NOW,
    });
    expect(coolingPlan.singleRefs["cliproxy/claude-sonnet-5-5"]).toBe(
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
    );
    expect(coolingPlan.chainRefs["cliproxy/claude-sonnet-5-5"]).toEqual([
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a2",
    ]);
  });
});
