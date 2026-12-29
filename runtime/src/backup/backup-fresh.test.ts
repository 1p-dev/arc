import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SkillNoteWriterRow } from "../agents/memory/skill-note-writers.js";
import {
  foldEndpointCredentialId,
  initialiseFoldEndpointCredentials,
  resetFoldEndpointCredentialsForTests,
} from "../knowledge/fold-endpoint-credentials.js";
import { resetFoldSourceCredentialStoreForTests } from "../knowledge/fold-source-credentials.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { insertTeamRecord } from "../teams/store.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { isPlatformManagedVaultItem } from "../vault/managed-items.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../vault/runtime.js";
import type { VaultItemMetadata, VaultItemStatus } from "../vault/types.js";
import { PERSONAL_NOTES_WORKSPACE_DESCRIPTION } from "./census.js";
import {
  FRESH_CHECK_STORE_KEYS,
  UNREADABLE_STORE_EXAMPLE,
  checkFresh,
  hasUsableProviderCredentials,
  isBootDefault,
  isOwnInstallFoldVaultItem,
  operatorProviderAccountIds,
  operatorProviderConnections,
  operatorRoutingEntries,
  ownInstallFoldCredentialId,
  providerManagementVaultItemIds,
  providerVaultItemIdsFromProfiles,
  type FreshCheckSources,
  type WorkspaceFacts,
} from "./fresh-check.js";
import type { FreshCheckResult, ImportResolutionV7 } from "./full-contracts.js";
import {
  INSTANCE_ENTITY_KEY,
  effectiveBlockers,
  instancePartBlockers,
  resolveV7Resolution,
} from "./import-background.js";
import { planAppliesInstance } from "./import-plan.js";
import type { EntityDiff } from "./import-types.js";
import type { EntityType, MasterManifestV2 } from "./manifest.js";
import type { ListedEntity } from "./pack-types.js";
import { buildImportPlan, type ImportPlan } from "./planner.js";

// The fresh check (plan: "Fresh, precisely", decision 1 ruled strict): a new
// tenant is fresh; one chat, agent, project, account, API key or vault item
// beyond the boot defaults makes it not fresh, says exactly what it found, and
// the preview then refuses the `instance` part while Import chosen items (the
// merge without it) still proceeds.

const BUILT_IN_AGENTS = ["main", "general", "passthrough", "flowdown-compiler", "engram", "coordinator"];

/** A world shaped like a tenant that has just booted. */
function newTenant(): {
  candidates: Partial<Record<EntityType, ListedEntity[]>>;
  workspaces: Map<string, WorkspaceFacts>;
  projects: Array<{ id: string; name: string }>;
  channels: unknown;
  providerAccounts: string[];
  apiKeys: Array<{ name: string; revokedAt: number | null }>;
  vault: Array<{ id?: string; title: string; metadata: VaultItemMetadata; status?: VaultItemStatus }>;
  noteWriters: SkillNoteWriterRow[];
  skillFolders: Map<string, { files: string[]; notesSha256: string | null }>;
  listed: Record<(typeof LISTED)[number], string[]>;
} {
  const workspaces = new Map<string, WorkspaceFacts>([
    ["ws_home", { slug: "default", agentId: null, kind: "project" }],
    ["ws_mem", { slug: "memory-systems", agentId: null, kind: "shared" }],
    ...BUILT_IN_AGENTS.map((agent) => [`ws_${agent}`, { slug: agent, agentId: agent, kind: "agent" }] as const),
  ]);
  return {
    candidates: {
      agent: BUILT_IN_AGENTS.map((id) => ({ id, name: id })),
      workspace: [...workspaces.keys()].map((id) => ({ id, name: id })),
      memorySystem: ["main-mem", "coordinator-mem", "general-mem"].map((id) => ({ id, name: id })),
      // The orchestration schema seeds the Main list on every instance.
      contactList: [{ id: "list_main", name: "Main" }],
    },
    workspaces,
    projects: [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
    channels: { defaults: { groupPolicy: "allowlist" } },
    providerAccounts: [],
    apiKeys: [{ name: "search-indexer history reader", revokedAt: null }],
    vault: [],
    noteWriters: [],
    skillFolders: new Map(),
    listed: {
      hostedSites: [],
      dynamicTools: [],
      installedHooks: [],
      installedPlugins: [],
      a2aPairings: [],
      webhookEndpoints: [],
      phoneLines: [],
      teamChat: [],
      modelRouting: [],
      providerConnections: [],
      teams: [],
    },
  };
}

/** The stores the check lists by name, besides the candidate lists. */
const LISTED = [
  "hostedSites",
  "dynamicTools",
  "installedHooks",
  "installedPlugins",
  "a2aPairings",
  "webhookEndpoints",
  "phoneLines",
  "teamChat",
  "modelRouting",
  "providerConnections",
  "teams",
] as const;

function sources(world: ReturnType<typeof newTenant>): Partial<FreshCheckSources> {
  return {
    listCandidates: async (type) => world.candidates[type] ?? [],
    workspaceFacts: () => world.workspaces,
    projects: () => world.projects,
    channels: () => world.channels,
    providerAccountIds: async () => world.providerAccounts,
    apiKeys: () => world.apiKeys,
    vaultItems: async () => world.vault,
    noteWriters: () => world.noteWriters,
    skillFolder: (id) => world.skillFolders.get(id) ?? null,
    hostedSites: () => world.listed.hostedSites,
    dynamicTools: async () => world.listed.dynamicTools,
    installedHooks: () => world.listed.installedHooks,
    installedPlugins: () => world.listed.installedPlugins,
    a2aPairings: () => world.listed.a2aPairings,
    webhookEndpoints: () => world.listed.webhookEndpoints,
    phoneLines: () => world.listed.phoneLines,
    teamChat: () => world.listed.teamChat,
    modelRouting: () => world.listed.modelRouting,
    providerConnections: () => world.listed.providerConnections,
    teams: () => world.listed.teams,
  };
}

const at = () => new Date("2026-09-30T12:00:00.000Z");

async function check(world: ReturnType<typeof newTenant>): Promise<FreshCheckResult> {
  return await checkFresh(sources(world), at);
}

function findings(result: FreshCheckResult) {
  return result.fresh ? [] : result.findings;
}

describe("checkFresh", () => {
  it("finds a newly booted tenant fresh", async () => {
    expect(await check(newTenant())).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
  });

  it("finds one chat, and says so with its name", async () => {
    const world = newTenant();
    world.candidates.chat = [{ id: "agent:main:aa:1", name: "Quarterly plan" }];
    expect(findings(await check(world))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Quarterly plan"] },
    ]);
  });

  it("finds an agent beyond the built-in ones, and only that one", async () => {
    const world = newTenant();
    world.candidates.agent = [...(world.candidates.agent ?? []), { id: "eira", name: "Eira" }];
    expect(findings(await check(world))).toEqual([
      { area: { kind: "entity", entityType: "agent" }, count: 1, examples: ["Eira"] },
    ]);
  });

  it("finds a contact list beyond Main", async () => {
    const world = newTenant();
    world.candidates.contactList = [...(world.candidates.contactList ?? []), { id: "clist_1", name: "Guests" }];
    expect(findings(await check(world))).toEqual([
      { area: { kind: "entity", entityType: "contactList" }, count: 1, examples: ["Guests"] },
    ]);
  });

  it("finds a project beyond Default", async () => {
    const world = newTenant();
    world.projects.push({ id: "p2", name: "Launch" });
    expect(findings(await check(world))).toEqual([
      { area: { kind: "entity", entityType: "projects" }, count: 1, examples: ["Launch"] },
    ]);
  });

  it("finds a connected channel account and a provider account", async () => {
    const world = newTenant();
    world.channels = { telegram: { botToken: "t" }, discord: { accounts: { a: {}, b: { enabled: false } } } };
    world.providerAccounts = ["anthropic:default"];
    expect(findings(await check(world))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.channels, store: "channels" },
        count: 3,
        examples: ["telegram (default)", "discord (a)", "discord (b)"],
      },
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.providerAccounts, store: "providerAccounts" },
        count: 1,
        examples: ["anthropic:default"],
      },
    ]);
  });

  it("counts API keys beyond the runtime's own service key, and not revoked ones", async () => {
    const world = newTenant();
    world.apiKeys.push({ name: "Zapier", revokedAt: null }, { name: "old", revokedAt: 1 });
    expect(findings(await check(world))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.apiKeys, store: "apiKeys" },
        count: 1,
        examples: ["Zapier"],
      },
    ]);
  });

  it("finds a vault item the platform does not manage", async () => {
    const world = newTenant();
    world.vault.push({
      title: "Stripe key",
      metadata: { kind: "api-key", title: "Stripe key", tags: [], aliases: [] },
    });
    expect(findings(await check(world))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["Stripe key"],
      },
    ]);
  });

  it("finds what the operator keeps in the databases the restore replaces whole", async () => {
    const world = newTenant();
    world.listed.phoneLines = ["Front desk"];
    world.listed.teamChat = ["thread-1"];
    world.listed.modelRouting = ["rule cheap-first"];
    world.listed.providerConnections = ["local-ollama"];
    expect(findings(await check(world))).toEqual([
      {
        area: { kind: "store", censusKey: "path:state:phone-lines.db", store: "phoneLines" },
        count: 1,
        examples: ["Front desk"],
      },
      {
        area: { kind: "store", censusKey: "path:state:team-chat.db", store: "teamChat" },
        count: 1,
        examples: ["thread-1"],
      },
      {
        area: { kind: "store", censusKey: "path:state:routing.db", store: "modelRouting" },
        count: 1,
        examples: ["rule cheap-first"],
      },
      {
        area: { kind: "store", censusKey: "path:state:providers.db", store: "providerConnections" },
        count: 1,
        examples: ["local-ollama"],
      },
    ]);
  });

  it("counts a vault or a store it cannot read as holding something: not fresh", async () => {
    const world = newTenant();
    const unreadable = async () => {
      throw new Error("vault locked");
    };
    expect(findings(await checkFresh({ ...sources(world), vaultItems: unreadable }, at))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: [UNREADABLE_STORE_EXAMPLE],
      },
    ]);
    const corrupt = () => {
      throw new Error("file is not a database");
    };
    expect(findings(await checkFresh({ ...sources(world), providerConnections: corrupt }, at))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.providerConnections, store: "providerConnections" },
        count: 1,
        examples: [UNREADABLE_STORE_EXAMPLE],
      },
    ]);
  });

  it("keeps at most three examples but counts everything", async () => {
    const world = newTenant();
    world.candidates.job = ["a", "b", "c", "d", "e"].map((id) => ({ id, name: `Job ${id}` }));
    const [finding] = findings(await check(world));
    expect(finding.count).toBe(5);
    expect(finding.examples).toEqual(["Job a", "Job b", "Job c"]);
  });
});

