import type { OpenClawConfig } from "../../config/config.js";
import type { AgentModelConfig } from "../../config/types.agents-shared.js";
import type { ModelRoutingConfig, RoutingRule } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitRouteEvent } from "./events.js";
import { readRoutingTable, writeRoutingTable } from "./store.js";

const log = createSubsystemLogger("model-router");

/**
 * One-shot, fail-open migration of the legacy model config into the routing
 * store. Runs lazily on the first route compile of a process: if the store
 * has never been migrated (`migratedFrom` unset) and the config still carries
 * legacy keys, they become the store's default chain (+ a `main` list) and
 * one agent-scoped rule per `agents.list[].model`, preserving the old
 * effective resolution exactly.
 *
 * The legacy keys are NOT removed here -- the gateway does not own config
 * writes. The orchestration plugin's boot cleanup deletes them through its
 * atomic config writer once `migratedFrom` is visible. Until then they are
 * deprecated and unread.
 *
 * Fail-open contract: any error leaves the store untouched and the resolver
 * on its implicit default; the gateway must boot regardless.
 */

function legacyPrimary(model: AgentModelConfig | undefined): string | undefined {
  if (typeof model === "string") {
    return model.trim() || undefined;
  }
  const primary = model?.primary?.trim();
  return primary || undefined;
}

function legacyFallbacks(model: AgentModelConfig | undefined): string[] {
  if (!model || typeof model === "string") {
    return [];
  }
  return Array.isArray(model.fallbacks) ? model.fallbacks.filter(Boolean) : [];
}

/** True when the config still carries any legacy model keys worth migrating. */
export function hasLegacyModelConfig(cfg: OpenClawConfig): boolean {
  if (legacyPrimary(cfg.agents?.defaults?.model) || legacyFallbacks(cfg.agents?.defaults?.model).length > 0) {
    return true;
  }
  return (cfg.agents?.list ?? []).some(
    (entry) => legacyPrimary(entry.model) || legacyFallbacks(entry.model).length > 0,
  );
}

export function buildMigratedRoutingTable(cfg: OpenClawConfig): ModelRoutingConfig {
  const defaults = cfg.agents?.defaults?.model;
  const defaultChain = [legacyPrimary(defaults), ...legacyFallbacks(defaults)].filter(
    (value): value is string => Boolean(value),
  );

  const rules: RoutingRule[] = [];
  for (const entry of cfg.agents?.list ?? []) {
    const agentId = String(entry.id ?? "").trim();
    if (!agentId) {
      continue;
    }
    const primary = legacyPrimary(entry.model);
    const fallbacks = legacyFallbacks(entry.model);
    if (!primary && fallbacks.length === 0) {
      continue;
    }
    // Preserve the old effective resolution: agent primary (or the global
    // primary when only fallbacks were overridden), then the agent fallbacks
    // (an explicit empty fallbacks array used to disable global fallbacks --
    // a single-model chain preserves that).
    const chain = [primary ?? defaultChain[0], ...fallbacks].filter(
      (value): value is string => Boolean(value),
    );
    if (chain.length === 0) {
      continue;
    }
    rules.push({
      id: `agent-${agentId}`,
      when: [{ provider: "agent", value: agentId }],
      use: { models: chain },
    });
  }

  return {
    lists: defaultChain.length > 0 ? { main: { label: "Main", models: defaultChain } } : undefined,
    rules: rules.length > 0 ? rules : undefined,
    default: defaultChain.length > 0 ? { list: "main" } : undefined,
    migratedFrom: "agents.defaults.model",
  };
}

/**
 * Returns true when a migration was performed (store revision bumped).
 * Never throws.
 */
export function migrateLegacyRoutingIntoStore(cfg: OpenClawConfig): boolean {
  try {
    const table = readRoutingTable();
    if (table.migratedFrom) {
      return false;
    }
    const hasExistingRouting =
      (table.rules?.length ?? 0) > 0 ||
      Object.keys(table.lists ?? {}).length > 0 ||
      table.default !== undefined;
    if (hasExistingRouting) {
      // Operator already configured routing directly; never overwrite it.
      return false;
    }
    if (!hasLegacyModelConfig(cfg)) {
      return false;
    }
    const migrated = buildMigratedRoutingTable(cfg);
    writeRoutingTable(migrated);
    log.info(
      `migrated legacy model config into the routing store (default chain + ${migrated.rules?.length ?? 0} agent rule(s))`,
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`legacy routing migration failed (continuing on implicit default): ${message}`);
    emitRouteEvent({ type: "route.migration_failed", error: message });
    return false;
  }
}
