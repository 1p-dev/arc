/**
 * The one-time clean-up of routing entries whose provider the operator removed (removed-provider-rows-sweep.ts), on
 * real stores in a temp home: routing.db and providers.db through their own schema, the canonical auth-profiles.json
 * and 1p.json as files. It deletes for good, so most cases here are about what it keeps.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { readHarnessSessionCandidates } from "../../gateway/harness-pool/session-profile.js";
import { captureEnv } from "../../test-utils/env.js";
import { AUTH_PROFILE_FILENAME, AUTH_STORE_ARC_FORMAT } from "../auth-profiles/constants.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import type { StoreHealPathOutcome } from "../auth-profiles/store-heal.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { closeProvidersStore, deleteProvider, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { writeMigratedModelRefs, writeMigratedProfiles } from "./migration-redirects.js";
import { recordRemovedAccounts } from "./removed-accounts.js";
import {
  REMOVED_PROVIDER_ROWS_SWEEP_EVENT,
  REMOVED_PROVIDER_ROWS_SWEEP_MARKER,
  sweepRemovedProviderRowsAtBoot,
} from "./removed-provider-rows-sweep.js";
import { flushRouterCaches, resolveRoute } from "./router.js";
import {
  activateRoute,
  closeRoutingStore,
  flagModelUnavailable,
  readRoutingTable,
  readUnavailableModels,
  runRoutingDbWrite,
  setModelNotRoutable,
  setRoutingDbPathForTests,
  setSessionRoute,
  sweepStoredChainEntriesOnce,
  writeRoutingTable,
} from "./store.js";

const logged = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
vi.mock("../../logging/subsystem.js", () => {
  const logger: Record<string, unknown> = {
    info: (line: string) => logged.info.push(String(line)),
    warn: (line: string) => logged.warn.push(String(line)),
    debug: () => {},
    error: () => {},
    trace: () => {},
    fatal: () => {},
    isEnabled: () => false,
  };
  logger.child = () => logger;
  return { createSubsystemLogger: () => logger };
});

/** What the host's Codex CLI is signed in to: none unless a test says so (the external CLI sync reads it). */
const hostCli = vi.hoisted(() => ({ codex: null as Record<string, unknown> | null }));
vi.mock("../cli-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli-credentials.js")>()),
  readCodexCliCredentialsCached: () => hostCli.codex,
  readMiniMaxCliCredentialsCached: () => null,
}));

const ENV_KEYS = [
  "HOME",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
];

const CLEAN: StoreHealPathOutcome[] = [{ status: "clean" }, { status: "absent" }];

let envSnapshot: ReturnType<typeof captureEnv>;
let root = "";
let configHome = "";
let authPath = "";
let configPath = "";

type AuthFile = {
  arcFormat?: number;
  profiles: Record<string, Record<string, unknown>>;
  externalCliRemoved?: Record<string, Record<string, unknown>>;
};