describe("the databases a restore replaces whole", () => {
  function database(schema: string): { db: DatabaseSync; done: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "fresh-db-"));
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "store.db"));
    db.exec(schema);
    return {
      db,
      done: () => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("finds no routing on a new tenant, and every rule, list, default, provider order and ignored model after", () => {
    const { db, done } = database(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      CREATE TABLE routing_lists (id TEXT PRIMARY KEY, label TEXT, models_json TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE routing_rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        when_json TEXT NOT NULL, role TEXT, use_json TEXT NOT NULL);
      CREATE TABLE routing_unavailable (model_key TEXT PRIMARY KEY, reason TEXT NOT NULL, catalog_signature TEXT NOT NULL,
        created_at INTEGER NOT NULL);
      INSERT INTO routing_settings VALUES ('schema_version', '2');
      INSERT INTO routing_unavailable VALUES ('gone/model', 'not_in_catalog', 'sig', 1);
    `);
    try {
      expect(operatorRoutingEntries(db)).toEqual([]);
      db.exec(`
        INSERT INTO routing_rules VALUES ('cheap-first', 0, 1, '[]', NULL, '{}');
        INSERT INTO routing_lists VALUES ('main', 'Main', '[]', 0);
        INSERT INTO routing_settings VALUES ('default', '{"list":"main"}');
        INSERT INTO routing_settings VALUES ('providerOrder', '["anthropic"]');
        INSERT INTO routing_unavailable VALUES ('old/model', 'operator_ignored', 'sig', 1);
      `);
      expect(operatorRoutingEntries(db)).toEqual([
        "rule cheap-first",
        "list Main",
        "the default models",
        "the provider order",
        "ignored old/model",
      ]);
    } finally {
      done();
    }
  });

  it("ignores an empty auto-seeded Default Pool, and detects customized pools and agent_pools bindings", () => {
    const { db, done } = database(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      CREATE TABLE account_pools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        account_order_json TEXT NOT NULL,
        disabled_kinds_json TEXT,
        strategy_json TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE agent_pools (
        agent_id TEXT PRIMARY KEY,
        pool_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO routing_settings VALUES ('schema_version', '2');
      INSERT INTO account_pools VALUES ('default', 'Default Pool', 1, '[]', NULL, '{"kind":"inherit"}', 0, 1, 1);
    `);
    try {
      expect(operatorRoutingEntries(db)).toEqual([]);

      // The one-time pool seed (D-1207) puts a new hosted tenant's plan account in Default: still fresh.
      db.exec(
        `UPDATE account_pools SET account_order_json = '["player-one-provider:plan-trial"]' WHERE id = 'default';`,
      );
      expect(operatorRoutingEntries(db)).toEqual([]);

      db.exec(`
        UPDATE account_pools SET account_order_json = '["anthropic:direct"]' WHERE id = 'default';
        INSERT INTO account_pools VALUES ('studio', 'Studio', 0, '["openai:work"]', NULL, '{"kind":"inherit"}', 1, 2, 2);
        INSERT INTO agent_pools VALUES ('coder', 'studio', 2);
      `);
      expect(operatorRoutingEntries(db)).toEqual(["pool Default Pool", "pool Studio", "agent pool coder"]);
    } finally {
      done();
    }
  });

  it("treats a Default Pool placement override as operator-customized and NULL placement as fresh", () => {
    const { db, done } = database(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      CREATE TABLE account_pools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        account_order_json TEXT NOT NULL,
        disabled_kinds_json TEXT,
        strategy_json TEXT NOT NULL,
        placement TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO routing_settings VALUES ('schema_version', '2');
      INSERT INTO account_pools VALUES ('default', 'Default Pool', 1, '[]', NULL, '{"kind":"inherit"}', NULL, 0, 1, 1);
    `);
    try {
      expect(operatorRoutingEntries(db)).toEqual([]);
      db.exec(`UPDATE account_pools SET placement = 'fill' WHERE id = 'default';`);
      expect(operatorRoutingEntries(db)).toEqual(["pool Default Pool"]);
    } finally {
      done();
    }
  });

  it("treats Default Pool harness sign-in refs or allowed harnesses restrictions as operator-customized and NULL as fresh", () => {
    const { db, done } = database(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      CREATE TABLE account_pools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        account_order_json TEXT NOT NULL,
        disabled_kinds_json TEXT,
        strategy_json TEXT NOT NULL,
        placement TEXT,
        harness_sign_in_refs_json TEXT,
        allowed_harnesses_json TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO routing_settings VALUES ('schema_version', '2');
      INSERT INTO account_pools VALUES ('default', 'Default Pool', 1, '[]', NULL, '{"kind":"inherit"}', NULL, NULL, NULL, 0, 1, 1);
    `);
    try {
      expect(operatorRoutingEntries(db)).toEqual([]);

      // Empty sign-in refs array is still fresh, while a stored sign-in ref marks Default Pool customized.
      db.exec(`UPDATE account_pools SET harness_sign_in_refs_json = '[]' WHERE id = 'default';`);
      expect(operatorRoutingEntries(db)).toEqual([]);

      db.exec(
        `UPDATE account_pools SET harness_sign_in_refs_json = '["google-antigravity:node-1"]' WHERE id = 'default';`,
      );
      expect(operatorRoutingEntries(db)).toEqual(["pool Default Pool"]);

      // Reset sign-in refs, then check allowed_harnesses_json: any non-null value (even empty or invalid) is customized.
      db.exec(
        `UPDATE account_pools SET harness_sign_in_refs_json = NULL, allowed_harnesses_json = '["arc"]' WHERE id = 'default';`,
      );
      expect(operatorRoutingEntries(db)).toEqual(["pool Default Pool"]);

      db.exec(`UPDATE account_pools SET allowed_harnesses_json = '[]' WHERE id = 'default';`);
      expect(operatorRoutingEntries(db)).toEqual(["pool Default Pool"]);

      db.exec(`UPDATE account_pools SET allowed_harnesses_json = NULL WHERE id = 'default';`);
      expect(operatorRoutingEntries(db)).toEqual([]);
    } finally {
      done();
    }
  });

  it("finds the provider connections a person made, never the ones the boot seeded or the plan check wrote", () => {
    const { db, done } = database(`
      CREATE TABLE providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        position INTEGER NOT NULL DEFAULT 0, updated_at INTEGER, updated_by TEXT);
      INSERT INTO providers (id, type, updated_by) VALUES ('anthropic', 'anthropic', 'seed');
      INSERT INTO providers (id, type, updated_by) VALUES ('xai', 'xai', 'migration');
      INSERT INTO providers (id, type, updated_by) VALUES ('legacy', 'openai', NULL);
      INSERT INTO providers (id, type, updated_by) VALUES ('player-one-provider', 'player-one-provider', 'plan-check');
    `);
    try {
      expect(operatorProviderConnections(db)).toEqual([]);
      db.exec(`
        INSERT INTO providers (id, type, updated_by) VALUES ('local-ollama', 'ollama', 'operator');
        INSERT INTO providers (id, type, updated_by) VALUES ('openrouter', 'openrouter', 'connect');
      `);
      expect(operatorProviderConnections(db).toSorted()).toEqual(["local-ollama", "openrouter"]);
    } finally {
      done();
    }
  });

  it("finds the very tree a new Kubernetes tenant boots fresh, every file it creates included", async () => {
    // Built from census-fresh-tree.json, which the boot matrix holds to a real
    // boot: every top-level entry of the state dir, as a file or a folder,
    // including the seven the v0.3.278 tag battery found (a2a, catalog, the
    // boot CPU record, the media-note cut-over, a marker, and in the home the
    // exec approvals and the skill sync's record). The databases are empty
    // files, as SQLite reads a new one.
    const tree = JSON.parse(readFileSync(join(import.meta.dirname, "census-fresh-tree.json"), "utf8")) as {
      state: string[];
      home: string[];
    };
    const state = mkdtempSync(join(tmpdir(), "fresh-tree-"));
    const isFile = (name: string) =>
      /\.(json|db|done)$|\.json\.(bak|good)/.test(name) ||
      name === ".setup-done" ||
      name.startsWith(".player-one-volume-ownership");
    for (const name of tree.state.map((entry) => entry.replaceAll("*", "1"))) {
      if (name.endsWith("-shm") || name.endsWith("-wal")) {
        continue;
      }
      if (isFile(name)) {
        writeFileSync(join(state, name), name.endsWith(".db") ? "" : "{}\n");
      } else {
        mkdirSync(join(state, name), { recursive: true });
      }
    }
    mkdirSync(join(state, "a2a"), { recursive: true });
    writeFileSync(join(state, "a2a", "identity.json"), "{}\n");
    mkdirSync(join(state, "catalog", "models"), { recursive: true });
    writeFileSync(join(state, "catalog", "models", "index.json"), "{}\n");
    expect(tree.state).toEqual(
      expect.arrayContaining([
        "a2a",
        "catalog",
        "boot-cpu-record.json",
        "inbound-media-note-cutover.json",
        "inbound-media-context-cutover.json",
        "inbound-media-voice-cutover.json",
        "system-events-prefix-cutover.json",
      ]),
    );
    expect(tree.home).toEqual(expect.arrayContaining(["exec-approvals.json", "skills-installed.json"]));
    const saved = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = state;
    try {
      // Every store the check reads from files, read from this tree; the rest are the new tenant's.
      const {
        hostedSites: _h,
        dynamicTools: _d,
        installedHooks: _i,
        installedPlugins: _p,
        phoneLines: _l,
        teamChat: _t,
        modelRouting: _m,
        providerConnections: _c,
        ...rest
      } = sources(newTenant());
      expect(await checkFresh(rest, at)).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
      // The check can see this tree: a hosted site in it is found.
      writeFileSync(join(state, "site-mounts.json"), JSON.stringify({ site1: { name: "Shop" } }));
      expect(findings(await checkFresh(rest, at)).map((found) => found.area)).toEqual([
        { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.hostedSites, store: "hostedSites" },
      ]);
    } finally {
      if (saved === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = saved;
      }
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("reads each database from the state dir: none when absent, the operator's when present, not fresh when unreadable", async () => {
    const state = mkdtempSync(join(tmpdir(), "fresh-state-"));
    const saved = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = state;
    try {
      const world = newTenant();
      // Only the four databases are read from disk here.
      const { phoneLines: _p, teamChat: _t, modelRouting: _m, providerConnections: _c, ...rest } = sources(world);
      expect(await checkFresh(rest, at)).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });

      const lines = new DatabaseSync(join(state, "phone-lines.db"));
      lines.exec(`CREATE TABLE phone_lines (line_id TEXT PRIMARY KEY, name TEXT);
        INSERT INTO phone_lines VALUES ('line-1', 'Front desk');`);
      lines.close();
      writeFileSync(join(state, "team-chat.db"), "not a database, just bytes long enough to be read as a header....");
      expect(findings(await checkFresh(rest, at))).toEqual([
        {
          area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.phoneLines, store: "phoneLines" },
          count: 1,
          examples: ["Front desk"],
        },
        {
          area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.teamChat, store: "teamChat" },
          count: 1,
          examples: [UNREADABLE_STORE_EXAMPLE],
        },
      ]);
    } finally {
      if (saved === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = saved;
      }
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("the teams a target already holds", () => {
  it("are read through the teams store: a target with none is fresh, one with a team is not and the finding names it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fresh-teams-"));
    setPlayerOneDbPathForTests(join(dir, "1p.db"));
    try {
      // Every other store is the new tenant's; the teams are read from a real 1p.db.
      const { teams: _teams, ...rest } = sources(newTenant());
      expect(await checkFresh(rest, at)).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
      await insertTeamRecord(
        { id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Legal", summary: "", description: "", members: [] },
        "2026-09-30T11:00:00.000Z",
      );
      expect(findings(await checkFresh(rest, at))).toEqual([
        { area: { kind: "store", censusKey: "table:1p.db:teams", store: "teams" }, count: 1, examples: ["Legal"] },
      ]);
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isBootDefault", () => {
  const facts = new Map<string, WorkspaceFacts>([
    ["ws_a", { slug: "eira", agentId: "main", kind: "agent" }],
    ["ws_b", { slug: "shared", agentId: "main", kind: "project" }],
  ]);

  it("matches an agent's own Workspace by its owning agent, only when it is an agent Workspace", () => {
    expect(isBootDefault("workspace", { id: "ws_a", name: "a" }, facts)).toBe(true);
    expect(isBootDefault("workspace", { id: "ws_b", name: "b" }, facts)).toBe(false);
  });

  it("matches a Memory Space by slug, which is its entity id", () => {
    expect(isBootDefault("memorySystem", { id: "main-mem", name: "Main" }, facts)).toBe(true);
    expect(isBootDefault("memorySystem", { id: "eira-mem", name: "Eira" }, facts)).toBe(false);
  });

  it("matches the Main contact list the schema seeds, and no other list", () => {
    expect(isBootDefault("contactList", { id: "list_main", name: "Main" }, facts)).toBe(true);
    expect(isBootDefault("contactList", { id: "clist_1", name: "Main" }, facts)).toBe(false);
  });
});

describe("the preview's refusal of the instance part", () => {
  const notFresh: FreshCheckResult = {
    fresh: false,
    checkedAt: "2026-09-30T12:00:00.000Z",
    findings: [{ area: { kind: "entity", entityType: "chat" }, count: 12, examples: ["a"] }],
  };

  it("blocks the instance part of an instance in use, but not Import chosen items without it", async () => {
    const blockers = await instancePartBlockers({
      sourceRuntimeVersion: "0.3.200",
      fresh: notFresh,
      runtimeVersion: "0.3.300",
      oldestMigrationRelease: "0.3.100",
    });
    expect(blockers.map((blocker) => blocker.code)).toEqual(["not_fresh"]);
    expect(effectiveBlockers(blockers, true)).toHaveLength(1);
    expect(effectiveBlockers(blockers, false)).toEqual([]);
  });

  it("refuses a newer instance part and one older than the oldest registered migration, by name", async () => {
    const fresh: FreshCheckResult = { fresh: true, checkedAt: "x" };
    const tooNew = await instancePartBlockers({
      sourceRuntimeVersion: "0.3.301",
      fresh,
      runtimeVersion: "0.3.300",
      oldestMigrationRelease: "0.3.100",
    });
    expect(tooNew.map((blocker) => blocker.code)).toEqual(["too_new"]);
    const tooOld = await instancePartBlockers({
      sourceRuntimeVersion: "0.3.99",
      fresh,
      runtimeVersion: "0.3.300",
      oldestMigrationRelease: "0.3.100",
    });
    expect(tooOld.map((blocker) => blocker.code)).toEqual(["too_old"]);
    expect(tooOld[0].detail).toMatchObject({ oldestSupported: "0.3.100", sourceRuntimeVersion: "0.3.99" });
  });

  it("passes an archive this very version made, stamped or not", async () => {
    const fresh: FreshCheckResult = { fresh: true, checkedAt: "x" };
    // `0.0.0` is what a build nothing stamped reports: a dev checkout, the two-instance test.
    for (const version of ["0.0.0", "0.3.277-dev.1790800000.abc1234", "0.3.300"]) {
      const blockers = await instancePartBlockers({
        sourceRuntimeVersion: version,
        fresh,
        runtimeVersion: version,
        oldestMigrationRelease: "0.3.100",
      });
      expect(blockers, version).toEqual([]);
    }
    // An unstamped archive on a stamped instance cannot be placed, and is still refused.
    const unstamped = await instancePartBlockers({
      sourceRuntimeVersion: "0.0.0",
      fresh,
      runtimeVersion: "0.3.300",
      oldestMigrationRelease: "0.3.100",
    });
    expect(unstamped.map((blocker) => blocker.code)).toEqual(["too_old"]);
  });
});

describe("resolveV7Resolution", () => {
  const diff: EntityDiff[] = [
    { type: "agent", id: "a1", name: "A1", action: "collision" },
    { type: "agent", id: "a2", name: "A2", action: "collision" },
    { type: "chat", id: "c1", name: "C1", action: "new" },
    { type: "instance" as EntityType, id: "instance", name: "Instance", action: "new" },
  ];
  const base: ImportResolutionV7 = {
    missingDeps: "abort",
    defaultCollision: "skip",
    collisionExceptions: { "agent:a2": "overwrite" },
    selection: { mode: "all", except: [] },
  };

  it("applies the default collision rule to every collision, with the exceptions", () => {
    const resolved = resolveV7Resolution(base, diff);
    // Every entity gets the default; the planner reads it only where the target holds one.
    expect(resolved.perEntity).toEqual({
      "agent:a1": "skip",
      "agent:a2": "overwrite",
      "chat:c1": "skip",
      [INSTANCE_ENTITY_KEY]: "skip",
    });
    expect(resolved.selectedEntityKeys).toEqual(["agent:a1", "agent:a2", "chat:c1", INSTANCE_ENTITY_KEY]);
  });

  it("refuses a malformed selection with its own code, naming the field", () => {
    expect(() =>
      resolveV7Resolution(
        { ...base, selection: { mode: "everything" } as unknown as ImportResolutionV7["selection"] },
        diff,
      ),
    ).toThrow(
      expect.objectContaining({ code: "invalid_resolution", message: expect.stringContaining("selection.mode") }),
    );
  });

  it("resolves select-all-except on the server, which is how Import chosen items leaves the instance part out", () => {
    const resolved = resolveV7Resolution({ ...base, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } }, diff);
    expect(resolved.selectedEntityKeys).toEqual(["agent:a1", "agent:a2", "chat:c1"]);
  });

  it("takes an explicit selection and refuses a key the archive does not have", () => {
    expect(
      resolveV7Resolution({ ...base, selection: { mode: "some", ids: ["chat:c1"] } }, diff).selectedEntityKeys,
    ).toEqual(["chat:c1"]);
    expect(() => resolveV7Resolution({ ...base, selection: { mode: "some", ids: ["chat:nope"] } }, diff)).toThrow(
      "selected entity not in the archive",
    );
  });

  it("refuses an unknown collision rule", () => {
    expect(() => resolveV7Resolution({ ...base, defaultCollision: "merge" as "skip" }, diff)).toThrow(
      "unsupported collision rule",
    );
  });
});

describe("the stores a full restore replaces that run code or grant access", () => {
  it.each(LISTED)("finds %s of the operator's own and names them", async (store) => {
    const world = newTenant();
    world.listed[store] = ["Customer thing"];
    expect(findings(await check(world))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS[store], store },
        count: 1,
        examples: ["Customer thing"],
      },
    ]);
  });

  it("does not count the platform's own infrastructure key as a connected provider account", () => {
    expect(
      operatorProviderAccountIds({
        "groq:player-one-voice": {
          type: "api_key",
          provider: "groq",
          keyRef: { source: "vault", provider: "player-one", id: "item-1" },
          metadata: { vaultManaged: "managed-infrastructure-groq" },
        },
        "openai:me": { type: "api_key", provider: "openai", key: "k" },
      } as unknown as Parameters<typeof operatorProviderAccountIds>[0]),
    ).toEqual(["openai:me"]);
  });
});

