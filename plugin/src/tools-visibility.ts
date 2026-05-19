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

import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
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
// Runtime promotion store (agent self-promotion mid-session)
// ---------------------------------------------------------------------------

interface PromotionStore {
  /** Map<sessionKey, Set<toolName>> */
  map: Map<string, Set<string>>;
  /** Sessions whose on-disk file we've already loaded into the in-memory map. */
  loaded: Set<string>;
}

const promotionStore: PromotionStore =
  ((globalThis as any).__toolPromotions ??= { map: new Map(), loaded: new Set() });

// ---------------------------------------------------------------------------
// Disk persistence
// ---------------------------------------------------------------------------
//
// Why persist: the in-memory `promotionStore.map` lives in `globalThis` and
// dies on every gateway restart. A long-lived webchat session that spans a
// restart will see its promoted tools silently disappear -- the agent's
// transcript still says "I loaded these tools" (the original tools_load
// tool_result is in history) but the API tools array no longer carries the
// schemas, so calling them returns "Tool X not found". Confused agents loop.
// Persisting per-session means a restart doesn't lose state.
//
// One small JSON file per session under <stateDir>/promotions/<hash>.json.
// Hash the sessionKey so we don't put filesystem-unfriendly characters in
// filenames. Lazy-load on first read per session, fire-and-forget write on
// every promotion.

interface PersistedPromotions {
  sessionKey: string;
  tools: string[];
  updatedAt: string;
}

function promotionsDir(): string {
  return path.join(getStateDir(), "promotions");
}

function pathFor(sessionKey: string): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
  return path.join(promotionsDir(), `${hash}.json`);
}

function ensureLoadedFromDisk(sessionKey: string): void {
  if (promotionStore.loaded.has(sessionKey)) return;
  promotionStore.loaded.add(sessionKey);
  try {
    const raw = fs.readFileSync(pathFor(sessionKey), "utf-8");
    const data = JSON.parse(raw) as PersistedPromotions;
    if (Array.isArray(data?.tools) && data.tools.length > 0) {
      let set = promotionStore.map.get(sessionKey);
      if (!set) {
        set = new Set();
        promotionStore.map.set(sessionKey, set);
      }
      for (const t of data.tools) {
        if (typeof t === "string") set.add(t);
      }
    }
  } catch {
    // No file yet, or JSON parse failed -- both fine. The session just
    // starts with whatever's in memory (usually nothing).
  }
}

function persistToDisk(sessionKey: string): void {
  const set = promotionStore.map.get(sessionKey);
  if (!set) return;
  const data: PersistedPromotions = {
    sessionKey,
    tools: Array.from(set).sort(),
    updatedAt: new Date().toISOString(),
  };
  // Fire-and-forget. A failed write is annoying but not fatal -- on next
  // restart the session falls back to its (now-empty) in-memory state and
  // self-healing in before_prompt_build re-promotes from message history.
  fs.promises
    .mkdir(promotionsDir(), { recursive: true })
    .then(() => fs.promises.writeFile(pathFor(sessionKey), JSON.stringify(data)))
    .catch((err) => {
      console.warn(`[tools-visibility] persist failed for ${sessionKey}: ${(err as Error).message}`);
    });
}

/** Promote a tool to force-loaded for the current session. */
export function promoteTool(sessionKey: string, toolName: string): { added: string[]; alreadyPresent: string[] } {
  return promoteTools(sessionKey, [toolName]);
}

/**
 * Promote multiple tools at once (e.g. when expanding a toolset). Returns
 * the diff so callers can detect no-op re-promotions and skip the
 * auto-bump (which would otherwise burn a session bump for nothing and
 * render a duplicate "Tools Loaded" card in the UI).
 *
 * Persists to disk so promotions survive gateway restarts.
 */
export function promoteTools(sessionKey: string, toolNames: readonly string[]): { added: string[]; alreadyPresent: string[] } {
  if (toolNames.length === 0) return { added: [], alreadyPresent: [] };
  ensureLoadedFromDisk(sessionKey);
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
  if (added.length > 0) persistToDisk(sessionKey);
  return { added, alreadyPresent };
}

