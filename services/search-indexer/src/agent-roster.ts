import fs from "node:fs";
import path from "node:path";

// The agents the runtime has registered, read the way the runtime reads them.
//
// Since 2026-06-11 the runtime keeps each agent in its own file,
// `<stateDir>/agents/<id>/agent.json` shaped `{ schemaVersion: 1, agent }`; a
// deleted agent leaves a `.deleted` tombstone and no agent.json, and 1p.json
// carries no `agents.list` at all (runtime/src/config/agent-files.ts). This
// service cannot import that module, so this is a copy of its rule:
// listAgentEntryFiles, composeAgentsListFromFiles, listAgentIds and
// resolveDefaultAgentId. A copy drifts, which is how this service came to read
// the list alone and index one empty `agent:main` on hosts with forty agents.
// runtime/src/config/agent-files.search-indexer-contract.test.ts holds the two
// together by running this reader over files the runtime's own writers made.
//
// This file imports nothing but node built-ins, so that test can load it.
//
// Files are always merged with `agents.list`, the file winning by id. That is
// the runtime's view in its default "only" mode (there is no list) and in
// "dual" (the list is kept in lockstep with the files). Only the emergency
// "off" override reads the list alone, and the difference there is an agent
// deleted while it was set, whose stale file keeps it searchable until the
// override is lifted.
//
// One agent never fails the read. A registration file that exists but cannot
// be read or validated is named in `issues` and its directory in `failedIds`,
// so the caller can keep that agent's last good document and move on. Only an
// agents directory that cannot be listed at all throws, and the caller then
// keeps every agent document it has.
//
// The roster itself stays a faithful copy, so it answers the bootstrap `main`
// whenever the runtime would, including when files exist but none of them
// could be used. `bootstrap` says when that happened, and what the index does
// about it is the caller's policy (sources/player-one.ts).

/** The fields of an agents.list entry this service reads. Everything is optional: files are not schema-checked here. */
export type AgentRosterEntry = {
  id?: string;
  default?: boolean;
  name?: string;
  workspace?: string;
  agentDir?: string;
  emoji?: string;
  identity?: {
    name?: string;
    theme?: string;
    emoji?: string;
    avatar?: string;
  };
};

export type RegisteredAgent = {
  id: string;
  entry: AgentRosterEntry;
  /** The agent.json this registration came from, or undefined for an agents.list entry. */
  filePath?: string;
};

export type AgentRoster = {
  /** In the runtime's composed order: list entries first, then file-only agents by id. */
  agents: RegisteredAgent[];
  defaultId: string;
  /**
   * True when nothing usable is registered, so `agents` is the runtime's
   * bootstrap `main` with no entry behind it. That includes a state dir whose
   * every agent.json is broken: `failedIds` then says the bootstrap answer is
   * a guess, not a fact.
   */
  bootstrap: boolean;
  /** One line per agent file that was skipped, for the run's error summary. */
  issues: string[];
  /** Agent directories whose agent.json exists but could not be used. */
  failedIds: string[];
};

type ComposedEntry = { entry: AgentRosterEntry; filePath?: string };

/** The runtime's DEFAULT_AGENT_ID: the one agent that exists with no registration. */
export const BOOTSTRAP_AGENT_ID = "main";

const AGENT_FILE_BASENAME = "agent.json";
// runtime/src/routing/session-key.ts. The runtime matches ids case-blind, but
// keeps only an id equal to its own lower-cased form.
const VALID_AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function resolveAgentsDir(stateDir: string): string {
  return path.join(stateDir, "agents");
}

