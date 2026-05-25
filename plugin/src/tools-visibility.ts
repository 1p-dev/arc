/**
 * Tiered tool visibility resolution.
 *
 * Given a PromptConfig and an agent's identity, resolves which tools should
 * be force-loaded (full schema on the API tools field every turn), hinted
 * (one-line row in the `## Available Tools` system-prompt table), or
 * discoverable (only via `tools_search`).
 *
 * Per-session loaded tools live in `SessionEntry.loadedTools` on
 * `~/.openclaw/agents/<agentId>/sessions/sessions.json`. The G1 fork
 * extension that adds that field is in `openclaw/src/config/sessions/types.ts`.
 *
 * Reading: `loadSessionStore` is sync, so the prompt builder's tools-phase
 * hook can read loaded tools without becoming async. Writes (from
 * `tools_load` / `tools_manage`) go through `updateSessionStoreEntry` which
 * holds a file lock and merges atomically.
 *
 * This replaces the older sidecar `~/.openclaw/promotions/<hash>.json` store
 * plus its in-memory Map, disk-persistence path, restart-recovery loop,
 * and transcript self-healing scanner -- the session record is now the
 * source of truth and survives restarts/forks for free.
 */

import * as path from "path";
import {
  loadSessionStore,
  resolveSessionStoreEntry,
  updateSessionStore,
} from "openclaw/plugin-sdk/config-runtime";
import { getEffectiveToolsConfig } from "./prompt-config.js";
import type { PromptConfig } from "./prompt-config.js";
import { getTool, listTools } from "./tool-registry.js";
import { getStateDir } from "./tools/debug-utils.js";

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
// Session store access
// ---------------------------------------------------------------------------

function storePathForAgent(agentId: string): string {
  return path.join(getStateDir(), "agents", agentId, "sessions", "sessions.json");
}

/**
 * Read the agent's loadedTools for a session. Sync, since `loadSessionStore`
 * reads + caches the JSON file synchronously. Returns an empty array when
 * the session has no entry yet or has not loaded any extras.
 *
 * Uses `skipCache: true` because OpenClaw's session-store cache is
 * mtime-based with second-level resolution on some filesystems. A
 * `tools_load` write followed by a prompt-builder read within the same
 * mtime tick would otherwise return a stale store missing the newly
 * loaded tool names. The fresh read is cheap (small JSON file, parse).
 */
export function getLoadedTools(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) return [];
  try {
    const store = loadSessionStore(storePathForAgent(agentId), { skipCache: true });
    const resolved = resolveSessionStoreEntry({ store, sessionKey });
    return resolved.existing?.loadedTools ?? [];
  } catch {
    // Missing file, invalid JSON, transient race -- treat as "no extras".
    return [];
  }
}

/**
 * Add tool names to the session's `loadedTools` array. Atomic via
 * `updateSessionStore`'s file lock. Returns the diff so callers can detect
 * no-op re-loads and skip the auto-bump.
 *
 * If no session entry exists yet (rare -- tools_load is normally called
 * from inside an active turn), the call is a no-op and reported as
 * "nothing added" so the auto-bump doesn't fire.
 */
export async function loadTools(
  agentId: string,
  sessionKey: string,
  toolNames: readonly string[],
): Promise<{ added: string[]; alreadyPresent: string[] }> {
  if (toolNames.length === 0 || !agentId || !sessionKey) {
    return { added: [], alreadyPresent: [] };
  }
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  await updateSessionStore(storePathForAgent(agentId), (store) => {
    const resolved = resolveSessionStoreEntry({ store, sessionKey });
    const existing = resolved.existing;
    if (!existing) return; // no entry to patch; tools_load is a no-op
    const current = new Set(existing.loadedTools ?? []);
    const next = [...(existing.loadedTools ?? [])];
    for (const name of toolNames) {
      if (current.has(name)) {
        alreadyPresent.push(name);
      } else {
        current.add(name);
        next.push(name);
        added.push(name);
      }
    }
    if (added.length === 0) return;
    store[resolved.normalizedKey] = { ...existing, loadedTools: next, updatedAt: Date.now() };
  });
  return { added, alreadyPresent };
}

