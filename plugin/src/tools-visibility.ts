/**
 * Tiered tool visibility -- the plugin's thin caller.
 *
 * The DECISION (which tools are force-loaded, hinted or discoverable, and the
 * allow-list order the prompt-prefix cache depends on) is owned by the gateway:
 * `easyclaw/src/agents/tools/policy/visibility.ts`, reached through the
 * `openclaw/plugin-sdk/tool-policy` seam. This file gathers the inputs the
 * plugin still holds (the effective prompt-config tools, the stored-policy
 * allowlist, the session's loaded tools, the tool registry, speak-back mode)
 * and defers. It also keeps the session-store accessors for
 * `SessionEntry.loadedTools` until chunk 07 stage two moves them.
 *
 * Per-session loaded tools live in `SessionEntry.loadedTools` on
 * `~/.openclaw/agents/<agentId>/sessions/sessions.json`. The G1 fork
 * extension that adds that field is in `openclaw/src/config/sessions/types.ts`.
 *
 * Reading: `loadSessionStore` is sync, so the prompt builder's tools-phase
 * hook can read loaded tools without becoming async. Writes (from
 * `tools_load` / `tools_manage`) go through `updateSessionStoreEntry` which
 * holds a file lock and merges atomically.
 */

import * as path from "path";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";
import {
  resolveToolVisibilityFromInputs,
  type ResolvedToolVisibility,
  type ToolVisibilityTurnInputs,
} from "openclaw/plugin-sdk/tool-policy";
import { getEffectiveToolsConfig } from "./prompt-config.js";
import type { PromptConfig } from "./prompt-config.js";
import { listTools } from "openclaw/plugin-sdk/easy-tool-registry";
import { getStateDir } from "openclaw/plugin-sdk/easy-paths";
import { shouldUseSpeakBackMode, SPEAK_BACK_TOOL } from "./conversation-modes.js";
import {
  readAgentToolAllowlistSync,
  readAgentToolPolicySync,
} from "./agent-tool-allowlist.js";

// The visibility floor predicates and the resolved shape are the gateway's;
// re-exported so existing importers (the seam and floor tests included) keep
// their import path until chunk 07 stage two moves them too.
export {
  requiresToolLoader,
  requiresOperatorNotifyTool,
  requiresTeammateTool,
  type ResolvedToolVisibility,
} from "openclaw/plugin-sdk/tool-policy";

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
 * This used `skipCache: true` over a stale-read worry (a `tools_load` write
 * followed by a read within the same mtime tick), which cost a full parse of
 * a multi-MB sessions.json on every turn. The worry no longer applies:
 * EasyClaw's store cache validates size as well as mtime, and its write path
 * updates the cache in-process, so a same-process write-then-read is always
 * fresh. `readonlyView` (G1 patch 79973ef) also skips the defensive clone;
 * the store must not be mutated here, so the array is copied before return.
 */
export function getLoadedTools(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) return [];
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    return [...(entry?.loadedTools ?? [])];
  } catch {
    // Missing entry, transient race -- treat as "no extras".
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
  // No existing entry -> update() no-ops without invoking the updater, so
  // added/alreadyPresent stay empty (tools_load is a no-op), as before.
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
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
    if (added.length === 0) return null;
    return { loadedTools: next, updatedAt: Date.now() };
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
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    if (!existing.loadedTools || existing.loadedTools.length === 0) return null;
    const drop = new Set(toolNames);
    const next = existing.loadedTools.filter((n) => {
      if (drop.has(n)) {
        removed.push(n);
        return false;
      }
      return true;
    });
    if (removed.length === 0) return null;
    return { loadedTools: next, updatedAt: Date.now() };
  });
  return { removed };
}

/** Clear all loaded tools for a session (for `tools_manage action=reset`). */
export async function clearLoadedTools(agentId: string, sessionKey: string): Promise<void> {
  if (!agentId || !sessionKey) return;
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    if (!existing.loadedTools || existing.loadedTools.length === 0) return null;
    return { loadedTools: [], updatedAt: Date.now() };
  });
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Gather the plugin-held visibility inputs for the gateway's per-turn allow
 * decider (`resolveTurnAllowList`). The tools phase of the prompt-builder
 * hook hands this over as `toolVisibilityInputs`; the DECISION happens in
 * the gateway at the attempt site. Serialisable (arrays, never Sets).
 * The jail floor (`sandboxFloor`) is the hook's to add: it reads the
 * persisted sandbox allowlist through plugin config paths.
 */
export function gatherToolVisibilityTurnInputs(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ToolVisibilityTurnInputs {
  const allowlist = readAgentToolAllowlistSync(agentId);
  return {
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: allowlist === null ? null : [...allowlist],
    toolPolicy: readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryToolNames: listTools().map((tool) => tool.name),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
  };
}

/**
 * Resolve which tools go into each tier for a given agent and config.
 *
 * Gathers the plugin-held inputs and defers the decision (ordering included)
 * to the gateway resolver -- see the module header.
 */
export function resolveToolVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  isSandbox: boolean = false,
): ResolvedToolVisibility {
  return resolveToolVisibilityFromInputs({
    agentId,
    isSandbox,
    effective: getEffectiveToolsConfig(config, agentId, isSandbox),
    allowlist: readAgentToolAllowlistSync(agentId),
    toolPolicy: readAgentToolPolicySync(agentId),
    loadedTools: getLoadedTools(agentId, sessionKey),
    registryTools: listTools(),
    modeForcedTools: shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [],
  });
}
