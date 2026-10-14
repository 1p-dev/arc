import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { vaultClear, vaultInvalidate, vaultResolve, vaultSize, vaultStore } from "./secret-transport.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so this module is evaluated a SECOND time in a
 * registry of its own. The secret transport is a rendezvous across that split:
 * `plugin/src/http-handler.ts` mints a token through the seam when the UI
 * posts a plaintext, and whichever trusted component resolves it may live in
 * the runtime's own graph. Two module-scoped maps would make every token
 * "unknown" in the graph that did not mint it -- a plausible product failure,
 * not a crash.
 *
 * These tests hold both graphs at once and assert they meet. The store and its
 * sweep timer are held on
 * `resolveGlobalSingleton(Symbol.for("player-one.vault.secret-transport"))` for
 * exactly that reason.
 */

type TransportModule = typeof import("./secret-transport.js");

describe("vault secret transport across plugin loader module graphs", () => {
  let pluginGraph: TransportModule;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of this module in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "secret-transport.ts"),
    )) as TransportModule;
    // The transport trio left the player-one-vault-tools seam with chunk 23's http
    // move; the proof compiles the module by path -- the same second evaluation
    // any transitive plugin-graph import gets.
  });

  afterEach(() => {
    vaultClear();
    // Invalidating on an empty store is the public path that stops the sweep.
    vaultInvalidate("vault:reset-sentinel");
  });

  it("loads a genuinely separate copy of the module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.vaultStore).not.toBe(vaultStore);
    expect(pluginGraph.vaultInvalidate).not.toBe(vaultInvalidate);
  });

  it("resolves in the gateway graph a token the plugin graph minted", () => {
    const token = pluginGraph.vaultStore("minted-by-the-plugin-graph");
    expect(vaultResolve(token)).toBe("minted-by-the-plugin-graph");
    expect(vaultSize()).toBe(1);
  });

  it("invalidates from the plugin graph a token the gateway graph minted", () => {
    const token = vaultStore("minted-by-the-gateway-graph");
    expect(pluginGraph.vaultInvalidate(token)).toBe(true);
    // One store: the runtime graph sees it gone, and a second invalidation
    // from either side reports nothing removed.
    expect(vaultResolve(token)).toBeNull();
    expect(vaultInvalidate(token)).toBe(false);
  });

  it("agrees on the owner TTL rule from both graphs", () => {
    expect(pluginGraph.ttlForAgent("main")).toBe(24 * 60 * 60 * 1000);
    expect(pluginGraph.ttlForAgent(null)).toBe(60 * 60 * 1000);
  });
});
