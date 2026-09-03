import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../plugins/sdk-alias.js";
import { captureCacheKey, getLlmInputCache, setLlmInputCapture } from "./capture.js";

/**
 * The capture store's two pieces of process state are ONE across the plugin
 * loader's second graph.
 *
 * The cache itself has been on `globalThis.__llmInputCache` since 2026-05-18
 * and stays there: OpenClaw evaluates the plugin separately for hooks (the
 * agent runner) and for runtime methods (the server context), so the
 * `llm_input` hook writes in one closure and the `prompt-config.system-prompt`
 * RPC reads in another. That key is named in
 * engram/concepts/problems/openclaw-plugin-double-evaluation.md and is left
 * exactly as it was -- a documented contract, changed for no benefit.
 *
 * The interning pool was NOT global, and the plugin loader's second graph is
 * what makes that matter: two graphs would keep two pools, so each would hold
 * its own copy of the same ~200KB system prompt and half the retention fix
 * would be undone. It is on `resolveGlobalSingleton` now. The
 * `easy-prompt-capture` seam died with chunk 23's cutover (no plugin consumer
 * left), so this proof compiles the module BY PATH in the loader's jiti --
 * the same second evaluation any transitive plugin-graph import gets.
 *
 * Pooling equal strings is unobservable in JavaScript, so the pool's identity
 * is asserted structurally (one object under the well-known symbol) while the
 * cache -- which IS observable -- is driven from both directions.
 */
type PluginSdkCapture = typeof import("./capture.js");

const POOL_SYMBOL = Symbol.for("easy.prompt-capture.interned-system-prompts.v1");
let pluginGraph: PluginSdkCapture;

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

beforeAll(async () => {
  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "capture.ts"),
  )) as PluginSdkCapture;
});

afterEach(() => {
  getLlmInputCache().clear();
});

describe("the capture store across the plugin loader's second graph", () => {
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
    expect(pluginGraph.getLlmInputCache().get(key)?.systemPrompt).toBe(
      "written in the gateway graph",
    );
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
});