/** Get all promoted tool names for a session. */
export function getPromotedTools(sessionKey: string): Set<string> {
  ensureLoadedFromDisk(sessionKey);
  return promotionStore.map.get(sessionKey) ?? new Set();
}

// ---------------------------------------------------------------------------
// Self-healing: scan recent message history for tools_load results and
// re-promote any names that aren't currently in the session promotion store.
// ---------------------------------------------------------------------------
//
// This is the safety net for two scenarios disk persistence alone doesn't
// cover:
//   1. Sessions that were already in flight before disk persistence shipped.
//   2. The disk write is missed (best-effort fire-and-forget).
//
// We scan the most recent N messages (default 50) for tool_result blocks
// whose toolName === "tools_load", parse the JSON content for the `loaded`
// array, and re-promote any names not already in the session promotion
// store. Idempotent -- promoteTools deduplicates.

const SELF_HEAL_SCAN_MAX_MESSAGES = 80;

export function selfHealFromHistory(sessionKey: string, messages: readonly unknown[]): { restored: string[] } {
  if (!sessionKey || !Array.isArray(messages) || messages.length === 0) {
    return { restored: [] };
  }
  ensureLoadedFromDisk(sessionKey);
  const existing = promotionStore.map.get(sessionKey) ?? new Set<string>();

  const namesFromHistory = new Set<string>();
  // Walk most recent first; cap scan range so we don't hammer huge histories.
  const start = Math.max(0, messages.length - SELF_HEAL_SCAN_MAX_MESSAGES);
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i] as { content?: unknown; message?: { content?: unknown } } | undefined;
    const content = msg?.content ?? msg?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (!block || typeof block !== "object") continue;
      const blockType = block.type;
      if (blockType !== "tool_result" && blockType !== "toolResult") continue;
      // Match either { toolName: "tools_load" } or look at the content body.
      const toolName = (block as { toolName?: string }).toolName;
      if (toolName && toolName !== "tools_load") continue;
      const inner = block.content ?? block.text;
      const text = extractToolResultText(inner);
      if (!text || !text.includes('"loaded"')) continue;
      try {
        const parsed = JSON.parse(text);
        const loaded = parsed?.loaded;
        if (Array.isArray(loaded)) {
          for (const n of loaded) {
            if (typeof n === "string") namesFromHistory.add(n);
          }
        }
      } catch {
        // Not JSON or not the shape we expected -- skip.
      }
    }
  }

  const toRestore = Array.from(namesFromHistory).filter((n) => !existing.has(n));
  if (toRestore.length === 0) return { restored: [] };
  promoteTools(sessionKey, toRestore);
  return { restored: toRestore };
}

function extractToolResultText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts: string[] = [];
    for (const part of value) {
      if (part && typeof part === "object") {
        const t = (part as { text?: unknown }).text;
        if (typeof t === "string") texts.push(t);
      }
    }
    return texts.length > 0 ? texts.join("\n") : null;
  }
  return null;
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

  // Force-loaded = base (configured/default) followed by promoted, deduped.
  //
  // Order matters for prompt-prefix caching. The G1 patch in OpenClaw's
  // attempt.ts honours allow-list order when filtering the tools array,
  // so we emit base tools FIRST (stable per role, same across every
  // session of the agent) and session-promoted tools AFTER (sorted for
  // determinism within a session). That keeps positions 0..N-1 of the
  // wire tools array identical across sessions of the same agent, so
  // OpenAI auto-cache and Anthropic cache_control both stay warm for
  // the shared base prefix even when individual sessions tools_load
  // different extras. See planning/tiered-tools-visibility/README.md.
  const baseNames = effective.forceLoaded;
  const baseSet = new Set(baseNames);
  const promotedSorted = Array.from(promoted).filter((n) => !baseSet.has(n)).sort();
  const forceLoadedNames = new Set<string>([...baseNames, ...promotedSorted]);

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
