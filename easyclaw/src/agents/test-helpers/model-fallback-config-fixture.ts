import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import { flushRouterCaches } from "../routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";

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
export function makeModelFallbackCfg(overrides: Partial<OpenClawConfig> = {}): OpenClawConfig {
  type LegacyModel = string | { primary?: string; fallbacks?: string[] };
  const agents = overrides.agents as
    | { defaults?: { model?: LegacyModel } & Record<string, unknown> }
    | undefined;
  const legacy = agents?.defaults?.model;

  let chain: string[];
  if (legacy === undefined) {
    chain = ["openai/gpt-4.1-mini", "anthropic/claude-haiku-3-5"];
  } else if (typeof legacy === "string") {
    chain = [legacy];
  } else {
    chain = [legacy.primary, ...(legacy.fallbacks ?? [])].filter(
      (value): value is string => Boolean(value),
    );
  }

  seedRoutingDefaultChain(chain);

  // Strip the legacy key from the returned cfg -- nothing reads it.
  const cfg: Partial<OpenClawConfig> = { ...overrides };
  if (agents?.defaults) {
    const { model: _legacy, ...defaults } = agents.defaults;
    cfg.agents = { ...agents, defaults } as OpenClawConfig["agents"];
  }
  return cfg as OpenClawConfig;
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

/** Restore the hermetic in-memory store (call from afterEach). */
export function resetModelFallbackFixture(): void {
  setRoutingDbPathForTests(null);
  flushRouterCaches();
}
