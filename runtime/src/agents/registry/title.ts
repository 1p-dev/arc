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
 * runtime's `agents/sandbox/ownership.ts`.
 */
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";

type TitleMap = Record<string, string>;

let _cache: TitleMap | null = null;

function pluginStatePath(): string {
  return path.join(resolvePlayerOneStateDir(), "plugin-state.json");
}

function readPluginStateSync(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(pluginStatePath(), "utf-8"));
  } catch {
    return {};
  }
}

async function readPluginState(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fsp.readFile(pluginStatePath(), "utf-8"));
  } catch {
    return {};
  }
}

async function writePluginState(state: Record<string, unknown>): Promise<void> {
  await fsp.writeFile(pluginStatePath(), JSON.stringify(state, null, 2) + "\n", "utf-8");
}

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

/** Load the title cache from plugin-state.json. Safe to call repeatedly. */
export function loadAgentTitleCache(): void {
  const state = readPluginStateSync();
  _cache = parseTitleMap(state.agentTitle);
}

/** Get the structural title for an agent, or null if none recorded. */
export function getAgentTitle(agentId: string): string | null {
  if (_cache === null) {
    loadAgentTitleCache();
  }
  return _cache?.[agentId] ?? null;
}

/** Snapshot of all title assignments. */
export function getAllAgentTitles(): TitleMap {
  if (_cache === null) {
    loadAgentTitleCache();
  }
  return { ..._cache };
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
  const state = await readPluginState();
  const map = parseTitleMap(state.agentTitle);
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    if (!(agentId in map)) {
      return null;
    }
    delete map[agentId];
    state.agentTitle = map;
    await writePluginState(state);
    _cache = map;
    return null;
  }
  map[agentId] = trimmed;
  state.agentTitle = map;
  await writePluginState(state);
  _cache = map;
  return trimmed;
}

/** Remove a title for an agent (e.g. when the agent itself is deleted). */
export async function deleteAgentTitle(agentId: string): Promise<void> {
  const state = await readPluginState();
  const map = parseTitleMap(state.agentTitle);
  if (!(agentId in map)) {
    return;
  }
  delete map[agentId];
  state.agentTitle = map;
  await writePluginState(state);
  _cache = map;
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