/**
 * Remove tool names from the session's `loadedTools` array (for
 * `tools_manage action=remove`). Returns the names that were actually
 * present and got removed.
 */
export async function unloadTools(
  agentId: string,
  sessionKey: string,
  toolNames: readonly string[],
): Promise<{ removed: string[] }> {
  if (toolNames.length === 0 || !agentId || !sessionKey) {
    return { removed: [] };
  }
  const removed: string[] = [];
  await updateSessionStore(storePathForAgent(agentId), (store) => {
    const resolved = resolveSessionStoreEntry({ store, sessionKey });
    const existing = resolved.existing;
    if (!existing?.loadedTools || existing.loadedTools.length === 0) return;
    const drop = new Set(toolNames);
    const next = existing.loadedTools.filter((n) => {
      if (drop.has(n)) {
        removed.push(n);
        return false;
      }
      return true;
    });
    if (removed.length === 0) return;
    store[resolved.normalizedKey] = { ...existing, loadedTools: next, updatedAt: Date.now() };
  });
  return { removed };
}

/** Clear all loaded tools for a session (for `tools_manage action=reset`). */
export async function clearLoadedTools(agentId: string, sessionKey: string): Promise<void> {
  if (!agentId || !sessionKey) return;
  await updateSessionStore(storePathForAgent(agentId), (store) => {
    const resolved = resolveSessionStoreEntry({ store, sessionKey });
    const existing = resolved.existing;
    if (!existing?.loadedTools || existing.loadedTools.length === 0) return;
    store[resolved.normalizedKey] = { ...existing, loadedTools: [], updatedAt: Date.now() };
  });
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve which tools go into each tier for a given agent and config.
 *
 * Force-loaded comes from explicit config (or role defaults if empty), with
 * any per-session loads from `SessionEntry.loadedTools` appended. Hinted
 * comes from explicit config (or empty if unset -- operators curate the
 * hinted list per agent via `tools_manage action=hint`). Discoverable is
 * everything else in the registry.
 *
 * Tool order matters for prompt-prefix caching across sessions. We emit
 * base tools (role default) first in their stable per-role order, then
 * session-loaded tools sorted alphabetically. The OpenClaw allow-list-
 * order patch (commit aa2199f3a1) preserves this order on the wire, so
 * positions 0..N-1 stay identical across every session of the agent.
 */
export function resolveToolVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ResolvedToolVisibility {
  const effective = getEffectiveToolsConfig(config, agentId, isSandbox);
  const loaded = getLoadedTools(agentId, sessionKey);

  // `"*"` sentinel in forceLoaded = force-load EVERY registered tool. Used
  // by the coordinator role: a coordinator is a background orchestrator that
  // must verify and resolve external dependencies itself (contacts lists,
  // accounts, flow capability/trigger checks) rather than punting to a plan
  // agent or hitting "tool not callable" mid-preflight. The named entries
  // before "*" still come first, preserving prompt-prefix cache order for
  // the kernel; "*" appends the remaining registered tools in registry order.
  let baseNames = effective.forceLoaded;
  if (baseNames.includes("*")) {
    const explicit = baseNames.filter((n) => n !== "*");
    const explicitSet = new Set(explicit);
    const rest = listTools().map((t) => t.name).filter((n) => !explicitSet.has(n));
    baseNames = [...explicit, ...rest];
  }
  const baseSet = new Set(baseNames);
  const loadedExtra = loaded.filter((n) => !baseSet.has(n)).sort();
  const forceLoadedNames = new Set<string>([...baseNames, ...loadedExtra]);

  const hintedNames = new Set(
    effective.hinted.filter((n) => !forceLoadedNames.has(n)),
  );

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