function writeAuth(store: AuthFile): void {
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(authPath, JSON.stringify({ version: 1, ...store }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function writeConfig(config: unknown): void {
  fs.writeFileSync(configPath, typeof config === "string" ? config : JSON.stringify(config), "utf8");
  clearConfigCache();
}

function tombstone(at = Date.now() - 86_400_000): Record<string, unknown> {
  return { removedAt: at };
}

/** Rules, a default and a list on connected providers, plus a fixture provider's own rule. */
function writeTable(extra?: {
  default?: ModelRoutingConfig["default"];
  rules?: ModelRoutingConfig["rules"];
  lists?: ModelRoutingConfig["lists"];
}) {
  const table: ModelRoutingConfig = {
    default: extra?.default ?? { models: ["anthropic/claude-sonnet-fake"] },
    lists: {
      coding: { models: ["kimi/kimi-fake", "openai-codex/gpt-fake-codex"] },
      ...extra?.lists,
    },
    rules: [
      {
        id: "rule-chat",
        when: [{ provider: "agent", value: "main" }],
        use: { models: ["anthropic/claude-opus-fake", "kimi/kimi-fake"] },
      },
      { id: "rule-code", when: [{ provider: "agent", value: "coder" }], use: { list: "coding" } },
      {
        id: "rule-fake-agent",
        when: [{ provider: "agent", value: "fake-1" }],
        use: { models: ["player-one-dev-fake/echo"] },
      },
      ...(extra?.rules ?? []),
    ],
  } as ModelRoutingConfig;
  writeRoutingTable(table);
}

/** Settings rows beside the table: none of them may change. */
async function seedSettings(): Promise<void> {
  await runRoutingDbWrite((db) => {
    const put = db.prepare(`INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)`);
    put.run("migratedFrom", JSON.stringify("agents.defaults.model"));
    put.run("kindSeed:judgement", JSON.stringify("anthropic/claude-haiku-fake"));
    put.run("harnessPool:claude", JSON.stringify({ accounts: ["anthropic:default"] }));
    put.run("virtualAccountMigrationV1", JSON.stringify({ at: 1, version: 1 }));
    put.run("virtualAccountSavedChoicesV1", JSON.stringify({ at: 1, version: 2 }));
  });
}

async function settingsRows(): Promise<Record<string, string>> {
  const rows = await runRoutingDbWrite(
    (db) =>
      db.prepare(`SELECT key, value_json FROM routing_settings`).all() as Array<{ key: string; value_json: string }>,
  );
  return Object.fromEntries((rows ?? []).map((row) => [row.key, row.value_json]));
}

async function marker(): Promise<unknown> {
  const raw = (await settingsRows())[REMOVED_PROVIDER_ROWS_SWEEP_MARKER];
  return raw === undefined ? undefined : JSON.parse(raw);
}

/** Every provider the table names has an account; earlier removals left tombstones. */
function authFile(over?: Partial<AuthFile>): AuthFile {
  return {
    arcFormat: AUTH_STORE_ARC_FORMAT,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "fake-key-1" },
      "openai-codex:work": { type: "api_key", provider: "openai-codex", key: "fake-key-2" },
      "kimi:default": { type: "api_key", provider: "kimi", key: "fake-key-3" },
      ...over?.profiles,
    },
    externalCliRemoved: {
      "anthropic:fake-old": tombstone(),
      "openai-codex:default": tombstone(),
      "fal:default": tombstone(),
      "xtest:default": tombstone(),
      ...over?.externalCliRemoved,
    },
    ...(over && "arcFormat" in over ? { arcFormat: over.arcFormat } : {}),
  };
}

beforeEach(async () => {
  envSnapshot = captureEnv(ENV_KEYS);
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stale-provider-rows-"));
  configHome = path.join(root, ".1p");
  const agentDir = path.join(configHome, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  authPath = path.join(agentDir, AUTH_PROFILE_FILENAME);
  configPath = path.join(configHome, "1p.json");
  process.env.HOME = root;
  process.env.PLAYER_ONE_HOME = root;
  process.env.PLAYER_ONE_STATE_DIR = configHome;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  recheckAuthSingleStoreEnabled();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(configHome, "providers.db"));
  setRoutingDbPathForTests(path.join(configHome, "routing.db"));
  writeConfig({ models: { providers: { "player-one-dev-fake": { baseUrl: "http://127.0.0.1:9", models: [] } } } });
  for (const id of ["anthropic", "openai-codex", "kimi"]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  writeTable();
  await seedSettings();
  logged.info.length = 0;
  logged.warn.length = 0;
  hostCli.codex = null;
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  clearConfigCache();
  envSnapshot.restore();
  recheckAuthSingleStoreEnabled();
  fs.rmSync(root, { recursive: true, force: true });
});

const agentIs = (value: string) => [{ provider: "agent", value }];

/** A removed provider: tombstoned, no account, no providers.db row, no config entry, named behind connected ones. */
function withRemovedMistral(): void {
  writeTable({
    default: { models: ["anthropic/claude-sonnet-fake", "mistral/mistral-large-fake"] },
    rules: [
      {
        id: "rule-mistral",
        when: agentIs("writer"),
        use: {
          models: [
            "anthropic/claude-opus-fake",
            "mistral/mistral-large-fake",
            "kimi/kimi-fake",
            "mistral/mistral-small-fake@mistral:default",
          ],
        },
      },
    ],
    lists: { drafts: { models: ["kimi/kimi-fake", "mistral/mistral-small-fake[high]"] } },
  });
  writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
}

/** Who answers this agent's turn, and whether the turn stops for a removed account. */
function answerFor(agentId: string) {
  flushRouterCaches();
  const route = resolveRoute({ cfg: {}, context: { agentId } });
  return {
    source: route.source,
    primary: route.primary,
    fallbacks: route.fallbacks,
    autoPick: route.autoPick?.models,
    stopped: route.source === "none" ? route.removedAccountRefused : undefined,
  };
}

describe("the one-time clean-up of removed providers' entries", () => {
  it("removes nothing where every provider the table names is connected, and marks itself done", async () => {
    writeAuth(authFile());
    const tableBefore = readRoutingTable();
    const settingsBefore = await settingsRows();

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome).toEqual({ status: "done", providers: ["fal", "xtest"], removals: [], flagsCleared: [] });
    expect(readRoutingTable()).toEqual(tableBefore);
    const settingsAfter = await settingsRows();
    delete settingsAfter[REMOVED_PROVIDER_ROWS_SWEEP_MARKER];
    expect(settingsAfter).toEqual(settingsBefore);
    expect(await marker()).toMatchObject({ rowsRemoved: 0, providers: ["fal", "xtest"] });
    expect(logged.info).toContain(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-plan providers=fal,xtest rows=0`);
  });

  it("removes a removed provider's later entries from the default, rules and lists, logs each, and keeps the rest", async () => {
    withRemovedMistral();
    flagModelUnavailable({ modelKey: "mistral/mistral-large-fake", reason: "not_in_catalog", catalogSignature: "s" });
    flagModelUnavailable({ modelKey: "kimi/kimi-fake", reason: "not_in_catalog", catalogSignature: "s" });

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome.status).toBe("done");
    const removals = outcome.status === "done" ? outcome.removals : [];
    expect(removals).toEqual(
      expect.arrayContaining([
        { where: "default", entry: "mistral/mistral-large-fake" },
        { where: "rule:rule-mistral", entry: "mistral/mistral-large-fake" },
        { where: "rule:rule-mistral", entry: "mistral/mistral-small-fake@mistral:default" },
        { where: "list:drafts", entry: "mistral/mistral-small-fake[high]" },
      ]),
    );
    expect(removals).toHaveLength(4);
    const table = readRoutingTable();
    expect(table.default).toEqual({ models: ["anthropic/claude-sonnet-fake"] });
    expect(table.rules?.find((rule) => rule.id === "rule-mistral")?.use).toEqual({
      models: ["anthropic/claude-opus-fake", "kimi/kimi-fake"],
    });
    expect(table.lists?.drafts?.models).toEqual(["kimi/kimi-fake"]);
    expect(table.lists?.coding?.models).toEqual(["kimi/kimi-fake", "openai-codex/gpt-fake-codex"]);
    expect(table.rules?.find((rule) => rule.id === "rule-fake-agent")?.use).toEqual({
      models: ["player-one-dev-fake/echo"],
    });
    // The dry-run count first, then one line per entry, then the outcome.
    const lines = logged.info.filter((line) => line.startsWith(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}`));
    expect(lines[0]).toBe(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-plan providers=fal,mistral,xtest rows=4`);
    expect(lines.filter((line) => line.includes("-removed "))).toHaveLength(4);
    expect(lines).toContain(
      `evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-removed where=list:drafts entry=mistral/mistral-small-fake[high]`,
    );
    expect(lines.at(-1)).toBe(
      `evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-done providers=fal,mistral,xtest rows=4 flagsCleared=1`,
    );
    expect(readUnavailableModels().map((row) => row.modelKey)).toEqual(["kimi/kimi-fake"]);
    expect(await marker()).toMatchObject({ rowsRemoved: 4, providers: ["fal", "mistral", "xtest"] });
  });

  it("runs once: a later boot changes nothing, even with a new entry of the same provider", async () => {
    withRemovedMistral();
    await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });
    const firstMarker = await marker();
    const later = { models: ["anthropic/claude-sonnet-fake", "mistral/mistral-large-fake"] };
    writeRoutingTable({ ...readRoutingTable(), default: later });

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toEqual({ status: "already_done" });
    expect(readRoutingTable().default).toEqual(later);
    expect(await marker()).toEqual(firstMarker);
  });

  it("keeps a provider whose tombstone outlived an account added again under the same id", async () => {
    const models = ["anthropic/claude-opus-fake", "xai/grok-fake"];
    writeTable({ rules: [{ id: "rule-xai", when: agentIs("x"), use: { models } }] });
    writeAuth(
      authFile({
        profiles: { "xai:default": { type: "api_key", provider: "xai", key: "fake-5" } },
        externalCliRemoved: { "xai:default": tombstone() },
      }),
    );

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done", removals: [] });
    expect(readRoutingTable().rules?.find((rule) => rule.id === "rule-xai")?.use).toEqual({ models });
  });

  it("keeps a provider the host CLI's login brings back in memory, as compile sees it", async () => {
    // On disk: the operator removed the Codex account, none is left, and nothing else names openai-codex. A different
    // account signed in to the host's Codex CLI lifts the tombstone in memory, so compile routes openai-codex today.
    deleteProvider("openai-codex");
    const auth = authFile({
      externalCliRemoved: { "openai-codex:default": { accountId: "acct-old", removedAt: 1 } },
    });
    delete auth.profiles["openai-codex:work"];
    writeAuth(auth);
    hostCli.codex = {
      type: "oauth",
      provider: "openai-codex",
      access: "fake-access",
      refresh: "fake-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-new",
    };
    const before = readRoutingTable();

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome).toMatchObject({ status: "done", removals: [] });
    expect(outcome.status === "done" ? outcome.providers : undefined).not.toContain("openai-codex");
    expect(readRoutingTable()).toEqual(before);
  });

  it("removes them when the host CLI holds the same account the operator removed", async () => {
    deleteProvider("openai-codex");
    const auth = authFile({
      externalCliRemoved: { "openai-codex:default": { accountId: "acct-old", removedAt: 1 } },
    });
    delete auth.profiles["openai-codex:work"];
    writeAuth(auth);
    hostCli.codex = {
      type: "oauth",
      provider: "openai-codex",
      access: "fake-access",
      refresh: "fake-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-old",
    };

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome.status === "done" ? outcome.removals : undefined).toEqual([
      { where: "list:coding", entry: "openai-codex/gpt-fake-codex" },
    ]);
  });

  it("keeps a provider the operator switched off (a providers.db row) and one 1p.json still configures", async () => {
    withRemovedMistral();
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone(), "groq:default": tombstone() } }));
    upsertProvider({ id: "mistral", type: "mistral", enabled: false, discovery: false }, "operator");
    const table = readRoutingTable();
    writeRoutingTable({
      ...table,
      rules: [
        ...(table.rules ?? []),
        { id: "rule-groq", when: agentIs("g"), use: { models: ["kimi/kimi-fake", "groq/llama-fake"] } },
      ],
    } as ModelRoutingConfig);
    writeConfig({ models: { providers: { groq: { baseUrl: "https://groq.example.test", models: [] } } } });
    const before = readRoutingTable();

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome).toMatchObject({ status: "done", removals: [] });
    expect(readRoutingTable()).toEqual(before);
  });

  it("keeps fixture and Player One plan providers, whatever their tombstones say", async () => {
    writeTable({
      rules: [
        {
          id: "rule-plans",
          when: agentIs("p"),
          use: {
            models: [
              "kimi/kimi-fake",
              "player-one-provider/player-one-ai",
              "player-one-trial/player-one-ai",
              "player-one-test-harness/m",
            ],
          },
        },
      ],
    });
    writeConfig({});
    writeAuth(
      authFile({
        externalCliRemoved: {
          "player-one-provider:plan-fake": tombstone(),
          "player-one-trial:plan-fake": tombstone(),
          "player-one-dev-fake:default": tombstone(),
          "player-one-test-harness:default": tombstone(),
        },
      }),
    );
    const before = readRoutingTable();

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome).toMatchObject({ status: "done", removals: [], providers: ["fal", "xtest"] });
    expect(readRoutingTable()).toEqual(before);
  });

  it("keeps an entry a migration redirect still names, by model ref or by account", async () => {
    withRemovedMistral();
    writeMigratedModelRefs({ "Mistral/mistral-large-fake": "anthropic/claude-opus-fake@anthropic:default" });
    writeMigratedProfiles({ "mistral:default": "anthropic:default" });

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome.status === "done" ? outcome.removals : undefined).toEqual([
      { where: "list:drafts", entry: "mistral/mistral-small-fake[high]" },
    ]);
    expect(readRoutingTable().default).toEqual({
      models: ["anthropic/claude-sonnet-fake", "mistral/mistral-large-fake"],
    });
  });

  it("keeps every entry of a provider with a removal record, so a chain on the removed account still stops", async () => {
    writeTable({
      rules: [
        {
          id: "rule-stops",
          when: agentIs("writer"),
          use: { models: ["mistral/mistral-small-fake@mistral:default", "anthropic/claude-opus-fake"] },
        },
        {
          id: "rule-later",
          when: agentIs("reviewer"),
          use: {
            models: [
              "anthropic/claude-opus-fake",
              "mistral/mistral-small-fake@mistral:default[high]",
              "mistral/mistral-large-fake",
            ],
          },
        },
      ],
    });
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
    recordRemovedAccounts(["mistral:default"], "operator");
    const before = readRoutingTable();
    expect(answerFor("writer")).toMatchObject({ source: "none", stopped: true });

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done", removals: [] });
    expect(readRoutingTable()).toEqual(before);
    expect(answerFor("writer")).toMatchObject({ source: "none", stopped: true });
  });

  it("leaves a chat's own route alone, whatever it names", async () => {
    withRemovedMistral();
    const own = { models: ["anthropic/claude-opus-fake", "mistral/mistral-small-fake@mistral:default"] };
    await setSessionRoute("agent:writer:chat-1", own);

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done" });
    const rows = await runRoutingDbWrite((db) => db.prepare(`SELECT * FROM routing_sessions`).all());
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).toContain("mistral:default");
  });

  it("keeps a chain's first entry and an Auto pick's whole list, so every agent gets the same answer as before", async () => {
    const blocked = "anthropic/claude-opus-fake";
    writeTable({
      default: { auto: true, models: ["mistral/mistral-large-fake", "mistral/mistral-small-fake"] },
      rules: [
        { id: "rule-alone", when: agentIs("alone"), use: { models: ["mistral/mistral-large-fake"] } },
        {
          id: "rule-auto",
          when: agentIs("auto"),
          use: { auto: true, models: ["kimi/kimi-refused", "mistral/mistral-large-fake"] },
        },
        {
          id: "rule-blocked-next",
          when: agentIs("blocked-next"),
          use: { models: ["mistral/mistral-large-fake", blocked, "kimi/kimi-fake", "mistral/mistral-small-fake"] },
        },
      ],
    });
    setModelNotRoutable(blocked, true);
    flagModelUnavailable({ modelKey: "kimi/kimi-refused", reason: "model_not_found", catalogSignature: "s" });
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
    const agents = ["alone", "auto", "blocked-next", "someone-else"];
    const before = agents.map(answerFor);
    // Its only other model is refused, so without this entry the pick would have no limit.
    expect(answerFor("auto").autoPick).toEqual(["mistral/mistral-large-fake"]);

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome.status === "done" ? outcome.removals : []).toEqual([
      { where: "rule:rule-blocked-next", entry: "mistral/mistral-small-fake" },
    ]);
    const table = readRoutingTable();
    expect(table.default).toEqual({
      auto: true,
      models: ["mistral/mistral-large-fake", "mistral/mistral-small-fake"],
    });
    expect((table.rules ?? []).slice(-3).map((rule) => rule.use)).toEqual([
      { models: ["mistral/mistral-large-fake"] },
      { auto: true, models: ["kimi/kimi-refused", "mistral/mistral-large-fake"] },
      { models: ["mistral/mistral-large-fake", blocked, "kimi/kimi-fake"] },
    ]);
    expect(agents.map(answerFor)).toEqual(before);
    expect(answerFor("blocked-next").primary).toEqual({ provider: "kimi", model: "kimi-fake" });
  });

  it("keeps every entry of a chain that names a harness, and an entry on a router's account", async () => {
    writeTable({
      rules: [
        {
          id: "rule-harness",
          when: agentIs("coder-2"),
          use: { models: ["anthropic/claude-opus-fake[harness=claude]", "mistral/mistral-large-fake"] },
        },
        {
          id: "rule-router-account",
          when: agentIs("writer"),
          use: { models: ["anthropic/claude-opus-fake", "mistral/mistral-large-fake@mistral:via:router:a1"] },
        },
      ],
    });
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
    const before = readRoutingTable();

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done", removals: [] });
    expect(readRoutingTable()).toEqual(before);
  });

  it.each([
    ["names no provider", "opus"],
    ["has a bracket no reader accepts", "anthropic/claude-opus-fake[nonsense]"],
  ])("keeps a harness's models as they were when the first entry %s", async (_case, first) => {
    const models = [first, "mistral/mistral-large-fake"];
    writeTable({
      lists: { "my-profile": { models } },
      rules: [{ id: "rule-claude", when: [{ provider: "scope", value: "harness:claude" }], use: { models } }],
    });
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
    const candidates = () => {
      flushRouterCaches();
      return [
        readHarnessSessionCandidates({ harness: "claude", cfg: {}, profile: "my-profile" }),
        readHarnessSessionCandidates({ harness: "claude", cfg: {} }),
      ];
    };
    const before = candidates();
    for (const { models: read } of before) {
      expect(read).toEqual([{ provider: "mistral", id: "mistral-large-fake" }]);
    }

    expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done", removals: [] });
    expect(candidates()).toEqual(before);
  });

  it("keeps a list whole while a chat's own route or an activation names it", async () => {
    const models = ["anthropic/claude-opus-fake", "mistral/mistral-large-fake"];
    writeTable({ lists: { "for-chat": { models }, "for-activation": { models }, unused: { models } } });
    setModelNotRoutable("anthropic/claude-opus-fake", true);
    await setSessionRoute("agent:main:chat-1", { list: "for-chat" });
    activateRoute({ sessionKey: "agent:main:chat-2", use: { list: "for-activation" }, owner: "test" });
    writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
    const answers = () => {
      flushRouterCaches();
      return ["agent:main:chat-1", "agent:main:chat-2"].map((sessionId) => {
        const { source, primary, fallbacks } = resolveRoute({ cfg: {}, context: { agentId: "main", sessionId } });
        return { source, primary, fallbacks };
      });
    };
    const before = answers();

    const outcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });

    expect(outcome.status === "done" ? outcome.removals : undefined).toEqual([
      { where: "list:unused", entry: "mistral/mistral-large-fake" },
    ]);
    expect(answers()).toEqual(before);
  });

  describe("skips the whole sweep, with no marker, so a later clean boot tries again", () => {
    async function expectSkipped(reason: string, storeHeal: readonly StoreHealPathOutcome[] | undefined) {
      const before = readRoutingTable();
      expect(await sweepRemovedProviderRowsAtBoot({ storeHeal })).toEqual({ status: "skipped", reason });
      expect(readRoutingTable()).toEqual(before);
      expect(await marker()).toBeUndefined();
      expect(logged.info).toContain(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-skipped reason=${reason}`);
    }

    it("a store another program rewrote: tombstone for the provider, no account left, no arcFormat", async () => {
      withRemovedMistral();
      writeAuth({ ...authFile({ externalCliRemoved: { "mistral:default": tombstone() } }), arcFormat: undefined });
      await expectSkipped("auth_store_without_arc_format", CLEAN);
      // The same store once stamped is swept: the skip was the stamp alone.
      writeAuth(authFile({ externalCliRemoved: { "mistral:default": tombstone() } }));
      expect(await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN })).toMatchObject({ status: "done" });
    });

    it.each([
      ["healed_from_sidecar", [{ status: "healed_from_sidecar" }]],
      ["stripped_no_sidecar", [{ status: "clean" }, { status: "stripped_no_sidecar", droppedChatBillingStamps: 0 }]],
      ["unreadable", [{ status: "unreadable" }]],
    ] as Array<[string, StoreHealPathOutcome[]]>)("the store heal reported %s this boot", async (status, outcomes) => {
      withRemovedMistral();
      await expectSkipped(`store_heal_${status}`, outcomes);
    });

    it("the store heal did not run, or reported no store at all", async () => {
      withRemovedMistral();
      await expectSkipped("store_heal_not_run", undefined);
      await expectSkipped("store_heal_not_run", []);
    });

    it.each(["work-router", "Work-Router"])("a router is stored as %s, even switched off", async (id) => {
      withRemovedMistral();
      upsertProvider({ id, type: "cliproxy", enabled: false, discovery: false }, "operator");
      await expectSkipped("router_connected", CLEAN);
    });

    it("the credential store cannot be read", async () => {
      withRemovedMistral();
      fs.writeFileSync(authPath, "{ not json", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      await expectSkipped("auth_store_unreadable", CLEAN);
    });

    it("1p.json is present but invalid", async () => {
      withRemovedMistral();
      writeConfig("{ not json");
      await expectSkipped("config_invalid", CLEAN);
    });

    it("per-agent credential stores", async () => {
      withRemovedMistral();
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      await expectSkipped("per_agent_stores", CLEAN);
    });

    it("a failing write rolls back and never throws", async () => {
      withRemovedMistral();
      const before = readRoutingTable();
      const outcome = await sweepRemovedProviderRowsAtBoot({
        storeHeal: CLEAN,
        deps: {
          readFacts: async () => ({
            tombstoned: new Set(["mistral"]),
            live: new Set<string>(),
            storeRows: new Set<string>(),
            configured: new Set<string>(),
          }),
          sweep: (params) =>
            sweepStoredChainEntriesOnce({
              ...params,
              onPlan: () => {
                throw new Error("disk full");
              },
            }),
          readTable: readRoutingTable,
          clearFlags: () => [],
        },
      });
      expect(outcome).toEqual({ status: "skipped", reason: "failed" });
      expect(readRoutingTable()).toEqual(before);
      expect(await marker()).toBeUndefined();
      expect(logged.warn.some((line) => line.includes(`${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-failed`))).toBe(true);
    });

    it("the removal record cannot be read: removes nothing, writes no marker, and retries at the next start", async () => {
      withRemovedMistral();
      const before = readRoutingTable();
      await runRoutingDbWrite((db) => {
        db.exec("DROP TABLE removed_accounts");
      });

      const skipped = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });
      expect(skipped).toEqual({ status: "skipped", reason: "failed" });
      expect(readRoutingTable()).toEqual(before);
      expect(await marker()).toBeUndefined();

      await runRoutingDbWrite((db) => {
        db.exec(
          "CREATE TABLE removed_accounts (profile_id TEXT PRIMARY KEY, removed_at INTEGER NOT NULL, cause TEXT NOT NULL)",
        );
      });
      const retried = await sweepRemovedProviderRowsAtBoot({ storeHeal: CLEAN });
      expect(retried.status === "done" ? retried.removals : []).toHaveLength(4);
    });
  });
});
