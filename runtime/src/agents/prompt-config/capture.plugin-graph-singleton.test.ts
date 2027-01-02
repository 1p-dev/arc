import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { captureCacheKey, getLlmInputCache, isPromptCaptureEnabled, setLlmInputCapture } from "./capture.js";

/**
 * The capture store's two pieces of process state are ONE across the plugin
 * loader's second graph.
 *
 * The cache itself has been on `globalThis.__llmInputCache` since 2026-05-18
 * and stays there: Player One evaluates the plugin separately for hooks (the
 * agent runner) and for runtime methods (the server context), so the
 * `llm_input` hook writes in one closure and the `prompt-config.system-prompt`
 * RPC reads in another. That `globalThis` key is left exactly as it was -- a
 * documented contract for plugin double-evaluation, changed for no benefit.
 *
 * The interning pool was NOT global, and the plugin loader's second graph is
 * what makes that matter: two graphs would keep two pools, so each would hold
 * its own copy of the same ~200KB system prompt and half the retention fix
 * would be undone. It is on `resolveGlobalSingleton` now. The
 * `player-one-prompt-capture` seam died with chunk 23's cutover (no plugin consumer
 * left), so this proof compiles the module BY PATH in the loader's jiti --
 * the same second evaluation any transitive plugin-graph import gets.
 *
 * Pooling equal strings is unobservable in JavaScript, so the pool's identity
 * is asserted structurally (one object under the well-known symbol) while the
 * cache -- which IS observable -- is driven from both directions.
 *
 * The SWITCH (`diagnostics.promptCapture`, 2026-09-14) is the third piece of
 * state with this problem, and the worst of the three: the config module is
 * evaluated twice too, and the plugin graph's copy holds no runtime snapshot,
 * so a switch read straight off the snapshot answers "off" in the one graph
 * that does the capturing. Both halves of the answer are pinned here -- the
 * shared cell, and the config-file fallback the hook graph uses when nothing
 * has refreshed the cell.
 */
type PluginSdkCapture = typeof import("./capture.js");

const POOL_SYMBOL = Symbol.for("player-one.prompt-capture.interned-system-prompts.v1");
const SWITCH_SYMBOL = Symbol.for("player-one.prompt-capture.switch.v1");
const WRITE_QUEUES_SYMBOL = Symbol.for("player-one.prompt-capture.write-queues.v1");
let pluginGraph: PluginSdkCapture;
let stateDir: string;
const savedEnv = new Map<string, string | undefined>();

/**
 * Forget what either graph last read, so a test starts from a known switch.
 * The cell is MUTATED rather than deleted: both graphs captured the object at
 * import, so replacing the global property would leave each holding the old
 * one -- which is the whole reason the cell is an object and not a boolean.
 */
function resetSwitchCell(): void {
  const cell = (globalThis as Record<PropertyKey, unknown>)[SWITCH_SYMBOL] as
    | { enabled: boolean; at: number }
    | undefined;
  if (cell) {
    cell.enabled = false;
    cell.at = 0;
  }
}

function writeConfig(promptCapture: boolean | undefined): void {
  const diagnostics = promptCapture === undefined ? {} : { diagnostics: { promptCapture } };
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH as string,
    `${JSON.stringify({ agents: { list: [] }, ...diagnostics }, null, 2)}\n`,
    "utf-8",
  );
}

