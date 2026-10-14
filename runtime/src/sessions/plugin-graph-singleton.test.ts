import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createContextUsageTool, invalidateContextUsageCache } from "../agents/tools/sessions/context-usage.js";
import { PLAYER_ONE_CONFIG_PATH_ENV, PLAYER_ONE_STATE_DIR_ENV } from "../canon/env-names.js";
import { getChatCatalogDb } from "../chat-catalog/store.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { getSessionContextUsage, recordSessionCompactionPolicy } from "./context-usage.js";
import { startPassthroughReaper } from "./passthrough-reaper.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime the sessions modules
 * are evaluated a second time in a registry of their own. That second graph is
 * not hypothetical: the plugin registers the session-index hooks and the
 * context-usage tool through the `player-one-session-index` seam, so in that runtime
 * the llm_output hook RUNS in the plugin's graph while the
 * `session_index.context_usage` RPC reads in core's. Three pieces of module
 * state cross that line:
 *
 * - the compaction-policy map: written by the hook, read by the RPC and by the
 *   models and whoami tools;
 * - the context-usage tool's 60s cache: invalidated by the hook, read by the
 *   tool the plugin registers;
 * - the passthrough reaper's start guard: the plugin's boot calls the start
 *   through the seam, twice per boot.
 *
 * Two copies would not fail loudly -- the dialog would report a stale window,
 * a cached value would survive a completed turn, a tenant would run two sweeps
 * -- so the guarantee is asserted here rather than assumed, both directions.
 */

type PluginSdkSessionIndex = typeof import("../agents/tools/sessions/context-usage.js") &
  typeof import("../sessions/context-usage.js") &
  typeof import("../sessions/passthrough-reaper.js") &
  typeof import("../sessions/session-index-hooks.js");
type PlayerOneDbModule = typeof import("../player-one-db/database.js");
type SessionsDbModule = typeof import("../config/sessions/sessions-db.js");
type Hook = (event: unknown, ctx: unknown) => unknown;

const HERE = path.dirname(fileURLToPath(import.meta.url));

const AGENT_ID = "main";
const SESSION_KEY = "agent:main:aa:two-graphs";
const SESSION_ID = "sid-two-graphs";

let pluginGraph: PluginSdkSessionIndex;
let pluginPlayerOneDb: PlayerOneDbModule;
let pluginSessionsDb: SessionsDbModule;
let root: string;
const previousEnv: Record<string, string | undefined> = {};

async function seedSession(): Promise<void> {
  await SessionStore.upsert(resolveStorePath(undefined, { agentId: AGENT_ID }), SESSION_KEY, {
    sessionId: SESSION_ID,
    updatedAt: 1_787_000_000_000,
    model: "claude-opus-4-8",
    modelProvider: "anthropic",
    contextTokens: 1_000_000,
    playerOneSessionVersion: 1,
  } as never);
  getChatCatalogDb()
    .prepare(
      `INSERT OR REPLACE INTO session_index
         (sessionKey, sessionId, agentId, messageCount, createdAt, updatedAt, inputTokens,
          lastTurnPromptTokens, usageSchemaVersion)
       VALUES (?, ?, ?, 10, '2026-06-22T00:00:00.000Z', '2026-06-22T00:00:00.000Z', 5000, 100000, 1)`,
    )
    .run(SESSION_KEY, SESSION_ID, AGENT_ID);
}

/** The hooks the plugin graph's installer registers, keyed by hook name. */
function installPluginGraphHooks(): Record<string, Hook> {
  const hooks: Record<string, Hook> = {};
  pluginGraph.installSessionIndexHooks({
    on: (name: string, handler: Hook) => {
      hooks[name] = handler;
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as never);
  return hooks;
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-two-graphs-"));
  // Both spellings saved (legacy composed from the canon pair): the Player One
  // names carry the fixture, the legacy twins are cleared.
  for (const name of [
    PLAYER_ONE_STATE_DIR_ENV.easy,
    PLAYER_ONE_STATE_DIR_ENV.legacy,
    PLAYER_ONE_CONFIG_PATH_ENV.easy,
    PLAYER_ONE_CONFIG_PATH_ENV.legacy,
  ]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  delete process.env[PLAYER_ONE_STATE_DIR_ENV.legacy];
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  delete process.env[PLAYER_ONE_CONFIG_PATH_ENV.legacy];
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of these modules in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = Object.assign(
    {},
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "agents", "tools", "sessions", "context-usage.ts"),
    ),
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "sessions", "context-usage.ts")),
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "sessions", "passthrough-reaper.ts")),
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "sessions", "session-index-hooks.ts")),
  ) as PluginSdkSessionIndex;

  // Under vitest both stores default to `:memory:`, one per module graph, so
  // the two graphs would never see each other's rows and every case below
  // would fail for a reason that has nothing to do with the singletons. Point
  // both graphs' stores at one file pair, the way one runtime process has one
  // 1p.db and one sessions.db.
  pluginPlayerOneDb = (await jiti.import(path.join(HERE, "..", "player-one-db", "database.ts"))) as PlayerOneDbModule;
  pluginSessionsDb = (await jiti.import(
    path.join(HERE, "..", "config", "sessions", "sessions-db.ts"),
  )) as SessionsDbModule;
  const playerOneDbPath = path.join(root, "1p.db");
  const sessionsDbPath = path.join(root, "sessions.db");
  setPlayerOneDbPathForTests(playerOneDbPath);
  pluginPlayerOneDb.setPlayerOneDbPathForTests(playerOneDbPath);
  setSessionsDbPathForTests(sessionsDbPath);
  pluginSessionsDb.setSessionsDbPathForTests(sessionsDbPath);
});

