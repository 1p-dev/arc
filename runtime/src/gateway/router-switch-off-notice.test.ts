import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { syncAdapterAccounts } from "../agents/auth-profiles/adapter-sync.js";
import {
  buildMigratedModelRefPlan,
  buildSavedChoicesRoutingRewrite,
} from "../agents/auth-profiles/migrate-saved-choices.js";
import {
  migrateVirtualAccountsIfNeeded,
  resetVirtualAccountMigrationForTests,
  ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY,
  ROUTER_UNPINNED_DEFAULT_OFF_KEY,
} from "../agents/auth-profiles/migrate-virtual-accounts.js";
import {
  dropRouterSwitchOffNotice,
  listRouterSwitchOffNotices,
  saveRouterSwitchOffChanges,
  setRouterSwitchOffFinishedListener,
  type SwitchOffChange,
} from "../agents/auth-profiles/router-switch-off.js";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStoreForAgent } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../agents/providers/virtual-account-adapter.js";
import {
  lookupMigratedModelRef,
  readVirtualAccountSavedChoicesMarker,
  writeMigratedProfiles,
  writeVirtualAccountMigrationMarker,
  writeVirtualAccountSavedChoicesMarker,
} from "../agents/routing/migration-redirects.js";
import { readAccountPool, writeAccountPool } from "../agents/routing/pools-store.js";
import { buildSessionRouteDecision } from "../agents/routing/route-decision.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../agents/routing/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { redirectMigratedSessionModelPin } from "../sessions/migrated-model-pin.js";
import { reconcileSessionModelPinDetailed } from "../sessions/reconcile-model-pin.js";
import {
  announceRouterSwitchOffs,
  routerSwitchOffMessage,
  type RouterSwitchOffNoticeDeps,
} from "./router-switch-off-notice.js";

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-router-client" };
const NOW = Date.parse("2026-12-22T03:00:00Z");
const NEON = "gemini-4-neon-xhigh";
const OPUS = "claude-opus-5-5";
const A8 = "google-antigravity:via:cliproxy:a8";
const A1 = "anthropic:via:cliproxy:a1";
const B2 = "anthropic:via:other-router:b2";

function snapshot(params: { provider: string; prefix: string; models: string[] }): VirtualAccountSnapshot {
  return {
    provider: params.provider,
    accountKind: "subscription",
    ref: `ref-${params.prefix}`,
    prefix: params.prefix,
    servedModels: params.models,
    servedKinds: ["chat", "image-description", "pdf-reading"],
    label: "Router",
    observedAt: NOW,
  };
}

const NEON_ACCOUNT = snapshot({ provider: "google-antigravity", prefix: "a8", models: [NEON] });
const OPUS_ACCOUNT = snapshot({ provider: "anthropic", prefix: "a1", models: [OPUS] });

function routerAccount(router: string, provider: string, prefix: string, models: string[]): VirtualAccountCredential {
  return {
    type: "api_key",
    provider,
    keyRef: { ...KEY_REF },
    accountKind: "subscription",
    servedModels: models,
    servedKinds: ["chat", "image-description", "pdf-reading"],
    via: { adapter: router, connectionProfileId: `${router}:default`, prefix, ref: `ref-${prefix}`, label: "Router" },
  };
}

/** A router's connection as a first sync leaves it when the rewrite did not finish. */
function switchedOff(router: string): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: router,
    keyRef: KEY_REF,
    metadata: { [ROUTER_UNPINNED_DEFAULT_OFF_KEY]: "1", [ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY]: "1" },
  };
}