export function readAgentRoster(params: { stateDir: string; list?: unknown }): AgentRoster {
  const issues: string[] = [];
  const failedIds: string[] = [];
  const files = readAgentFiles(resolveAgentsDir(params.stateDir), issues, failedIds);
  const list = Array.isArray(params.list) ? (params.list as AgentRosterEntry[]) : [];

  // composeAgentsListFromFiles: no files leaves the list as it is.
  const composed: ComposedEntry[] = files.length === 0 ? list.map((entry) => ({ entry })) : composeWithFiles(list, files);

  // listAgentIds: the bootstrap id answers only when nothing at all is registered.
  if (composed.length === 0) {
    return {
      agents: [{ id: BOOTSTRAP_AGENT_ID, entry: {} }],
      defaultId: BOOTSTRAP_AGENT_ID,
      bootstrap: true,
      issues,
      failedIds,
    };
  }
  const agents: RegisteredAgent[] = [];
  const seen = new Set<string>();
  for (const item of composed) {
    const id = item.entry?.id;
    if (typeof id !== "string" || !isCanonicalAgentId(id) || seen.has(id)) continue;
    seen.add(id);
    agents.push({ id, entry: item.entry, filePath: item.filePath });
  }
  // resolveDefaultAgentId, less its filter on imported (a2a) agents, which lives
  // in a runtime registry this service cannot see.
  const defaultId = (agents.find((agent) => agent.entry.default === true) ?? agents[0])?.id ?? BOOTSTRAP_AGENT_ID;
  return { agents, defaultId, bootstrap: false, issues, failedIds };
}

/** listAgentEntryFiles: one bad file never blocks the rest. */
function readAgentFiles(agentsDir: string, issues: string[], failedIds: string[]): RegisteredAgent[] {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw new Error(`agents_dir_unreadable:${errorCode(error)}`);
  }
  const agents: RegisteredAgent[] = [];
  for (const dirent of [...dirents].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dirent.isDirectory()) continue;
    const filePath = path.join(agentsDir, dirent.name, AGENT_FILE_BASENAME);
    const skip = (reason: string): void => {
      issues.push(`agent_file_invalid:${dirent.name}:${reason}`);
      failedIds.push(dirent.name);
    };
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      // No agent.json is no registration: a deleted agent's tombstone, or an
      // old directory that only holds sessions.
      if (errorCode(error) !== "ENOENT") skip(`unreadable_${errorCode(error)}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      skip("invalid_json");
      continue;
    }
    const agent = isRecord(parsed) ? parsed.agent : undefined;
    if (!isRecord(agent)) {
      skip("missing_agent");
      continue;
    }
    if (typeof agent.id !== "string" || !isCanonicalAgentId(agent.id) || agent.id !== dirent.name) {
      skip("id_mismatch");
      continue;
    }
    agents.push({ id: agent.id, entry: agent as AgentRosterEntry, filePath });
  }
  return agents;
}

/**
 * composeAgentsListFromFiles: a file replaces the list entry with its id in
 * place, and file-only agents are appended sorted by id, except one whose
 * explicit agentDir collides with an agent already composed.
 */
function composeWithFiles(list: AgentRosterEntry[], files: RegisteredAgent[]): ComposedEntry[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const merged = list.map((entry): ComposedEntry => {
    const id = typeof entry?.id === "string" && entry.id ? normalizeAgentId(entry.id) : "";
    const file = id ? byId.get(id) : undefined;
    if (!file) return { entry };
    byId.delete(id);
    return { entry: file.entry, filePath: file.filePath };
  });
  const explicitAgentDirs = new Set<string>();
  for (const { entry } of merged) {
    if (typeof entry?.agentDir === "string") explicitAgentDirs.add(entry.agentDir);
  }
  for (const file of [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const agentDir = file.entry.agentDir;
    if (typeof agentDir === "string") {
      if (explicitAgentDirs.has(agentDir)) continue;
      explicitAgentDirs.add(agentDir);
    }
    merged.push({ entry: file.entry, filePath: file.filePath });
  }
  return merged;
}

/** True for an id the runtime keeps: valid, and already in its normalised form. */
function isCanonicalAgentId(id: string): boolean {
  return VALID_AGENT_ID.test(id) && id === id.toLowerCase();
}

/** runtime/src/routing/session-key.ts normalizeAgentId, which list entries are matched by. */
function normalizeAgentId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return BOOTSTRAP_AGENT_ID;
  if (VALID_AGENT_ID.test(trimmed)) return trimmed.toLowerCase();
  return (
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+/, "")
      .replace(/-+$/, "")
      .slice(0, 64) || BOOTSTRAP_AGENT_ID
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && code ? code : "unknown";
}