afterEach(() => {
  recordSessionCompactionPolicy({ sessionKey: SESSION_KEY, sessionId: "" });
  invalidateContextUsageCache(SESSION_KEY);
});

afterAll(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.sessions.passthrough-reaper")];
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  pluginPlayerOneDb.closePlayerOneDb();
  pluginPlayerOneDb.setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pluginSessionsDb.closeSessionsDb();
  pluginSessionsDb.setSessionsDbPathForTests(null);
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the sessions domain across plugin loader module graphs", () => {
  it("loads a genuinely separate copy of the modules", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.getSessionContextUsage).not.toBe(getSessionContextUsage);
    expect(pluginGraph.startPassthroughReaper).not.toBe(startPassthroughReaper);
    expect(pluginGraph.createContextUsageTool).not.toBe(createContextUsageTool);
  });

  it("the policy the plugin graph's llm_output hook records is the window core reports", async () => {
    await seedSession();
    const hooks = installPluginGraphHooks();
    expect(hooks.llm_output).toBeTypeOf("function");

    await hooks.llm_output(
      {
        sessionId: SESSION_ID,
        usage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 0 },
        lastCallPromptTokens: 100_000,
        lastCallUsage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 0 },
        provider: "anthropic",
        model: "claude-opus-4-8",
        contextWindowTokens: 372_000,
        warningBoundaryTokens: 300_000,
        compactionTriggerTokens: 350_000,
      },
      { sessionKey: SESSION_KEY, sessionId: SESSION_ID, agentId: AGENT_ID },
    );

    // The hook wrote in the plugin's graph; the core reader (the RPC's path)
    // answers with that policy's window, which it can only do if both graphs
    // hold the one map.
    expect(await getSessionContextUsage(SESSION_KEY)).toMatchObject({
      contextWindow: 372_000,
      contextWindowSource: "dispatch-model-policy",
      warningBoundaryTokens: 300_000,
      compactionTriggerTokens: 350_000,
    });
  });

  it("a policy core records is the window the plugin graph's reader reports", async () => {
    await seedSession();
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "anthropic",
      model: "claude-opus-4-8",
      contextWindowTokens: 256_000,
      warningBoundaryTokens: 200_000,
      compactionTriggerTokens: 240_000,
    });
    expect(await pluginGraph.getSessionContextUsage(SESSION_KEY)).toMatchObject({
      contextWindow: 256_000,
      contextWindowSource: "dispatch-model-policy",
      warningBoundaryTokens: 200_000,
    });
  });

  it("an invalidation in one graph is seen by the tool the other graph built, both ways", async () => {
    await seedSession();
    const pluginTool = pluginGraph.createContextUsageTool({ sessionKey: SESSION_KEY });
    const coreTool = createContextUsageTool({ sessionKey: SESSION_KEY });

    expect(await pluginTool.execute("1", {}, {})).toMatchObject({ status: "ok", cached: false });
    // The plugin graph filled the cache; the core-built tool reads it back.
    expect(await coreTool.execute("2", {}, {})).toMatchObject({ status: "ok", cached: true });
    // Core invalidates (what the hook does after a write); the plugin-built
    // tool re-reads, and the core one is served from the plugin's fill.
    invalidateContextUsageCache(SESSION_KEY);
    expect(await pluginTool.execute("3", {}, {})).toMatchObject({ status: "ok", cached: false });
    expect(await coreTool.execute("4", {}, {})).toMatchObject({ status: "ok", cached: true });
    // And the other way: the plugin graph's hook invalidates, core re-reads.
    const hooks = installPluginGraphHooks();
    await hooks.llm_output(
      {
        sessionId: SESSION_ID,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        lastCallPromptTokens: 100_001,
      },
      { sessionKey: SESSION_KEY, sessionId: SESSION_ID, agentId: AGENT_ID },
    );
    expect(await coreTool.execute("5", {}, {})).toMatchObject({ status: "ok", cached: false });
  });

  it("starts the reaper once whichever graph calls first", () => {
    vi.useFakeTimers();
    try {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.sessions.passthrough-reaper")];
      const log = { info: vi.fn(), warn: vi.fn() };
      pluginGraph.startPassthroughReaper(log);
      startPassthroughReaper(log);
      pluginGraph.startPassthroughReaper(log);
      const starts = log.info.mock.calls.filter(([line]) => String(line).includes("[passthrough-reaper] starting"));
      expect(starts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
