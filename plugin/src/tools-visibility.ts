/**
 * Tiered tool visibility resolution.
 *
 * Mirrors plugin/src/skills-visibility.ts. Given a PromptConfig and an
 * agent's identity, resolves which tools should be force-loaded (full
 * schema on the API tools field every turn), hinted (one-line row in the
 * `## Available Tools` system-prompt table), or discoverable (only via
 * `tools_search`).
 *
 * Phase 1 of the tiered-tools-visibility rollout: this file is the resolver
 * and the per-session promotion store. The hook in plugin/index.ts renders
 * the hinted table; the per-turn API-tools filter lands in Phase 2 via a
 * small G1 patch (see planning/tiered-tools-visibility/README.md).
 */

import { getEffectiveToolsConfig } from "./prompt-config.js";
import type { PromptConfig } from "./prompt-config.js";
import { getTool, listTools } from "./tool-registry.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ResolvedToolVisibility {
  /** Full schema on the API tools field every turn. */
  forceLoaded: Array<{ name: string; description: string }>;
  /** Rendered as a one-line row in `## Available Tools`. */
  hinted: Array<{ name: string; description: string }>;
  /** Not in prompt; found via `tools_search`. */
  discoverable: Array<{ name: string; description: string }>;
}

// ---------------------------------------------------------------------------
// Runtime promotion store (agent self-promotion mid-session)
// ---------------------------------------------------------------------------

interface PromotionStore {
  /** Map<sessionKey, Set<toolName>> */
  map: Map<string, Set<string>>;
}

const promotionStore: PromotionStore =
  ((globalThis as any).__toolPromotions ??= { map: new Map() });

/** Promote a tool to force-loaded for the current session. */
export function promoteTool(sessionKey: string, toolName: string): { added: string[]; alreadyPresent: string[] } {
  return promoteTools(sessionKey, [toolName]);
}

/**
 * Promote multiple tools at once (e.g. when expanding a toolset). Returns
 * the diff so callers can detect no-op re-promotions and skip the
 * auto-bump (which would otherwise burn a session bump for nothing and
 * render a duplicate "Tools Loaded" card in the UI).
 */
export function promoteTools(sessionKey: string, toolNames: readonly string[]): { added: string[]; alreadyPresent: string[] } {
  if (toolNames.length === 0) return { added: [], alreadyPresent: [] };
  let set = promotionStore.map.get(sessionKey);
  if (!set) {
    set = new Set();
    promotionStore.map.set(sessionKey, set);
  }
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  for (const name of toolNames) {
    if (set.has(name)) {
      alreadyPresent.push(name);
    } else {
      set.add(name);
      added.push(name);
    }
  }
  return { added, alreadyPresent };
}

/** Get all promoted tool names for a session. */
export function getPromotedTools(sessionKey: string): Set<string> {
  return promotionStore.map.get(sessionKey) ?? new Set();
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve which tools go into each tier for a given agent and config.
 *
 * Force-loaded comes from explicit config (or role defaults if empty), with
 * any per-session promotions added on top. Hinted comes from explicit config
 * (or, if empty, every plugin/openclaw tool in the registry that isn't
 * already force-loaded). Discoverable is everything else in the registry.
 */
export function resolveToolVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ResolvedToolVisibility {
  const effective = getEffectiveToolsConfig(config, agentId, isSandbox);
  const promoted = getPromotedTools(sessionKey);

  // Force-loaded = configured/default + promoted (deduped, order preserved).
  const forceLoadedNames = new Set<string>([...effective.forceLoaded, ...promoted]);

  // Hinted = configured/default minus anything force-loaded. Empty means
  // empty -- the agent uses `tools_search` to find anything not on the
  // explicit hinted list. We do NOT auto-fill with "every tool not
  // force-loaded" because that floods the prompt with the entire registry
  // (~80+ entries) and defeats the point of tiered visibility. Operators
  // curate the hinted list per agent via `tools_manage action=hint`.
  const hintedNames = new Set(
    effective.hinted.filter((n) => !forceLoadedNames.has(n)),
  );

  // Resolve metadata from the registry. Missing entries fall back to a
  // bare entry (name only) so configured-but-unregistered tools still
  // render -- helps when the agent's allow list references a tool that
  // hasn't loaded yet.
  const lookup = (name: string) => {
    const entry = getTool(name);
    return { name, description: entry?.description ?? "" };
  };

  const forceLoaded = Array.from(forceLoadedNames).map(lookup);
  const hinted = Array.from(hintedNames).map(lookup);

  const used = new Set<string>([...forceLoadedNames, ...hintedNames]);
  const discoverable = listTools()
    .filter((t) => !used.has(t.name))
    .map((t) => ({ name: t.name, description: t.description }));

  return { forceLoaded, hinted, discoverable };
}