describe("a full restore is decided by the plan, never the selection", () => {
  const manifest = {
    schemaVersion: 7,
    exportId: "exp1",
    scope: { kind: "instance" },
    projects: [],
    memberships: [],
    foldSourceConnections: [],
    globalLinks: [],
    entities: [
      // The archive names the `instance` part as a dependency of a chat.
      {
        type: "chat",
        id: "c1",
        name: "C1",
        path: "chats/c1.json",
        sha256: "x",
        bytes: 1,
        deps: [INSTANCE_ENTITY_KEY],
        partNumber: 1,
      },
      {
        type: "instance",
        id: "instance",
        name: "Instance",
        path: "instance/instance.json",
        sha256: "x",
        bytes: 1,
        deps: [],
        partNumber: 1,
      },
    ],
  } as unknown as MasterManifestV2;
  const diff: EntityDiff[] = [
    { type: "chat", id: "c1", name: "C1", action: "new" },
    { type: "instance" as EntityType, id: "instance", name: "Instance", action: "new" },
  ];

  it("never brings the instance part in through a dependency", () => {
    const plan = buildImportPlan({ manifest, selectedEntityKeys: ["chat:c1"], projectIdMap: {} });
    expect(plan.entities.map((entity) => entity.sourceKey)).toEqual(["chat:c1"]);
    expect(plan.warnings).toEqual([]);
    expect(planAppliesInstance(plan, diff)).toBe(false);
  });

  it("is a full restore when the plan applies the instance part", () => {
    const plan = buildImportPlan({ manifest, selectedEntityKeys: ["chat:c1", INSTANCE_ENTITY_KEY], projectIdMap: {} });
    expect(planAppliesInstance(plan, diff)).toBe(true);
    const skipped: ImportPlan = {
      ...plan,
      entities: plan.entities.map((entity) => ({ ...entity, operation: "skip" as const })),
    };
    expect(planAppliesInstance(skipped, diff)).toBe(false);
  });

  it("treats a manifest too old for a plan as a full restore when the archive holds the part", () => {
    expect(planAppliesInstance(null, diff)).toBe(true);
    expect(planAppliesInstance(null, diff.slice(0, 1))).toBe(false);
  });
});