function capture(systemPrompt: string) {
  return {
    systemPrompt,
    userPrompt: "",
    historyCount: 0,
    provider: "p",
    model: "m",
    imagesCount: 0,
    tools: [],
    capturedAt: 1,
    sessionKey: null,
    inputTokens: null,
    outputTokens: null,
  };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-two-graph-"));
  for (const key of [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "HOME",
    "USERPROFILE",
    "PLAYER_ONE_DISABLE_CONFIG_CACHE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  // The config layer caches a parsed config for a second by default. Production
  // wants that; a test that rewrites the file three times in one millisecond
  // would otherwise be asserting the cache rather than the switch.
  process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
  writeConfig(true);
  resetSwitchCell();
  // Every write below goes through the gated setter, and a gateway-side read is
  // what publishes the switch to the cell the hook graph reads.
  setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
  expect(isPromptCaptureEnabled()).toBe(true);
});

beforeAll(async () => {
  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = await jiti.import<PluginSdkCapture>(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "capture.ts"),
  );
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetSwitchCell();
  getLlmInputCache().clear();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the capture store across the plugin loader's second graph", () => {
  it("reads ONE switch: a gateway-side read is what the hook graph sees", () => {
    // The switch decides whether the `llm_input` hook captures at all, and the
    // hook runs in the plugin loader's graph while the config snapshot lives in
    // the gateway's. Two module instances of the config would leave the hook
    // reading "off" on an instance the operator had switched on -- the same
    // split the cache below exists for.
    expect(pluginGraph.isPromptCaptureEnabled()).toBe(true);

    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: false } } as never);
    expect(isPromptCaptureEnabled()).toBe(false);
    expect(pluginGraph.isPromptCaptureEnabled()).toBe(false);
  });

  it("the hook graph reads the config itself when nothing has published the cell", () => {
    // The gateway may not have read the switch since the operator moved it, and
    // a hook that only ever trusted a cell nobody refreshed would capture (or
    // refuse to) until the next restart. With no cell and no snapshot of its
    // own, the hook graph answers from the config FILE.
    resetSwitchCell();
    clearRuntimeConfigSnapshot();
    expect(pluginGraph.isPromptCaptureEnabled()).toBe(true);

    resetSwitchCell();
    writeConfig(false);
    expect(pluginGraph.isPromptCaptureEnabled()).toBe(false);

    resetSwitchCell();
    writeConfig(undefined);
    // Absent means off: the default every tenant runs.
    expect(pluginGraph.isPromptCaptureEnabled()).toBe(false);
  });

  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.setLlmInputCapture).not.toBe(setLlmInputCapture);
    expect(pluginGraph.getLlmInputCache).not.toBe(getLlmInputCache);
  });

  it("is one cache: a hook-side write is what the RPC-side read returns", () => {
    // The exact split the cache exists for.
    const key = captureCacheKey("ada", "graph-a");
    pluginGraph.setLlmInputCapture(key, capture("written in the plugin graph"));
    expect(getLlmInputCache().get(key)?.systemPrompt).toBe("written in the plugin graph");
  });

  it("is one cache in the other direction too", () => {
    const key = captureCacheKey("ada", "graph-b");
    setLlmInputCapture(key, capture("written in the gateway graph"));
    expect(pluginGraph.getLlmInputCache().get(key)?.systemPrompt).toBe("written in the gateway graph");
  });

  it("shares the eviction bound rather than keeping 64 entries per graph", () => {
    // Two caches would hold 128 between them and neither would evict, which is
    // the retention regression this bound exists to prevent.
    for (let i = 0; i < 40; i += 1) {
      setLlmInputCapture(captureCacheKey("ada", `gw${i}`), capture("x"));
    }
    for (let i = 0; i < 40; i += 1) {
      pluginGraph.setLlmInputCapture(captureCacheKey("ada", `pl${i}`), capture("x"));
    }
    expect(getLlmInputCache().size).toBe(64);
    expect(pluginGraph.getLlmInputCache().size).toBe(64);
  });

  it("holds ONE interning pool, under the well-known symbol", () => {
    // Interning is value-preserving and therefore invisible to a behavioural
    // assertion; what can be checked is that both graphs resolved the same
    // object rather than each creating its own Map.
    setLlmInputCapture(captureCacheKey("pool-a", "s"), capture("gateway prompt"));
    pluginGraph.setLlmInputCapture(captureCacheKey("pool-b", "s"), capture("plugin prompt"));
    const pool = (globalThis as Record<PropertyKey, unknown>)[POOL_SYMBOL] as Map<string, string>;
    expect(pool).toBeInstanceOf(Map);
    expect(pool.get("pool-a")).toBe("gateway prompt");
    expect(pool.get("pool-b")).toBe("plugin prompt");
  });

  it("holds ONE write-queue map across both graphs, under the well-known symbol", () => {
    const queues = (globalThis as Record<PropertyKey, unknown>)[WRITE_QUEUES_SYMBOL];
    expect(queues).toBeInstanceOf(Map);
  });
});
