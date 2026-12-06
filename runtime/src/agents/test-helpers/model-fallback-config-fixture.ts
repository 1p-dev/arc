import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { flushRouterCaches } from "../routing/router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";

type LegacyModel = string | { primary?: string; fallbacks?: string[] };

function legacyAgentsOf(
  overrides: Partial<PlayerOneConfig>,
): ({ defaults?: { model?: LegacyModel } & Record<string, unknown> } & Record<string, unknown>) | undefined {
  return overrides.agents as
    | ({ defaults?: { model?: LegacyModel } & Record<string, unknown> } & Record<string, unknown>)
    | undefined;
}

/** The chain the overrides' legacy `agents.defaults.model` names, or the fixture default (openai, then anthropic). */
function legacyChainOf(overrides: Partial<PlayerOneConfig>): string[] {
  const legacy = legacyAgentsOf(overrides)?.defaults?.model;
  if (legacy === undefined) {
    return ["openai/gpt-4.1-mini", "anthropic/claude-haiku-3-5"];
  }
  if (typeof legacy === "string") {
    return [legacy];
  }
  return [legacy.primary, ...(legacy.fallbacks ?? [])].filter((value): value is string => Boolean(value));
}

/**
 * Model-fallback test fixture. Chains live in the Model Router's routing
 * store now, not in config: this helper accepts the historical
 * `agents.defaults.model` override shape, translates it into a routing-store
 * default chain (primary first, then fallbacks), seeds a throwaway
 * routing.db, and returns the cfg WITHOUT the legacy key (it is deprecated
 * and unread).
 *
 * Tests using this fixture should call `resetModelFallbackFixture()` in
 * afterEach (or rely on a fresh seed per makeModelFallbackCfg call).
 */
export function makeModelFallbackCfg(overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  const agents = legacyAgentsOf(overrides);
  seedRoutingDefaultChain(legacyChainOf(overrides));

  // Strip the legacy key from the returned cfg -- nothing reads it.
  const cfg: Partial<PlayerOneConfig> = { ...overrides };
  if (agents?.defaults) {
    const { model: _legacy, ...defaults } = agents.defaults;
    cfg.agents = { ...agents, defaults } as PlayerOneConfig["agents"];
  }
  return cfg as PlayerOneConfig;
}

/**
 * `makeModelFallbackCfg` plus an auth profile for every provider its chain
 * names: real connection state, so the router keeps those chain rows (it
 * keeps only connected providers' rows, in every pool). Profiles the
 * overrides name win over the generated ones.
 */
export function makeConnectedModelFallbackCfg(overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  const cfg = makeModelFallbackCfg(overrides);
  const providers = [
    ...new Set(legacyChainOf(overrides).flatMap((ref) => (ref.includes("/") ? [ref.slice(0, ref.indexOf("/"))] : []))),
  ];
  return {
    ...cfg,
    auth: {
      ...cfg.auth,
      profiles: {
        ...Object.fromEntries(
          providers.map((provider) => [`${provider}:default`, { provider, mode: "api_key" as const }]),
        ),
        ...cfg.auth?.profiles,
      },
    },
  };
}

/** Seed a fresh throwaway routing store whose default chain is `models`. */
export function seedRoutingDefaultChain(models: string[]): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-fallback-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  flushRouterCaches();
  if (models.length > 0) {
    writeRoutingTable({ default: { models } });
  }
}

let seededProviders = false;

/**
 * `seedRoutingDefaultChain` for a caller that passes no connection of its own:
 * every provider the chain names also gets an enabled providers.db row (in a
 * throwaway providers.db), so the router keeps the rows (it keeps only
 * connected providers' rows), and a fixture provider's row is switched on by
 * hand, since fixture providers never route automatically.
 * `resetModelFallbackFixture` restores the default providers.db.
 */
export function seedConnectedRoutingDefaultChain(models: string[]): void {
  seedRoutingDefaultChain(models);
  connectProvidersForTests(
    models.flatMap((ref) => (ref.includes("/") ? [ref.slice(0, ref.indexOf("/"))] : [])),
  );
  for (const ref of models) {
    if (isFixtureProvider(ref.slice(0, ref.indexOf("/")))) {
      setModelSwitch("chat", ref.replace(/\[[^\]]*\]$/, ""), "always");
    }
  }
  flushRouterCaches();
}

/**
 * Connect providers for a test that keeps its own routing seed: an enabled
 * providers.db row each, in a throwaway providers.db. The router keeps only
 * connected providers' rows, and an auth store under a test agentDir is not
 * where connectivity looks. Undo with `resetConnectedProvidersForTests`.
 */
export function connectProvidersForTests(providers: string[]): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-fallback-providers-"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  seededProviders = true;
  for (const id of new Set(providers)) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
}

/** Restore the default providers.db after `connectProvidersForTests`. */
export function resetConnectedProvidersForTests(): void {
  if (seededProviders) {
    setProvidersDbPathForTests(null);
    seededProviders = false;
  }
  flushRouterCaches();
}

/** Restore the hermetic in-memory store (call from afterEach), and the default providers.db after a connected seed. */
export function resetModelFallbackFixture(): void {
  setRoutingDbPathForTests(null);
  if (seededProviders) {
    setProvidersDbPathForTests(null);
    seededProviders = false;
  }
  flushRouterCaches();
}