describe("checkFresh ownTraces (agent full restore into a fresh Arc)", () => {
  const userMeta = (title: string): VaultItemMetadata => ({
    title,
    kind: "secret-text" as const,
    tags: [],
    aliases: [],
  });

  it("exempts only the exact asking chat and recorded unlock Vault item, never subagents, second chats, or other Vault items", async () => {
    const world = newTenant();
    world.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    world.vault = [{ id: "v-unlock-1", title: "Backup unlock code", metadata: userMeta("Backup unlock code") }];

    // Without ownTraces (Backups page), both findings still fail freshness.
    const pageFindings = findings(await checkFresh(sources(world), at));
    expect(pageFindings.map((f) => f.area)).toEqual([
      { kind: "entity", entityType: "chat" },
      { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
    ]);

    // With exact ownTraces (asking chat + recorded unlock Vault item), the Arc is fresh.
    expect(
      await checkFresh(sources(world), at, {
        chatSessionKey: "agent:main:main",
        unlockVaultItemId: "v-unlock-1",
      }),
    ).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });

    // A subagent chat of the asking chat is NOT exempted.
    const withSubagent = newTenant();
    withSubagent.candidates.chat = [
      { id: "agent:main:main", name: "Restore chat" },
      { id: "agent:main:main:subagent:helper-1", name: "Helper" },
    ];
    expect(findings(await checkFresh(sources(withSubagent), at, { chatSessionKey: "agent:main:main" }))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Helper"] },
    ]);

    // A second chat is NOT exempted.
    const withSecondChat = newTenant();
    withSecondChat.candidates.chat = [
      { id: "agent:main:main", name: "Restore chat" },
      { id: "agent:main:aa:other", name: "Other chat" },
    ];
    expect(findings(await checkFresh(sources(withSecondChat), at, { chatSessionKey: "agent:main:main" }))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Other chat"] },
    ]);

    // A second Vault item or a mismatched id is NOT exempted.
    const withTwoVaultItems = newTenant();
    withTwoVaultItems.vault = [
      { id: "v-unlock-1", title: "Backup unlock code", metadata: userMeta("Backup unlock code") },
      { id: "v-other-2", title: "Stripe key", metadata: userMeta("Stripe key") },
    ];
    expect(findings(await checkFresh(sources(withTwoVaultItems), at, { unlockVaultItemId: "v-unlock-1" }))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["Stripe key"],
      },
    ]);
    expect(
      findings(
        await checkFresh(sources(world), at, { chatSessionKey: "agent:main:main", unlockVaultItemId: "v-different" }),
      ),
    ).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["Backup unlock code"],
      },
    ]);

    // An unreadable/locked Vault is NEVER exempted even when unlockVaultItemId is present.
    const lockedVault = await checkFresh(
      {
        ...sources(newTenant()),
        vaultItems: async () => {
          throw new Error("vault locked");
        },
      },
      at,
      { chatSessionKey: "agent:main:main", unlockVaultItemId: "v-unlock-1" },
    );
    expect(findings(lockedVault)).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: [UNREADABLE_STORE_EXAMPLE],
      },
    ]);
  });

  describe("T-1207: old backup codes and the asking chat's own notes", () => {
    const vaultArea = { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" } as const;
    const codeMeta = (title: string, sourceType: string, tag: string): VaultItemMetadata => ({
      title,
      kind: "secret-text",
      tags: [tag],
      aliases: [],
      provenance: { sourceType },
    });

    it("does not count an old backup code, but still counts any other Vault item and the page path", async () => {
      const world = newTenant();
      world.vault = [
        {
          id: "old-export",
          title: "Arc backup unlock code",
          metadata: codeMeta("a", "backup-export", "backup-unlock-code"),
        },
        { id: "old-move", title: "Arc backup move code", metadata: codeMeta("b", "backup-move", "backup-move-code") },
      ];
      expect(await checkFresh(sources(world), at, { chatSessionKey: "agent:main:main" })).toEqual({
        fresh: true,
        checkedAt: "2026-09-30T12:00:00.000Z",
      });
      // The Backups page passes no own traces and stays strict.
      expect(findings(await checkFresh(sources(world), at)).map((f) => f.area)).toEqual([vaultArea]);
      // The sourceType alone, or the tag alone, is not a minted code.
      world.vault.push(
        { id: "forged-1", title: "Looks like a code", metadata: codeMeta("c", "backup-export", "other") },
        { id: "forged-2", title: "Tag only", metadata: codeMeta("d", "user-prompt", "backup-unlock-code") },
        { id: "plain", title: "Stripe key", metadata: userMeta("Stripe key") },
      );
      expect(findings(await checkFresh(sources(world), at, { chatSessionKey: "agent:main:main" }))).toEqual([
        { area: vaultArea, count: 3, examples: ["Looks like a code", "Tag only", "Stripe key"] },
      ]);
    });

    const skillArea = { kind: "entity", entityType: "skill" } as const;
    const ASKING = "agent:main:main";
    const row = (sessionKey: string, sha256: string, writtenAt: number): SkillNoteWriterRow => ({
      skill: "website-builder",
      sessionKey,
      sha256,
      writtenAt,
    });
    function worldWithNote(): ReturnType<typeof newTenant> {
      const world = newTenant();
      world.candidates.skill = [{ id: "website-builder", name: "website-builder" }];
      world.skillFolders.set("website-builder", { files: ["NOTES.md"], notesSha256: "sha-1" });
      return world;
    }
    const run = (world: ReturnType<typeof newTenant>) => checkFresh(sources(world), at, { chatSessionKey: ASKING });

    it("does not count a note only the asking chat saved", async () => {
      const world = worldWithNote();
      world.noteWriters = [row(ASKING, "sha-1", 1)];
      expect(await run(world)).toEqual({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
    });

    it("counts a note another chat saved, one with no stamp, and the note when the page asks", async () => {
      const other = worldWithNote();
      other.noteWriters = [row("agent:main:aa:other", "sha-1", 1)];
      expect(findings(await run(other))).toEqual([{ area: skillArea, count: 1, examples: ["website-builder"] }]);
      const mixed = worldWithNote();
      mixed.noteWriters = [row("agent:main:aa:other", "sha-0", 1), row(ASKING, "sha-1", 2)];
      expect(findings(await run(mixed)).map((f) => f.area)).toEqual([skillArea]);
      const unstamped = worldWithNote();
      expect(findings(await run(unstamped)).map((f) => f.area)).toEqual([skillArea]);
      const stamped = worldWithNote();
      stamped.noteWriters = [row(ASKING, "sha-1", 1)];
      expect(findings(await checkFresh(sources(stamped), at)).map((f) => f.area)).toEqual([skillArea]);
      // A subagent of the asking chat is another session.
      const sub = worldWithNote();
      sub.noteWriters = [row(`${ASKING}:subagent:helper-1`, "sha-1", 1)];
      expect(findings(await run(sub)).map((f) => f.area)).toEqual([skillArea]);
    });

    it("counts a note changed since the stamp, a taint row, a real skill folder and an unreadable table", async () => {
      const edited = worldWithNote();
      edited.noteWriters = [row(ASKING, "sha-0", 1)];
      expect(findings(await run(edited)).map((f) => f.area)).toEqual([skillArea]);
      const tainted = worldWithNote();
      tainted.noteWriters = [row(ASKING, "sha-0", 1), row("", "sha-1", 2)];
      expect(findings(await run(tainted)).map((f) => f.area)).toEqual([skillArea]);
      const realSkill = worldWithNote();
      realSkill.noteWriters = [row(ASKING, "sha-1", 1)];
      realSkill.skillFolders.set("website-builder", { files: ["NOTES.md", "SKILL.md"], notesSha256: "sha-1" });
      expect(findings(await run(realSkill)).map((f) => f.area)).toEqual([skillArea]);
      const unreadable = worldWithNote();
      unreadable.noteWriters = [row(ASKING, "sha-1", 1)];
      const result = await checkFresh(
        {
          ...sources(unreadable),
          noteWriters: () => {
            throw new Error("db locked");
          },
        },
        at,
        { chatSessionKey: ASKING },
      );
      expect(findings(result).map((f) => f.area)).toEqual([skillArea]);
    });
  });

  it("Gate B fresh-after-setup world passes as fresh with ownTraces, stays strict on the Backups page, and flips to not_fresh on each single extra item", async () => {
    const askingKey = "agent:main:webchat:move-chat";
    const providerKeyId = "v-provider-key-1";
    const moveCodeId = "v-move-code-1";
    const unlockCodeId = "v-unlock-code-1";

    const gateBWorld = () => {
      const world = newTenant();
      // Auto-created empty personal Notes workspace from UI connect.
      world.workspaces.set("ws_notes", {
        slug: "notes",
        agentId: null,
        kind: "workspace",
        description: PERSONAL_NOTES_WORKSPACE_DESCRIPTION,
        isManual: false,
        isEmpty: true,
      });
      world.candidates.workspace = [...(world.candidates.workspace ?? []), { id: "ws_notes", name: "Notes" }];
      // Auto-started onboarding chat + the asking chat.
      world.candidates.chat = [
        { id: "agent:main:aa:onboarding", name: "Onboarding" },
        { id: askingKey, name: "Move to new Arc" },
      ];
      // Provider account, connection, and routing created during onboarding.
      world.providerAccounts = ["player-one-provider:default"];
      world.listed.providerConnections = ["player-one-provider"];
      world.listed.modelRouting = ["the default models", "the provider order", "pool Default Pool"];
      // Three Vault items: provider's referenced key + move code + unlock code.
      world.vault = [
        { id: providerKeyId, title: "router live-check key D", metadata: userMeta("provider key") },
        { id: moveCodeId, title: "Move code", metadata: userMeta("move code") },
        { id: unlockCodeId, title: "Unlock code", metadata: userMeta("unlock code") },
      ];
      return world;
    };

    const gateBSources = (world: ReturnType<typeof newTenant>): Partial<FreshCheckSources> => ({
      ...sources(world),
      providerVaultItemIds: async () => new Set([providerKeyId]),
    });

    const ownTraces = {
      chatSessionKey: askingKey,
      unlockVaultItemId: unlockCodeId,
      moveCodeVaultItemId: moveCodeId,
      allowSetupTraces: true,
    };

    // 1. Exact Gate B world passes as fresh on the agent path.
    expect(await checkFresh(gateBSources(gateBWorld()), at, ownTraces)).toEqual({
      fresh: true,
      checkedAt: "2026-09-30T12:00:00.000Z",
    });

    // 2. Without ownTraces (Backups page), the same world stays strict and fails freshness.
    const pageResult = await checkFresh(gateBSources(gateBWorld()), at);
    expect(pageResult.fresh).toBe(false);
    const pageAreas = findings(pageResult).map((f) => (f.area.kind === "entity" ? f.area.entityType : f.area.store));
    expect(pageAreas).toEqual(
      expect.arrayContaining(["chat", "providerAccounts", "vaultItems", "providerConnections", "modelRouting"]),
    );

    // 3. A manual workspace named "Notes" (not auto-created __personal_notes__) STILL refuses.
    const withManualNotes = gateBWorld();
    withManualNotes.workspaces.set("ws_manual_notes", {
      slug: "notes-2",
      agentId: null,
      kind: "workspace",
      description: null,
      isManual: true,
      isEmpty: true,
    });
    withManualNotes.candidates.workspace = [
      ...(withManualNotes.candidates.workspace ?? []),
      { id: "ws_manual_notes", name: "Notes" },
    ];
    expect(findings(await checkFresh(gateBSources(withManualNotes), at, ownTraces))).toEqual([
      { area: { kind: "entity", entityType: "workspace" }, count: 1, examples: ["Notes"] },
    ]);

    // 4. An auto-created __personal_notes__ workspace with one note file (isEmpty: false) STILL refuses.
    const withNonEmptyNotes = gateBWorld();
    withNonEmptyNotes.workspaces.set("ws_notes", {
      slug: "notes",
      agentId: null,
      kind: "workspace",
      description: PERSONAL_NOTES_WORKSPACE_DESCRIPTION,
      isManual: false,
      isEmpty: false,
    });
    expect(findings(await checkFresh(gateBSources(withNonEmptyNotes), at, ownTraces))).toEqual([
      { area: { kind: "entity", entityType: "workspace" }, count: 1, examples: ["Notes"] },
    ]);

    // 5. A child/subagent of onboarding (`agent:main:aa:onboarding:sub`) STILL refuses.
    const withOnboardingSub = gateBWorld();
    withOnboardingSub.candidates.chat = [
      ...(withOnboardingSub.candidates.chat ?? []),
      { id: "agent:main:aa:onboarding:sub", name: "Onboarding helper" },
    ];
    expect(findings(await checkFresh(gateBSources(withOnboardingSub), at, ownTraces))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Onboarding helper"] },
    ]);

    // 6. A second ordinary chat (e.g. Ops' Gate B probe turn) STILL refuses.
    const withSecondChat = gateBWorld();
    withSecondChat.candidates.chat = [
      ...(withSecondChat.candidates.chat ?? []),
      { id: "agent:general:ops-gateb-proof", name: "Ops probe" },
    ];
    expect(findings(await checkFresh(gateBSources(withSecondChat), at, ownTraces))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Ops probe"] },
    ]);

    // 7. An unreferenced extra Vault item STILL refuses.
    const withExtraVault = gateBWorld();
    withExtraVault.vault.push({ id: "v-unreferenced", title: "Personal API key", metadata: userMeta("extra") });
    expect(findings(await checkFresh(gateBSources(withExtraVault), at, ownTraces))).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["Personal API key"],
      },
    ]);

    // 8. Another import's moveCodeVaultItemId does NOT exempt this import's move code item.
    expect(
      findings(
        await checkFresh(gateBSources(gateBWorld()), at, {
          ...ownTraces,
          moveCodeVaultItemId: "v-some-other-import-code",
        }),
      ),
    ).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["Move code"],
      },
    ]);

    // 9. An unreadable providerVaultItemIds reader fails closed and exempts zero provider Vault items.
    const unreadableProviderVault = await checkFresh(
      {
        ...sources(gateBWorld()),
        providerVaultItemIds: async () => {
          throw new Error("auth-profiles unreadable");
        },
      },
      at,
      ownTraces,
    );
    expect(findings(unreadableProviderVault)).toEqual([
      {
        area: { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" },
        count: 1,
        examples: ["router live-check key D"],
      },
    ]);
  });

  it("extracts Vault item IDs only from active (non-revoked, non-deleted) provider profiles and providers.db router management keys", () => {
    const ids = providerVaultItemIdsFromProfiles(
      {
        "openai:default": {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "vault", provider: "player-one", id: "v-active-api" },
        },
        "anthropic:token": {
          type: "token",
          provider: "anthropic",
          tokenRef: { source: "vault", provider: "player-one", id: "v-active-token" },
        },
        "google:oauth": {
          type: "oauth",
          provider: "google",
          expires: Date.now() + 60_000,
          oauthRef: { source: "vault", provider: "player-one", id: "v-active-oauth" },
        },
        "revoked:permanent": {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "vault", provider: "player-one", id: "v-revoked" },
        },
        "revoked:terminal-oauth": {
          type: "oauth",
          provider: "google",
          expires: 0,
          oauthRef: { source: "vault", provider: "player-one", id: "v-terminal-oauth" },
        },
        "env:only": {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
        },
      },
      {
        "revoked:permanent": { disabledReason: "auth_permanent" },
        "revoked:terminal-oauth": {
          oauthRefreshFailure: {
            credentialHash: "abc",
            kind: "terminal",
            attemptCount: 1,
            failedAt: Date.now(),
          },
        },
      },
    );
    expect([...ids].toSorted()).toEqual(["v-active-api", "v-active-oauth", "v-active-token"]);

    // providers.db router management key lookup.
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE providers (id TEXT PRIMARY KEY, meta_json TEXT)");
      db.prepare("INSERT INTO providers (id, meta_json) VALUES (?, ?)").run(
        "openrouter",
        JSON.stringify({ routerPanel: { managementKeyVaultItemId: "v-router-mgmt" } }),
      );
      db.prepare("INSERT INTO providers (id, meta_json) VALUES (?, ?)").run(
        "plain",
        JSON.stringify({ label: "Plain" }),
      );
      expect(providerManagementVaultItemIds(db)).toEqual(["v-router-mgmt"]);
    } finally {
      db.close();
    }
  });

  it("evaluates hasUsableProviderCredentials accurately for vault-ref, inline, missing-vault, and revoked credentials", () => {
    const vaultProfile = {
      "openai:default": {
        type: "api_key" as const,
        provider: "openai",
        keyRef: { source: "vault" as const, provider: "player-one", id: "v-key-1" },
      },
    };
    expect(hasUsableProviderCredentials(vaultProfile, new Set(["v-key-1"]))).toBe(true);
    expect(hasUsableProviderCredentials(vaultProfile, new Set(["v-other"]))).toBe(false);
    expect(hasUsableProviderCredentials(vaultProfile, new Set())).toBe(false);
    expect(
      hasUsableProviderCredentials(vaultProfile, new Set(["v-key-1"]), {
        "openai:default": { disabledReason: "auth_permanent" },
      }),
    ).toBe(false);
    expect(
      hasUsableProviderCredentials(
        { "openai:inline": { type: "api_key", provider: "openai", key: "sk-test-inline" } },
        new Set(),
      ),
    ).toBe(true);
    expect(hasUsableProviderCredentials({}, new Set(["v-key-1"]))).toBe(false);
  });

  it("yields between checks and hoists noteWriters once across many custom skills", async () => {
    const world = newTenant();
    world.candidates.skill = Array.from({ length: 80 }, (_, index) => ({
      id: `custom-skill-${index}`,
      name: `custom-skill-${index}`,
    }));
    const burnMs = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // simulate synchronous disk/SQLite read on a busy host
      }
    };
    let noteWritersCalls = 0;
    const baseSources = sources(world);
    const slowSources: Partial<FreshCheckSources> = {
      ...baseSources,
      noteWriters: () => {
        noteWritersCalls += 1;
        return world.noteWriters;
      },
      hostedSites: () => {
        burnMs(25);
        return [];
      },
      installedHooks: () => {
        burnMs(25);
        return [];
      },
      installedPlugins: () => {
        burnMs(25);
        return [];
      },
      phoneLines: () => {
        burnMs(25);
        return [];
      },
      teamChat: () => {
        burnMs(25);
        return [];
      },
      modelRouting: () => {
        burnMs(25);
        return [];
      },
      providerConnections: () => {
        burnMs(25);
        return [];
      },
      teams: () => {
        burnMs(25);
        return [];
      },
    };
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    try {
      const result = await checkFresh(slowSources, at, { chatSessionKey: "agent:main:aa:asking" });
      expect(result.fresh).toBe(false);
    } finally {
      clearInterval(timer);
    }
    expect(noteWritersCalls).toBe(1);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("checkFresh own Fold environment key (Docker and hosted)", () => {
  const vaultArea = { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems, store: "vaultItems" } as const;
  const providerArea = {
    kind: "store",
    censusKey: FRESH_CHECK_STORE_KEYS.providerAccounts,
    store: "providerAccounts",
  } as const;
  const ENV_KEYS = [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
    "FOLD_URL",
    "FOLD_TOKEN",
    "FOLD_ENDPOINTS",
  ] as const;

  let savedEnv: Record<string, string | undefined>;
  let tmpDirs: string[];

  beforeEach(() => {
    savedEnv = {};
    tmpDirs = [];
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
  });

  afterEach(() => {
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    for (const dir of tmpDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function bootRealFoldVault(foldUrl: string, foldToken: string) {
    const dir = mkdtempSync(join(tmpdir(), "fresh-fold-vault-"));
    tmpDirs.push(dir);
    const configPath = join(dir, "1p.json");
    writeFileSync(configPath, "{}\n", "utf8");
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    process.env.FOLD_URL = foldUrl;
    process.env.FOLD_TOKEN = foldToken;
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: join(dir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "fresh-fold-test-key",
        keys: { "fresh-fold-test-key": Buffer.alloc(32, 13) },
        protection: "memory",
      }),
    });
    const report = await initialiseFoldEndpointCredentials();
    expect(report.imported).toBe(1);
    const service = await getVaultService();
    const items = await service.listItems({
      principalType: "operator",
      principalId: "fresh-fold-test",
      operator: true,
      consumer: "fresh-fold-test",
      purpose: "list seeded Fold credential",
    });
    expect(items).toHaveLength(1);
    // Narrow to fresh-check only: Fold's token is not platform-managed.
    expect(isPlatformManagedVaultItem(items[0].metadata)).toBe(false);
    return items.map((item) => ({
      id: item.id,
      title: item.metadata.title,
      metadata: item.metadata,
      status: item.status,
    }));
  }

  function foldEnvItem(url: string, tokenVar = "FOLD_TOKEN", status: VaultItemStatus = "active", title?: string) {
    const credentialId = foldEndpointCredentialId({ url, source: "process-env", sourceName: tokenVar });
    const resolvedTitle = title ?? `Fold source ${credentialId}`;
    return {
      id: `v-${credentialId}`,
      title: resolvedTitle,
      status,
      metadata: {
        kind: "api-key" as const,
        exposure: "legacy-exposed" as const,
        title: resolvedTitle,
        tags: ["fold", "context-source"],
        aliases: [credentialId],
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${credentialId}`,
          sourceName: credentialId,
          provider: "fold",
          consumers: [`fold-source:${credentialId}`],
        },
      },
    };
  }

  it("treats an untouched Docker install with its own Fold key as fresh on page and agent paths", async () => {
    const dockerUrl = "http://fold:3030";
    const seeded = await bootRealFoldVault(dockerUrl, "fold_11223344_docker_test_token"); // secret-scan-ok: test canary

    const pageWorld = newTenant();
    pageWorld.vault = seeded;
    expect(await checkFresh(sources(pageWorld), at)).toEqual({
      fresh: true,
      checkedAt: "2026-09-30T12:00:00.000Z",
    });

    // Agent path (asking chat only, and Gate B setup traces).
    const agentWorld = newTenant();
    agentWorld.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    agentWorld.vault = seeded;
    expect(await checkFresh(sources(agentWorld), at, { chatSessionKey: "agent:main:main" })).toEqual({
      fresh: true,
      checkedAt: "2026-09-30T12:00:00.000Z",
    });
  });

  it("treats an untouched hosted install with its chart Fold key as fresh on page and agent paths", async () => {
    const hostedUrl = "http://localhost:3030";
    const seeded = await bootRealFoldVault(hostedUrl, "fold_55667788_hosted_test_token"); // secret-scan-ok: test canary

    const pageWorld = newTenant();
    pageWorld.vault = seeded;
    expect(await checkFresh(sources(pageWorld), at)).toEqual({
      fresh: true,
      checkedAt: "2026-09-30T12:00:00.000Z",
    });

    const agentWorld = newTenant();
    agentWorld.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    agentWorld.vault = seeded;
    expect(await checkFresh(sources(agentWorld), at, { chatSessionKey: "agent:main:main" })).toEqual({
      fresh: true,
      checkedAt: "2026-09-30T12:00:00.000Z",
    });
  });

  it("still counts another Fold key, a config key, an extra Vault item, or an account on both paths", async () => {
    const dockerUrl = "http://fold:3030";
    process.env.FOLD_URL = dockerUrl;
    process.env.FOLD_TOKEN = "fold_aabbccdd_own_token"; // secret-scan-ok: test canary
    const ownFold = foldEnvItem(dockerUrl);

    const otherFoldUrl = foldEnvItem("https://other-fold.example.test");
    const extraEndpointVar = foldEnvItem(dockerUrl, "EXTRA_FOLD_TOKEN");
    const configCredId = foldEndpointCredentialId({ url: dockerUrl, source: "config", sourceName: "fold.token" });
    const configFold = {
      id: "v-config-fold",
      title: `Fold source ${configCredId}`,
      metadata: {
        kind: "api-key" as const,
        title: `Fold source ${configCredId}`,
        tags: ["fold", "context-source"],
        aliases: [configCredId],
        provenance: {
          sourceType: "fold-source",
          sourceId: `fold-source:${configCredId}`,
          sourceName: configCredId,
          provider: "fold",
        },
      },
    };
    // A person-entered key wearing the exact same title as the gateway's own Fold item is NEVER exempt.
    const sameTitleUserKey = {
      id: "v-user-fold",
      title: ownFold.title,
      metadata: {
        kind: "api-key" as const,
        title: ownFold.title,
        tags: ["fold", "context-source"],
        aliases: [],
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:other-fold",
        },
      },
    };
    const unrelatedVaultItem = {
      id: "v-stripe",
      title: "Stripe key",
      metadata: { kind: "api-key" as const, title: "Stripe key", tags: [], aliases: [] },
    };

    const agentTraces = { chatSessionKey: "agent:main:main" };
    const agentSetupTraces = { chatSessionKey: "agent:main:main", allowSetupTraces: true };

    // 1. Person's key for another Fold (different URL, FOLD_ENDPOINTS var, config key, or user-entered key).
    for (const extra of [otherFoldUrl, extraEndpointVar, configFold, sameTitleUserKey]) {
      const pageWorld = newTenant();
      pageWorld.vault = [ownFold, extra];
      expect(findings(await checkFresh(sources(pageWorld), at))).toEqual([
        { area: vaultArea, count: 1, examples: [extra.title] },
      ]);

      const agentWorld = newTenant();
      agentWorld.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
      agentWorld.vault = [ownFold, extra];
      expect(findings(await checkFresh(sources(agentWorld), at, agentTraces))).toEqual([
        { area: vaultArea, count: 1, examples: [extra.title] },
      ]);
      expect(findings(await checkFresh(sources(agentWorld), at, agentSetupTraces))).toEqual([
        { area: vaultArea, count: 1, examples: [extra.title] },
      ]);
    }

    // 2. One more Vault item alongside Fold's own key.
    const pageExtra = newTenant();
    pageExtra.vault = [ownFold, unrelatedVaultItem];
    expect(findings(await checkFresh(sources(pageExtra), at))).toEqual([
      { area: vaultArea, count: 1, examples: ["Stripe key"] },
    ]);

    const agentExtra = newTenant();
    agentExtra.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    agentExtra.vault = [ownFold, unrelatedVaultItem];
    expect(findings(await checkFresh(sources(agentExtra), at, agentTraces))).toEqual([
      { area: vaultArea, count: 1, examples: ["Stripe key"] },
    ]);
    expect(findings(await checkFresh(sources(agentExtra), at, agentSetupTraces))).toEqual([
      { area: vaultArea, count: 1, examples: ["Stripe key"] },
    ]);

    // 3. Connected provider account alongside Fold's own key stays refused as today.
    const pageAccount = newTenant();
    pageAccount.vault = [ownFold];
    pageAccount.providerAccounts = ["openai:default"];
    expect(findings(await checkFresh(sources(pageAccount), at))).toEqual([
      { area: providerArea, count: 1, examples: ["openai:default"] },
    ]);

    const agentAccount = newTenant();
    agentAccount.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    agentAccount.vault = [ownFold];
    agentAccount.providerAccounts = ["openai:default"];
    expect(findings(await checkFresh(sources(agentAccount), at, agentTraces))).toEqual([
      { area: providerArea, count: 1, examples: ["openai:default"] },
    ]);
  });

  it("exempts nothing when this install's Fold address or FOLD_TOKEN cannot be worked out", async () => {
    const ownFold = foldEnvItem("http://fold:3030");
    const world = newTenant();
    world.vault = [ownFold];

    // Neither set.
    expect(ownInstallFoldCredentialId({})).toBeNull();
    expect(findings(await checkFresh(sources(world), at))).toEqual([
      { area: vaultArea, count: 1, examples: [ownFold.title] },
    ]);

    // URL only (no FOLD_TOKEN).
    process.env.FOLD_URL = "http://fold:3030";
    delete process.env.FOLD_TOKEN;
    expect(ownInstallFoldCredentialId()).toBeNull();
    expect(findings(await checkFresh(sources(world), at))).toEqual([
      { area: vaultArea, count: 1, examples: [ownFold.title] },
    ]);

    // Token only (no FOLD_URL).
    delete process.env.FOLD_URL;
    process.env.FOLD_TOKEN = "fold_11223344_only_token"; // secret-scan-ok: test canary
    expect(ownInstallFoldCredentialId()).toBeNull();
    expect(findings(await checkFresh(sources(world), at))).toEqual([
      { area: vaultArea, count: 1, examples: [ownFold.title] },
    ]);

    // Slash-only URL fails closed.
    process.env.FOLD_URL = "///";
    expect(ownInstallFoldCredentialId()).toBeNull();
    expect(findings(await checkFresh(sources(world), at))).toEqual([
      { area: vaultArea, count: 1, examples: [ownFold.title] },
    ]);

    // Throwing reader fails closed.
    process.env.FOLD_URL = "http://fold:3030";
    const result = await checkFresh(
      {
        ...sources(world),
        ownFoldCredentialId: () => {
          throw new Error("env unreadable");
        },
      },
      at,
    );
    expect(findings(result)).toEqual([{ area: vaultArea, count: 1, examples: [ownFold.title] }]);

    // Secondary unrelated provenance source on an item disqualifies exemption.
    const credId = ownInstallFoldCredentialId();
    expect(credId).not.toBeNull();
    expect(
      isOwnInstallFoldVaultItem(
        {
          ...ownFold.metadata,
          provenance: {
            ...ownFold.metadata.provenance,
            sources: [{ sourceType: "user-prompt", sourceId: "user-prompt:extra" }],
          },
        },
        credId,
      ),
    ).toBe(false);
  });

  it("exempts nothing when the own Fold item is switched off or when more than one carries that provenance", async () => {
    const dockerUrl = "http://fold:3030";
    const seeded = await bootRealFoldVault(dockerUrl, "fold_11223344_docker_test_token"); // secret-scan-ok: test canary

    // 1. Switched off (disabled) in the real Vault -> NOT exempt on either path.
    const service = await getVaultService();
    await service.setItemEnabled(
      {
        principalType: "operator",
        principalId: "fresh-fold-test",
        operator: true,
        consumer: "fresh-fold-test",
        purpose: "disable own Fold item for test",
      },
      seeded[0].id,
      false,
    );
    const disabledItems = (
      await service.listItems({
        principalType: "operator",
        principalId: "fresh-fold-test",
        operator: true,
        consumer: "fresh-fold-test",
        purpose: "list disabled Fold item",
      })
    ).map((item) => ({ id: item.id, title: item.metadata.title, metadata: item.metadata, status: item.status }));
    expect(disabledItems[0].status).toBe("disabled");

    const disabledPage = newTenant();
    disabledPage.vault = disabledItems;
    expect(findings(await checkFresh(sources(disabledPage), at))).toEqual([
      { area: vaultArea, count: 1, examples: [disabledItems[0].title] },
    ]);

    const disabledAgent = newTenant();
    disabledAgent.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    disabledAgent.vault = disabledItems;
    expect(findings(await checkFresh(sources(disabledAgent), at, { chatSessionKey: "agent:main:main" }))).toEqual([
      { area: vaultArea, count: 1, examples: [disabledItems[0].title] },
    ]);

    // 2. Unknown/missing status fails closed (not exempt).
    const noStatus = { ...foldEnvItem(dockerUrl), status: undefined };
    const noStatusWorld = newTenant();
    noStatusWorld.vault = [noStatus];
    expect(findings(await checkFresh(sources(noStatusWorld), at))).toEqual([
      { area: vaultArea, count: 1, examples: [noStatus.title] },
    ]);

    // 3. Two active own-Fold items -> NEITHER is exempt; both are named.
    const first = { ...foldEnvItem(dockerUrl, "FOLD_TOKEN", "active", "Fold source first"), id: "v-fold-1" };
    const second = { ...foldEnvItem(dockerUrl, "FOLD_TOKEN", "active", "Fold source second"), id: "v-fold-2" };
    const twoActivePage = newTenant();
    twoActivePage.vault = [first, second];
    expect(findings(await checkFresh(sources(twoActivePage), at))).toEqual([
      { area: vaultArea, count: 2, examples: ["Fold source first", "Fold source second"] },
    ]);

    const twoActiveAgent = newTenant();
    twoActiveAgent.candidates.chat = [{ id: "agent:main:main", name: "Restore chat" }];
    twoActiveAgent.vault = [first, second];
    expect(findings(await checkFresh(sources(twoActiveAgent), at, { chatSessionKey: "agent:main:main" }))).toEqual([
      { area: vaultArea, count: 2, examples: ["Fold source first", "Fold source second"] },
    ]);

    // 4. One active + one disabled with the same provenance -> still two items, so NEITHER is exempt.
    const secondDisabled = {
      ...foldEnvItem(dockerUrl, "FOLD_TOKEN", "disabled", "Fold source disabled copy"),
      id: "v-fold-3",
    };
    const mixedTwo = newTenant();
    mixedTwo.vault = [first, secondDisabled];
    expect(findings(await checkFresh(sources(mixedTwo), at))).toEqual([
      { area: vaultArea, count: 2, examples: ["Fold source first", "Fold source disabled copy"] },
    ]);
  });
});
