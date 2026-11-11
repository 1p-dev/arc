/**
 * Per-agent structural role label ("title") persistence.
 *
 * `title` is the role label shown alongside a friendly name -- e.g. a
 * designer agent might have `name: "Zoe"` + `title: "Designer"`, rendered
 * as "Zoe, the Designer". Separate from the friendly name so the UI can
 * decide what to show when and operators can change `name` freely without
 * touching what the agent IS.
 *
 * Not stored in 1p.json (runtime strict-schema rejects unknown
 * keys on agent entries). Stored in plugin-state.json under
 * `agentTitle[agentId]`. Pattern mirrors agent-tool-config.ts and the
 * runtime's `agents/sandbox/ownership.ts`; the file is read and written
 * through its one owner (`agent-record/plugin-state-file.ts`).
 */
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { type PluginState, readPluginStateFileSync, updatePluginStateFile } from "../agent-record/plugin-state-file.js";

type TitleMap = Record<string, string>;

/** This section's key in plugin-state.json. */
export const AGENT_TITLE_STATE_KEY = "agentTitle";

// ONE cache per process, on a `Symbol.for` slot like the ownership and
// tool-config caches beside it: the plugin loader evaluates this module a
// second time, and a module variable would leave that copy answering a deleted
// agent's title to the next agent of its id.
const cacheState = resolveGlobalSingleton<{ cache: TitleMap | null }>(
  Symbol.for("player-one.agents.registry.title-cache"),
  () => ({ cache: null }),
);

function parseTitleMap(raw: unknown): TitleMap {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const out: TitleMap = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) {
      out[agentId] = value;
    }
  }
  return out;
}

/**
 * Load the title cache from plugin-state.json. Safe to call repeatedly. A
 * caller that has just written the document hands it in, so the cache is in
 * line with that write without a second read.
 */
export function loadAgentTitleCache(stored: PluginState = readPluginStateFileSync()): void {
  cacheState.cache = parseTitleMap(stored[AGENT_TITLE_STATE_KEY]);
}

/** Get the structural title for an agent, or null if none recorded. */
export function getAgentTitle(agentId: string): string | null {
  if (cacheState.cache === null) {
    loadAgentTitleCache();
  }
  return cacheState.cache?.[agentId] ?? null;
}

/** Snapshot of all title assignments. */
export function getAllAgentTitles(): TitleMap {
  if (cacheState.cache === null) {
    loadAgentTitleCache();
  }
  return { ...cacheState.cache };
}

/**
 * Persist a title for an agent. Overwrites an existing entry. Passing an
 * empty string deletes the entry (null-like semantics). Returns the stored
 * value or null if cleared.
 */
export async function setAgentTitle(agentId: string, title: string): Promise<string | null> {
  if (!agentId) {
    throw new Error("agentId is required");
  }
  const trimmed = title.trim();
  cacheState.cache = await updatePluginStateFile((state) => {
    const map = parseTitleMap(state[AGENT_TITLE_STATE_KEY]);
    if (trimmed.length === 0) {
      if (agentId in map) {
        delete map[agentId];
        state[AGENT_TITLE_STATE_KEY] = map;
      }
      return map;
    }
    map[agentId] = trimmed;
    state[AGENT_TITLE_STATE_KEY] = map;
    return map;
  });
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Build a display label for an agent, merging the optional title with
 * a friendly name. Render rules:
 *   - both      -> "Jake, the Coder"
 *   - title     -> "Coder"
 *   - name      -> "Jake"
 *   - neither   -> fallback (usually `id`)
 *
 * Used server-side where a single string is needed (voice captions,
 * logs). UI has its own renderer that may compose differently.
 */
export function displayAgentLabel(opts: { name?: string | null; title?: string | null; fallback?: string }): string {
  const name = opts.name?.trim() ?? "";
  const title = opts.title?.trim() ?? "";
  if (name && title) {
    return `${name}, the ${title}`;
  }
  if (title) {
    return title;
  }
  if (name) {
    return name;
  }
  return opts.fallback ?? "";
}