function stubAdapter(id: string): VirtualAccountAdapter {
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

describe("the notice for a router whose plain connection is switched off", () => {
  let dir: string;
  let agentDir: string;
  let authPath: string;
  let configPath: string;
  let rung: string[];

  const readStore = () => loadAuthProfileStoreForAgent(agentDir, { allowKeychainPrompt: false });
  const isPending = (id: string) =>
    readStore().profiles[id]?.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY] === "1";
  const deps = (over: Partial<RouterSwitchOffNoticeDeps> = {}): RouterSwitchOffNoticeDeps => ({
    list: listRouterSwitchOffNotices,
    drop: dropRouterSwitchOffNotice,
    readStore,
    stillPending: isPending,
    alreadyRung: () => false,
    notify: async (message) => {
      rung.push(message);
    },
    ...over,
  });
  const writeStore = (store: AuthProfileStore) => {
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  };
  const writeConfig = (config: object) => fs.writeFileSync(configPath, JSON.stringify(config), "utf8");
  const connected = (...routers: string[]): AuthProfileStore => {
    const store: AuthProfileStore = { version: 1, profiles: {}, accountPlace: {} };
    for (const router of routers) {
      store.profiles[`${router}:default`] = { type: "api_key", provider: router, keyRef: KEY_REF };
      store.accountPlace![`${router}:default`] = "routable";
    }
    return store;
  };
  const sync = (params: Partial<Parameters<typeof syncAdapterAccounts>[0]> = {}) =>
    syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: [NEON_ACCOUNT, OPUS_ACCOUNT],
      now: () => NOW,
      ...params,
    });
  const boot = (params: Partial<Parameters<typeof migrateVirtualAccountsIfNeeded>[0]> = {}) =>
    migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW, ...params });
  const markMigrated = () => {
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW, migratedCount: 0 });
    writeVirtualAccountSavedChoicesMarker({ version: 2, completedAt: NOW, modelRefCount: 0 });
  };
  const pool = (id: string, accountOrder: string[], models?: string[]) =>
    writeAccountPool(
      {
        id,
        name: id === "default" ? "Default Pool" : id,
        isDefault: id === "default",
        accountOrder,
        strategy: { kind: "auto", ...(models ? { models } : {}) },
      },
      { now: NOW },
    );

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-switch-off-"));
    agentDir = path.join(dir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    configPath = path.join(dir, "1p.json");
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    migratePlayerOneDb(getPlayerOneDb());
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    registerVirtualAccountAdapter(stubAdapter("other-router"));
    rung = [];
    setRouterSwitchOffFinishedListener(() => announceRouterSwitchOffs(deps()));
  });

  afterEach(() => {
    setRouterSwitchOffFinishedListener();
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetVirtualAccountMigrationForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names each changed choice, its new account and where to change it, once", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({
      default: { models: [`cliproxy/${NEON}[high]`, "openai-codex/gpt-6.2-sol"] },
      lists: { nightly: { label: "Night work", models: [`cliproxy/${OPUS}`] } },
      rules: [
        { id: "coding", when: [{ provider: "scope", value: "coding" }], use: { models: [`cliproxy/${OPUS}`] } },
        { id: "direct", when: [{ provider: "scope", value: "fold" }], use: { models: [`anthropic/${OPUS}`] } },
      ],
    });
    writeConfig({ agents: { defaults: { model: { primary: `cliproxy/${NEON}`, fallbacks: [`cliproxy/${OPUS}`] } } } });
    await setAgentHarness({ ...defaultAgentHarnessRow("builder", "claude"), model: `cliproxy/${OPUS}` });

    await sync();

    expect(rung).toEqual([
      [
        "CLIProxyAPI's accounts are now separate accounts in Arc, so its shared connection is switched off. The saved choices below used that connection and now use an account of the same router.",
        [
          "Change these in Admin → Routing:",
          "- Default order: Google Antigravity (sign-in) · via CLIProxyAPI",
          '- Rule "coding": Claude (sign-in) · via CLIProxyAPI',
          '- Profile "Night work": Claude (sign-in) · via CLIProxyAPI',
        ].join("\n"),
        ["Change these on the agent's own page:", '- Agent "builder": Claude (sign-in) · via CLIProxyAPI'].join("\n"),
        [
          "Change these in the settings file, 1p.json:",
          '- Setting "agents.defaults.model": Google Antigravity (sign-in) · via CLIProxyAPI, then Claude (sign-in) · via CLIProxyAPI',
        ].join("\n"),
        "A chat with its own model picked on that connection changes the same way on its next turn, and says so. A coding harness's chat keeps its pick.",
      ].join("\n\n"),
    ]);
    expect(rung[0]).not.toMatch(/:via:|:default/u);

    await sync();
    await boot();
    await announceRouterSwitchOffs(deps());
    expect(rung).toHaveLength(1);
    expect(listRouterSwitchOffNotices().size).toBe(0);
  });

  it("rings nothing, and finishes the router, when no saved choice used its plain connection", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`anthropic/${OPUS}`] } });
    await sync();
    expect(rung).toEqual([]);
    expect(isPending("cliproxy:default")).toBe(false);
  });

  describe("after a failure halfway", () => {
    beforeEach(async () => {
      writeStore(connected("cliproxy"));
      writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
      writeConfig({ agents: { list: [{ id: "ada", name: "Ada", model: { primary: `cliproxy/${OPUS}` } }] } });
      await sync({ repairDeps: { rewriteConfig: async () => false } });
      // The default order is rewritten, the agent is not, and nothing has rung.
      expect(readRoutingTable().default).toEqual({ models: [`google-antigravity/${NEON}@${A8}`] });
      expect(isPending("cliproxy:default")).toBe(true);
      await announceRouterSwitchOffs(deps());
      expect(rung).toEqual([]);
    });

    const expectOneCompleteNotice = () => {
      expect(rung).toHaveLength(1);
      expect(rung[0]).toContain("- Default order: Google Antigravity");
      expect(rung[0]).toContain('- Agent "Ada": Claude');
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).agents.list[0].model.primary).toBe(
        `anthropic/${OPUS}@${A1}`,
      );
    };

    it("rings one complete notice when the next sync finishes", async () => {
      await sync();
      expectOneCompleteNotice();
    });

    it("rings one complete notice when a restart finishes", async () => {
      // The boot replay runs before the gateway listens; the notice rings once the bell is up.
      setRouterSwitchOffFinishedListener();
      markMigrated();
      await boot();
      expect(rung).toEqual([]);
      await announceRouterSwitchOffs(deps());
      await announceRouterSwitchOffs(deps());
      expectOneCompleteNotice();
    });
  });

  it("gives each of two routers its own notice", async () => {
    writeStore(connected("cliproxy", "other-router"));
    writeRoutingTable({
      default: { models: [`cliproxy/${NEON}`] },
      rules: [
        { id: "claude", when: [{ provider: "scope", value: "coding" }], use: { models: [`other-router/${OPUS}`] } },
      ],
    });
    await sync();
    await sync({
      provider: "other-router",
      snapshots: [snapshot({ provider: "anthropic", prefix: "b2", models: [OPUS] })],
    });
    expect(rung).toHaveLength(2);
    expect(rung[0]).toContain("- Default order");
    expect(rung[0]).not.toContain('Rule "claude"');
    expect(rung[1]).toContain('- Rule "claude"');
    expect(rung[1]).not.toContain("- Default order");
  });

  it("keeps the notice when the bell fails, and does not ring again for one that already rang", async () => {
    setRouterSwitchOffFinishedListener();
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    await sync();
    const keys: string[] = [];
    await announceRouterSwitchOffs(
      deps({
        notify: async (_message, key) => {
          keys.push(key);
          throw new Error("bell down");
        },
      }),
    );
    expect(listRouterSwitchOffNotices().size).toBe(1);
    // Rang, then a restart before it was dropped: the entry is in the bell under the same key.
    await announceRouterSwitchOffs(deps({ alreadyRung: (key) => key === keys[0] }));
    expect(rung).toEqual([]);
    expect(listRouterSwitchOffNotices().size).toBe(0);
  });

  it("rings once when two syncs run at the same time", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    await Promise.all([sync(), sync()]);
    await announceRouterSwitchOffs(deps());
    expect(rung).toHaveLength(1);
  });

  it("saves nothing for a router another sync finished while the choices were read", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": switchedOff("cliproxy"),
        [A8]: routerAccount("cliproxy", "google-antigravity", "a8", [NEON]),
      },
    };
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    const plan = buildMigratedModelRefPlan({ store, now: NOW });
    const save = (pending: boolean) =>
      saveRouterSwitchOffChanges({
        connectionProfileIds: ["cliproxy:default"],
        store,
        plan,
        profileMap: new Map(),
        routing: buildSavedChoicesRoutingRewrite({ profileMap: new Map(), plan, rewriteHarnessPool: () => undefined }),
        stillPending: () => pending,
        now: NOW,
      });
    await save(false);
    expect(listRouterSwitchOffNotices().size).toBe(0);
    await save(true);
    expect(listRouterSwitchOffNotices().size).toBe(1);
  });

  it("starts the list over when a router is connected again", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    await sync({ repairDeps: { rewriteConfig: async () => false } });
    writeStore(connected("cliproxy"));
    writeRoutingTable({ lists: { a: { label: "Kept", models: [`cliproxy/${OPUS}`] } } });
    await sync();
    expect(rung).toHaveLength(1);
    expect(rung[0]).toContain('Profile "Kept"');
    expect(rung[0]).not.toContain("Default order");
  });

  it("shows no email address and no account id, whatever the names hold", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: KEY_REF,
          metadata: { displayName: "router of someone@example.com" },
        },
        [A1]: {
          ...routerAccount("cliproxy", "anthropic", "a1", [OPUS]),
          metadata: { displayName: "someone@example.com" },
        },
        [A8]: { ...routerAccount("cliproxy", "google-antigravity", "a8", [NEON]), metadata: { displayName: "Work" } },
      },
    };
    const change = (place: SwitchOffChange["place"], name: string): SwitchOffChange => ({
      place,
      id: name,
      name,
      accounts: [A1, A8, "anthropic:via:cliproxy:gone"],
    });
    const message = routerSwitchOffMessage(
      {
        version: 1,
        at: NOW,
        changes: [
          change("rule", "for someone@example.com"),
          change("agent", "someone@example.com"),
          change("chat-route", "agent:main:whatsapp:+35699000001"),
          change("chat-route", "agent:main:telegram:123"),
        ],
      },
      store,
      "cliproxy:default",
    );
    expect(message).not.toMatch(/@|:via:|:default|\+356/u);
    expect(message).toContain("- A rule: Claude (sign-in) · via CLIProxyAPI");
    expect(message).toContain("- An agent: ");
    expect(message).toContain("Google Antigravity (Work) · via CLIProxyAPI");
    expect(message).toContain("- Chats with their own routing (2): ");
  });

  describe("with several pools and a router account in none of them", () => {
    beforeEach(async () => {
      writeStore(connected("cliproxy"));
      pool("default", ["anthropic:direct"]);
      pool("Work", ["openai:direct"], [`cliproxy/${NEON}`]);
      writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
      await sync();
      expect(isPending("cliproxy:default")).toBe(true);
    });

    it("waits through a restart, then rewrites and rings once an account joins a pool", async () => {
      markMigrated();
      const replayed = vi.fn();
      expect((await boot({ routingDeps: { writeSavedChoicesMarker: replayed } })).status).toBe("already_migrated");
      // Nothing to do yet is no reason to replay the rewrite at every start: a replay ends by writing its marker.
      expect(replayed).not.toHaveBeenCalled();
      expect(isPending("cliproxy:default")).toBe(true);
      expect(rung).toEqual([]);

      pool("Work", ["openai:direct", A8], [`cliproxy/${NEON}`]);
      await sync();
      expect(readRoutingTable().default).toEqual({ models: [`google-antigravity/${NEON}@${A8}`] });
      expect(isPending("cliproxy:default")).toBe(false);
      expect(rung).toHaveLength(1);
      // The Default Pool has no account of the router, so a chat there cannot use what the Default order names now.
      expect(rung[0]).toContain(
        "- Default order: moved, but none of the router's accounts can be used in the Default Pool yet",
      );
      expect(rung[0]).toContain('- Account pool "Work": Google Antigravity (sign-in) · via CLIProxyAPI');
    });

    it("still completes the boot's own work and writes its version marker", async () => {
      expect((await boot()).status).toBe("noop_no_legacy");
      expect(readVirtualAccountSavedChoicesMarker()?.version).toBe(2);
      expect(isPending("cliproxy:default")).toBe(true);
      expect((await boot()).status).toBe("already_migrated");
    });
  });

  it("finishes at boot only the router that has an account to move to", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": switchedOff("cliproxy"),
        "other-router:default": switchedOff("other-router"),
        [A8]: routerAccount("cliproxy", "google-antigravity", "a8", [NEON]),
        [B2]: routerAccount("other-router", "anthropic", "b2", [OPUS]),
      },
    });
    pool("default", [A8]);
    pool("Work", ["openai:direct"]);
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`, `other-router/${OPUS}`] } });
    markMigrated();
    await boot();
    expect(isPending("cliproxy:default")).toBe(false);
    expect(isPending("other-router:default")).toBe(true);
    expect(readRoutingTable().default).toEqual({
      models: [`google-antigravity/${NEON}@${A8}`, `other-router/${OPUS}`],
    });
    expect(rung).toHaveLength(1);
  });

  it("lists exactly what the rewrite changed, in every store", async () => {
    setRouterSwitchOffFinishedListener();
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": switchedOff("cliproxy"),
        [A8]: routerAccount("cliproxy", "google-antigravity", "a8", [NEON]),
        [A1]: routerAccount("cliproxy", "anthropic", "a1", [OPUS]),
      },
    });
    const moves = `cliproxy/${NEON}[high]`;
    const stays = "openai-codex/gpt-6.2-sol";
    writeRoutingTable({
      default: { models: [moves, stays] },
      lists: { l1: { models: [moves] }, l2: { models: [stays] } },
      rules: [
        { id: "r1", when: [{ provider: "scope", value: "coding" }], use: { models: [moves] } },
        { id: "r2", when: [{ provider: "scope", value: "fold" }], use: { models: [stays] } },
        { id: "r3", when: [{ provider: "scope", value: "x" }], use: { models: [`cliproxy/${OPUS}@cliproxy:default`] } },
      ],
    });
    pool("default", [A8, A1], [moves]);
    pool("p2", [A8], [stays]);
    const routing = openRoutingStoreHandle()!.db;
    const use = JSON.stringify({ models: [moves] });
    for (const chat of ["chat one", "chat-two"]) {
      routing.prepare(`INSERT INTO routing_sessions VALUES (?, ?, ?)`).run(chat, use, NOW);
    }
    routing.prepare(`INSERT INTO routing_activations VALUES (?, ?, 'agent', NULL, ?)`).run("chat-three", use, NOW * 2);
    const order = routing.prepare(`INSERT INTO routing_kind_order (kind, row_key, position) VALUES (?, ?, ?)`);
    order.run("image-description", `cliproxy/${NEON}`, 0);
    order.run("pdf-reading", `cliproxy/${NEON}`, 0);
    order.run("pdf-reading", `google-antigravity/${NEON}`, 1);
    order.run("transcription", stays, 0);
    routing
      .prepare(`INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES (?, ?, 'never', ?)`)
      .run("chat", `cliproxy/${OPUS}`, NOW);
    routing
      .prepare(`INSERT INTO routing_unavailable VALUES (?, 'operator_ignored', '', ?)`)
      .run(`cliproxy/${NEON}`, NOW);
    routing.prepare(`INSERT INTO routing_settings VALUES (?, ?)`).run("kindSeed:chat", `"cliproxy/${NEON}"`);
    writeConfig({
      agents: {
        defaults: {
          model: { primary: moves, fallbacks: [stays] },
          // The key it moves to is there already.
          models: {
            [`cliproxy/${NEON}`]: { alias: "neon" },
            [`google-antigravity/${NEON}`]: {},
            [stays]: { alias: "sol" },
          },
          imageModel: moves,
        },
        list: [
          { id: "ada", model: { primary: stays, fallbacks: [moves] }, subagents: { model: moves } },
          { id: "bo", model: stays },
        ],
      },
      channels: { modelByChannel: { telegram: { "-100123": moves } } },
      tools: {
        media: {
          image: {
            models: [
              { provider: "cliproxy", model: NEON },
              { provider: "xai", model: "x" },
            ],
          },
        },
      },
    });
    const harness = (id: string) => defaultAgentHarnessRow(id, "claude");
    await setAgentHarness({ ...harness("h1"), model: moves });
    await setAgentHarness({ ...harness("h2"), models: [stays, moves] });
    await setAgentHarness({ ...harness("h3"), model: stays });

    const before = everyRow();
    markMigrated();
    await boot();
    const changed = changedPlaces(before, everyRow());

    const listed = listRouterSwitchOffNotices().get("cliproxy:default")!.changes;
    expect(listed.map((change) => `${change.place} ${change.id}`).toSorted()).toEqual(changed);
    // Every store took part, so an empty side cannot pass.
    expect(changed).toHaveLength(21);
    for (const change of listed) {
      expect(change.accounts.length + (change.providers?.length ?? 0), change.id).toBeGreaterThan(0);
    }
  });

  /** Every row of both databases and every value of the config, by a readable key. */
  function everyRow(): Map<string, string> {
    const out = new Map<string, string>();
    const dump = (name: string, db: DatabaseSync, only?: string) => {
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
      for (const table of tables.filter((row) => !only || row.name === only)) {
        const columns = db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string; pk: number }>;
        const keys = columns.filter((column) => column.pk > 0).map((column) => column.name);
        for (const row of db.prepare(`SELECT * FROM ${table.name}`).all() as Array<Record<string, unknown>>) {
          const { updated_at: _at, ...kept } = row;
          out.set(`${name}|${table.name}|${keys.map((key) => String(row[key])).join("|")}`, JSON.stringify(kept));
        }
      }
    };
    dump("routing", openRoutingStoreHandle()!.db);
    dump("1p", getPlayerOneDb(), "agent_harness");
    const walk = (value: unknown, at: string[]): void => {
      if (value && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          const id = (item as { id?: unknown } | null)?.id;
          walk(item, [...at, typeof id === "string" ? id : key]);
        }
      } else {
        out.set(`config|${at.join("|")}`, JSON.stringify(value));
      }
    };
    walk(JSON.parse(fs.readFileSync(configPath, "utf8")), []);
    return out;
  }

  /** The choices whose rows differ, as the list names them. An unknown table or setting keeps its raw key, so it fails. */
  function changedPlaces(before: Map<string, string>, after: Map<string, string>): string[] {
    const places = new Set<string>();
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(key) === after.get(key)) {
        continue;
      }
      const [store, table, id = "", ...rest] = key.split("|");
      if (store === "config") {
        const at = [table, id, ...rest];
        if (table === "meta") {
          continue; // the config writer's own stamp on every file it saves
        }
        // A choice's own keys, and a list's or a pair's parts, belong to the choice above them.
        const end = at.findIndex((part) =>
          /^(?:primary|fallbacks|provider|cliproxy\/.*|google-antigravity\/.*)$/u.test(part),
        );
        const place = (end < 0 ? at : at.slice(0, end)).join(".").replace(/(\.models\.\d+)\.model$/u, "$1");
        const kind = at[0] === "channels" ? "channel" : at[0] === "agents" && at[1] === "list" ? "agent" : "setting";
        places.add(`${kind} ${place}`);
        continue;
      }
      // Arc's own bookkeeping for the rewrite, no choice of the operator's.
      if (
        table === "migrated_model_refs" ||
        (table === "routing_settings" && /^(?:kindSeed:|routerSwitchOffNotice:|virtualAccount)/u.test(id))
      ) {
        continue;
      }
      const named: Record<string, string> = {
        routing_lists: `list ${id}`,
        routing_rules: `rule ${id}`,
        routing_sessions: `chat-route ${id}`,
        routing_activations: `chat-route ${id}`,
        routing_kind_order: `kind ${id}`,
        routing_model_switches: `kind ${id}`,
        routing_unavailable: "ignored ",
        account_pools: `pool ${id}`,
        agent_harness: `agent harness.${id}`,
      };
      places.add(table === "routing_settings" && id === "default" ? "default default" : (named[table] ?? key));
    }
    return [...places].toSorted();
  }

  describe("when another router's choice names its plain connection again", () => {
    const again = {
      id: "again",
      when: [{ provider: "scope", value: "fold" }],
      use: { models: [`other-router/${OPUS}`] },
    };
    const rule = () => readRoutingTable().rules?.find((row) => row.id === "again")?.use;

    beforeEach(async () => {
      writeStore(connected("cliproxy", "other-router"));
      writeRoutingTable({ rules: [again] });
      await sync({
        provider: "other-router",
        snapshots: [snapshot({ provider: "anthropic", prefix: "b2", models: [OPUS] })],
      });
      expect(rule()).toEqual({ models: [`anthropic/${OPUS}@${B2}`] });
      rung = [];
      writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] }, rules: [again] });
    });

    it("leaves it there when this router first syncs", async () => {
      await sync();
      expect(readRoutingTable().default).toEqual({ models: [`google-antigravity/${NEON}@${A8}`] });
      expect(rule()).toEqual(again.use);
      expect(rung).toHaveLength(1);
    });

    it("leaves it there when a restart finishes this router", async () => {
      await sync({ repairDeps: { retargetRoutingReferences: async () => null } });
      markMigrated();
      await boot();
      expect(readRoutingTable().default).toEqual({ models: [`google-antigravity/${NEON}@${A8}`] });
      expect(rule()).toEqual(again.use);
      expect(rung).toHaveLength(1);
    });
  });

  it.each(["a sync", "a restart"])("moves a pin to an old account id of this router alone, at %s", async (when) => {
    writeStore(connected("cliproxy", "other-router"));
    await sync({
      provider: "other-router",
      snapshots: [snapshot({ provider: "anthropic", prefix: "b2", models: [OPUS] })],
    });
    writeMigratedProfiles({ "cliproxy:a1": A1, "other-router:b2": B2 });
    const others = `other-router/${OPUS}@other-router:b2`;
    writeRoutingTable({ default: { models: [others, `cliproxy/${OPUS}@cliproxy:a1`] } });
    if (when === "a restart") {
      await sync({ repairDeps: { retargetRoutingReferences: async () => null } });
      markMigrated();
      await boot();
    } else {
      await sync();
    }
    expect(isPending("cliproxy:default")).toBe(false);
    expect(readRoutingTable().default).toEqual({ models: [others, `anthropic/${OPUS}@${A1}`] });
  });

  describe("once the operator has turned the plain connection back on", () => {
    const place = (value: "routable" | "not_routable") => {
      const store = readStore();
      writeStore({ ...store, accountPlace: { ...store.accountPlace, "cliproxy:default": value } });
    };
    const turnBackOn = () => place("routable");
    /** A chat with its own model on the plain connection, as its next turn reads it. */
    const chatMoves = () =>
      redirectMigratedSessionModelPin({
        entry: { sessionId: "s", updatedAt: NOW, providerOverride: "cliproxy", modelOverride: NEON },
        agentDir,
      });

    /** An install without account pools: a sync that adds accounts makes the Default Pool. */
    const withoutPools = () => openRoutingStoreHandle()?.db.exec("DELETE FROM account_pools");
    const onA8 = `google-antigravity/${NEON}@${A8}`;

    it.each(["the next sync", "a restart"])(
      "with account pools, still moves every choice and chat to the same router's account, at %s",
      async (when) => {
        writeStore(connected("cliproxy"));
        pool("default", ["anthropic:direct"]);
        pool("Work", ["openai:direct"], [`cliproxy/${NEON}`]);
        writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
        await sync();
        markMigrated();
        turnBackOn();
        pool("Work", ["openai:direct", A8], [`cliproxy/${NEON}`]);
        // No redirect is stored for the chat's model yet: the router had no account in a pool to move it to.
        expect(lookupMigratedModelRef(`cliproxy/${NEON}`)).toBeUndefined();

        await (when === "a restart" ? boot() : sync());
        expect(isPending("cliproxy:default")).toBe(false);
        expect(readRoutingTable().default).toEqual({ models: [onA8] });
        expect(readAccountPool("Work")?.strategy).toEqual({ kind: "auto", models: [onA8] });
        expect(rung).toHaveLength(1);
        expect(rung[0]).toContain("also while that connection is on");

        const at = new Date(NOW).toISOString();
        writeStore({ ...readStore(), arcUse: { [A8]: { allowed: true, by: "operator", at } } });
        const entry: SessionEntry = {
          sessionId: "s",
          updatedAt: NOW,
          providerOverride: "cliproxy",
          modelOverride: NEON,
        };
        const result = reconcileSessionModelPinDetailed({
          entry,
          cfg: {},
          poolId: "Work",
          deps: {
            evaluateDeps: { store: readStore(), agentDir },
            resolveDefaultRoute: () => ({
              primary: { provider: "openai", model: "elsewhere" },
              fallbacks: [],
              source: "default",
            }),
          },
        });
        expect(result).toMatchObject({ migrated: true, repinned: false });
        expect(entry).toMatchObject({ providerOverride: "google-antigravity", modelOverride: `${NEON}@${A8}` });
      },
    );

    it.each(["the next sync", "a restart"])(
      "without account pools, moves no choice and no chat, at %s",
      async (when) => {
        writeStore(connected("cliproxy"));
        writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
        await sync({ repairDeps: { retargetRoutingReferences: async () => null } });
        expect(isPending("cliproxy:default")).toBe(true);
        markMigrated();
        turnBackOn();
        withoutPools();
        await (when === "a restart" ? boot() : sync());
        expect(isPending("cliproxy:default")).toBe(false);
        expect(readRoutingTable().default).toEqual({ models: [`cliproxy/${NEON}`] });
        expect(chatMoves()).toBe(false);
        expect(rung).toEqual([]);
      },
    );

    it.each([
      ["without account pools, only what had moved before that", false],
      ["with them, what moved after it too", true],
    ])("tells of what moved: %s", async (_name, pools) => {
      writeStore(connected("cliproxy"));
      writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
      writeConfig({ agents: { list: [{ id: "ada", name: "Ada", model: { primary: `cliproxy/${OPUS}` } }] } });
      await sync({ repairDeps: { rewriteConfig: async () => false } });
      expect(chatMoves()).toBe(true);
      turnBackOn();
      if (!pools) {
        withoutPools();
      }
      await sync();
      expect(chatMoves()).toBe(pools);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).agents.list[0].model.primary).toBe(
        pools ? `anthropic/${OPUS}@${A1}` : `cliproxy/${OPUS}`,
      );
      expect(rung).toHaveLength(1);
      expect(rung[0]).toContain("- Default order");
      expect(rung[0].includes("Ada")).toBe(pools);
      expect(rung[0].includes("is on again")).toBe(!pools);
      expect(rung[0].includes("on its next turn")).toBe(pools);
      expect(rung[0]).not.toContain("is switched off");
    });

    it("leaves a chat on it on an install without account pools, until it is switched off again", async () => {
      writeStore(connected("cliproxy"));
      await sync();
      expect(isPending("cliproxy:default")).toBe(false);
      withoutPools();
      turnBackOn();
      expect(chatMoves()).toBe(false);
      place("not_routable");
      expect(chatMoves()).toBe(true);
    });

    it.each([
      ["the operator", undefined, "Pinned by you"],
      ["an agent", "agent", "Pinned by agent"],
    ] as const)(
      "with account pools, moves a chat's model picked by %s to the same router's account, never to the default",
      async (_who, modelInitiatedBy, label) => {
        writeStore(connected("cliproxy"));
        pool("default", [A8]);
        await sync();
        turnBackOn();
        const at = new Date(NOW).toISOString();
        writeStore({ ...readStore(), arcUse: { [A8]: { allowed: true, by: "operator", at } } });
        const entry: SessionEntry = {
          sessionId: "s",
          updatedAt: NOW,
          providerOverride: "cliproxy",
          modelOverride: NEON,
          ...(modelInitiatedBy ? { modelInitiatedBy } : {}),
        };
        const elsewhere = {
          primary: { provider: "openai", model: "elsewhere" },
          fallbacks: [] as string[],
          source: "default" as const,
        };
        const result = reconcileSessionModelPinDetailed({
          entry,
          cfg: {},
          poolId: "default",
          deps: { evaluateDeps: { store: readStore(), agentDir }, resolveDefaultRoute: () => elsewhere },
        });
        expect(result).toMatchObject({ migrated: true, repinned: false });
        expect(entry).toMatchObject({ providerOverride: "google-antigravity", modelOverride: `${NEON}@${A8}` });
        expect(buildSessionRouteDecision({ entry, route: elsewhere })).toMatchObject({ source: "session_pin", label });
      },
    );

    it("says in its notice what a chat does, with account pools and without", () => {
      const store = connected("cliproxy");
      const change: SwitchOffChange = { place: "default", id: "", name: "", accounts: [] };
      const words = () => routerSwitchOffMessage({ version: 1, at: NOW, changes: [change] }, store, "cliproxy:default");
      expect(words()).toContain("A chat with its own model picked on that connection keeps it.");
      pool("default", [A8]);
      expect(words()).toContain("changes the same way on its next turn");
      expect(words()).not.toMatch(/keeps it\.|is on again|is switched off/u);
    });

    it.each([
      ["with account pools", true, onA8],
      ["without them", false, `cliproxy/${NEON}`],
    ])(
      "still gives a choice pinned to an old account id its model on that account, at a restart: %s",
      async (_name, pools, plainChoice) => {
        writeStore(connected("cliproxy"));
        await sync();
        writeMigratedProfiles({ "cliproxy:a1": A1 });
        turnBackOn();
        if (!pools) {
          withoutPools();
        }
        writeRoutingTable({ default: { models: [`cliproxy/${OPUS}@cliproxy:a1`, `cliproxy/${NEON}`] } });
        writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW, migratedCount: 1 });
        await boot();
        expect(readVirtualAccountSavedChoicesMarker()?.version).toBe(2);
        expect(readRoutingTable().default).toEqual({ models: [`anthropic/${OPUS}@${A1}`, plainChoice] });
      },
    );
  });

  it("rewrites nothing until the list can be made, then rings one complete notice", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    fs.writeFileSync(configPath, "{ not json", "utf8");
    await sync();
    expect(readRoutingTable().default).toEqual({ models: [`cliproxy/${NEON}`] });
    expect(lookupMigratedModelRef(`cliproxy/${NEON}`)).toBeUndefined();
    expect(isPending("cliproxy:default")).toBe(true);

    writeConfig({ agents: { list: [{ id: "ada", name: "Ada", model: { primary: `cliproxy/${OPUS}` } }] } });
    await sync();
    expect(rung).toHaveLength(1);
    expect(rung[0]).toContain("- Default order");
    expect(rung[0]).toContain('- Agent "Ada"');
  });

  it("leaves the telling to the chat when only a chat used the plain connection", async () => {
    writeStore(connected("cliproxy"));
    await sync();
    expect(rung).toEqual([]);
    const entry: SessionEntry = {
      sessionId: "s",
      updatedAt: NOW,
      providerOverride: "cliproxy",
      modelOverride: NEON,
    };
    expect(redirectMigratedSessionModelPin({ entry, agentDir })).toBe(true);
    expect(entry.repinNotice).toMatchObject({ oldModel: `cliproxy/${NEON}`, newModel: `google-antigravity/${NEON}` });
    expect(JSON.stringify(entry.repinNotice)).not.toMatch(/:via:|:default/u);
  });

  it("names a channel, never the number or the chat in its settings", async () => {
    writeStore(connected("cliproxy"));
    writeConfig({ channels: { modelByChannel: { whatsapp: { "+35699000001": `cliproxy/${NEON}` } } } });
    await sync();
    expect(rung[0]).toContain('- Channel "whatsapp": Google Antigravity (sign-in) · via CLIProxyAPI');
    expect(rung[0]).not.toContain("35699000001");
  });

  it("does not name an account that is kept out of automatic use", async () => {
    writeStore(connected("cliproxy"));
    writeRoutingTable({ default: { models: [`cliproxy/${NEON}`] } });
    setRouterSwitchOffFinishedListener();
    await sync();
    const store = readStore();
    writeStore({ ...store, accountPlace: { ...store.accountPlace, [A8]: "not_routable" } });
    await announceRouterSwitchOffs(deps());
    expect(rung[0]).toContain(
      "- Default order: moved, but none of the router's accounts can be used in the Default Pool yet",
    );
  });

  it("names a pool whose own model list changed", async () => {
    writeStore(connected("cliproxy"));
    pool("default", ["openai:direct"], [`cliproxy/${NEON}`]);
    await sync();
    expect(rung[0]).toContain('- Account pool "Default Pool": Google Antigravity (sign-in) · via CLIProxyAPI');
  });
});
