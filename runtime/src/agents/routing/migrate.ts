import type { PlayerOneConfig } from "../../config/config.js";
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
 * The legacy keys are NOT removed here. The boot step
 * `catalog/cleanup-legacy-model-keys.ts` (run from gateway/player-one-boot.ts)
 * deletes them through the atomic config writer once `migratedFrom` is
 * visible. Until then they are deprecated and unread.
 *
 * Fail-open contract: any error leaves the store untouched and the resolver
 * on its implicit default; the runtime must boot regardless.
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

function hasLegacyFallbackOverride(model: AgentModelConfig | undefined): boolean {
  return Boolean(model && typeof model !== "string" && Object.hasOwn(model, "fallbacks"));
}

const LEGACY_IMPLICIT_SAFE_PROVIDERS = new Set(["anthropic", "openai-codex"]);

/**
 * The pre-router primary when legacy config supplied fallbacks but no
 * primary: the first model of a configured subscription provider. Undefined
 * when there is none; the migration then carries only the fallbacks and
 * invents no primary, and the router's implicit chain supplies the lead.
 */
function legacyImplicitPrimary(cfg: PlayerOneConfig): string | undefined {
  const providers = cfg.models?.providers;
  if (!providers || typeof providers !== "object") {
    return undefined;
  }
  const safeProvider = Object.entries(providers).find(
    ([providerId, providerCfg]) =>
      LEGACY_IMPLICIT_SAFE_PROVIDERS.has(providerId) &&
      Array.isArray(providerCfg?.models) &&
      typeof providerCfg.models[0]?.id === "string" &&
      providerCfg.models[0].id.trim(),
  );
  return safeProvider ? `${safeProvider[0]}/${safeProvider[1].models[0].id.trim()}` : undefined;
}

/** True when the config still carries any legacy model keys worth migrating. */
export function hasLegacyModelConfig(cfg: PlayerOneConfig): boolean {
  if (legacyPrimary(cfg.agents?.defaults?.model) || hasLegacyFallbackOverride(cfg.agents?.defaults?.model)) {
    return true;
  }
  return (cfg.agents?.list ?? []).some((entry) => legacyPrimary(entry.model) || hasLegacyFallbackOverride(entry.model));
}

export function buildMigratedRoutingTable(cfg: PlayerOneConfig): ModelRoutingConfig {
  const defaults = cfg.agents?.defaults?.model;
  const carriesLegacyConfig = hasLegacyModelConfig(cfg);
  const effectiveDefaultPrimary = carriesLegacyConfig
    ? (legacyPrimary(defaults) ?? legacyImplicitPrimary(cfg))
    : undefined;
  const defaultFallbacks = legacyFallbacks(defaults);
  const defaultChain = effectiveDefaultPrimary ? [effectiveDefaultPrimary, ...defaultFallbacks] : defaultFallbacks;

  const rules: RoutingRule[] = [];
  for (const entry of cfg.agents?.list ?? []) {
    const agentId = (entry.id ?? "").trim();
    if (!agentId) {
      continue;
    }
    const primary = legacyPrimary(entry.model);
    const hasFallbackOverride = hasLegacyFallbackOverride(entry.model);
    if (!primary && !hasFallbackOverride) {
      // No per-agent model setting existed, so this agent used the global
      // chain directly and needs no migrated rule.
      continue;
    }
    // Legacy string / primary-only agent models inherited the global fallback
    // list. Only an object with its own `fallbacks` property replaced that
    // list, including an explicit empty array which disabled fallback.
    const fallbacks = hasFallbackOverride ? legacyFallbacks(entry.model) : defaultFallbacks;
    // Preserve the old effective resolution: agent primary (or the global
    // primary when only fallbacks were overridden), then the agent fallbacks
    // (an explicit empty fallbacks array used to disable global fallbacks --
    // a single-model chain preserves that).
    const chain = [primary ?? effectiveDefaultPrimary, ...fallbacks].filter((value): value is string => Boolean(value));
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
export function migrateLegacyRoutingIntoStore(cfg: PlayerOneConfig): boolean {
  try {
    const table = readRoutingTable();
    if (table.migratedFrom) {
      return false;
    }
    const hasExistingRouting =
      (table.rules?.length ?? 0) > 0 ||
      Object.keys(table.lists ?? {}).length > 0 ||
      table.default !== undefined ||
      (table.providerOrder?.length ?? 0) > 0;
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
