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
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";
import { getEffectiveToolsConfig } from "./prompt-config.js";
import type { PromptConfig } from "./prompt-config.js";
import { getTool, listTools } from "./tool-registry.js";
import { isToolHardExcluded } from "./tool-hard-exclusions.js";
import { getStateDir } from "./tools/debug-utils.js";
import { shouldUseSpeakBackMode, SPEAK_BACK_TOOL } from "./conversation-modes.js";
import {
  readAgentToolAllowlistSync,
  readAgentToolPolicySync,
  type AgentToolPolicy,
} from "./agent-tool-allowlist.js";

const TOOLS_LOAD_NAME = "tools_load";
const TEAMMATE_TOOL_NAME = "teammate";
const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

/**
 * tools_load is the progressive-disclosure entry point. It can only load
 * tools that the stored policy permits, so it must remain visible even when a
 * legacy or user-authored ordinary-agent policy forgot to list the loader.
 */
export function requiresToolLoader(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null = null,
): boolean {
  return (
    Boolean(agentId) &&
    !isSandbox &&
    agentId !== "engram" &&
    agentId !== "passthrough" &&
    !policy?.deny?.includes("*")
  );
}

/**
 * operator_notify is the guaranteed one-way route to the operator: an agent
 * restricted to a public or support surface is exactly the agent that needs an
 * auditable way to raise impersonation or data-export requests (#339). An
 * exclusive `allow` must therefore not remove it, the same way it cannot
 * remove tools_load.
 *
 * The condition IS requiresToolLoader's: ordinary agent, not sandboxed (those
 * carry it on the jail floor instead), not engram or passthrough, and no
 * `deny: ["*"]`, which still yields a toolless agent. Expressed by delegation
 * rather than repetition so the two cannot drift apart; if they ever need to
 * differ, this is the seam to split.
 *
 * This is the layer that DECIDES. The gateway keeps the same rule in
 * requiredRuntimeToolNames (easyclaw/src/agents/pi-tools.ts), but that one
 * protects a tool from the gateway's own policy filter and cannot attach a
 * tool this filter dropped -- which is why #339's first fix did not hold.
 * tests/unit/required-runtime-tools-seam.test.ts fails if the two diverge.
 */
export function requiresOperatorNotifyTool(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null = null,
): boolean {
  return requiresToolLoader(agentId, isSandbox, policy);
}

/** Profile-backed agents are trusted internal participants. An exclusive
 * allowlist denotes a public/support policy and keeps teammate out unless the
 * operator explicitly opted it in. */
export function requiresTeammateTool(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null,
): boolean {
  if (!requiresToolLoader(agentId, isSandbox, policy)) return false;
  return !policy?.allow || policy.allow.includes(TEAMMATE_TOOL_NAME);
}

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
 * session-loaded tools sorted alphabetically. The EasyClaw allow-list-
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
  const allowlist = readAgentToolAllowlistSync(agentId);
  const toolPolicy = readAgentToolPolicySync(agentId);
  // One owner for "no policy can grant this" -- tools_load reads the same
  // module, so the advertisement and the loader cannot tell different stories.
  const isHardExcludedVaultTool = (name: string) =>
    isToolHardExcluded(name, { agentId, isSandbox });
  const isRequiredRuntimeTool = (name: string) =>
    (name === TOOLS_LOAD_NAME && requiresToolLoader(agentId, isSandbox, toolPolicy)) ||
    (name === TEAMMATE_TOOL_NAME && requiresTeammateTool(agentId, isSandbox, toolPolicy)) ||
    (name === OPERATOR_NOTIFY_TOOL_NAME &&
      requiresOperatorNotifyTool(agentId, isSandbox, toolPolicy));
  const isAllowed = (name: string) =>
    !isHardExcludedVaultTool(name) &&
    (isRequiredRuntimeTool(name) || !allowlist || allowlist.has(name));
  const loaded = getLoadedTools(agentId, sessionKey).filter(isAllowed);

  // `"*"` sentinel is retained only as a defensive reader for stale configs.
  // New defaults do not use it: broad specialist surfaces are loaded through
  // named toolsets so the force-loaded role kernel stays small.
  let baseNames = effective.forceLoaded.filter(isAllowed);
  if (baseNames.includes("*")) {
    const explicit = baseNames.filter((n) => n !== "*");
    const explicitSet = new Set(explicit);
    const rest = listTools()
      .map((t) => t.name)
      .filter((n) => !explicitSet.has(n) && isAllowed(n));
    baseNames = [...explicit, ...rest];
  }
  const baseSet = new Set(baseNames);
  const loadedExtra = loaded.filter((n) => !baseSet.has(n)).sort();
  const modeForced = shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_TOOL] : [];
  const forceLoadedNames = new Set<string>([...baseNames, ...loadedExtra, ...modeForced]);

  const hintedNames = new Set(
    effective.hinted.filter((n) => isAllowed(n) && !forceLoadedNames.has(n)),
  );

  const lookup = (name: string) => {
    const entry = getTool(name);
    return { name, description: entry?.description ?? "" };
  };

  const forceLoaded = Array.from(forceLoadedNames).map(lookup);
  const hinted = Array.from(hintedNames).map(lookup);

  const used = new Set<string>([...forceLoadedNames, ...hintedNames]);
  const discoverable = listTools()
    .filter((t) => isAllowed(t.name) && !used.has(t.name))
    .map((t) => ({ name: t.name, description: t.description }));

  return { forceLoaded, hinted, discoverable };
}
