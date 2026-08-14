// Per-agent registration files: <state>/agents/<id>/agent.json.
//
// Each file holds ONE agents.list[] entry (same schema), wrapped in
// { schemaVersion, agent }. The composed runtime view merges these files into
// the legacy `agents.list` array at read time (file wins by id), and config
// writes mirror array entries back into the files (upsert only -- the mirror
// NEVER deletes a file, so a writer holding a stale array read cannot
// propagate a lost-update into the file layer; files are the anti-clobber
// backstop). Explicit deletes go through deleteAgentEntryFile.
//
// Why: the agents.list array in openclaw.json is one document mutated by many
// writers -- concurrent read-modify-write cycles silently drop each other's
// entries (arrays merge wholesale), and one malformed entry fails the whole
// strict-schema config, crash-looping the gateway. Per-agent files make
// concurrent creates safe by construction and shrink the blast radius of a
// bad entry to that one agent. See planning/agent-storage/agent-storage-redesign.md.
//
// Gated by OPENCLAW_AGENT_FILES (opt-in: "1"/"true"/"yes"/"on"). When the
// gate is off, or no files exist, every function here is a no-op and
// composeAgentsListFromFiles returns its input untouched (same reference) --
// the legacy behavior is bit-identical.

import fs from "node:fs";
import path from "node:path";
import { agentProfilePath, clearAgentProfileCache } from "../agents/agent-registry.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import type { OpenClawConfig } from "./config.js";
import { resolveStateDir } from "./paths.js";
import { AgentEntrySchema } from "./zod-schema.agent-runtime.js";

export type AgentEntry = NonNullable<NonNullable<OpenClawConfig["agents"]>["list"]>[number];

export const AGENT_FILE_BASENAME = "agent.json";
export const AGENT_FILE_SCHEMA_VERSION = 1;

type AgentFileLogger = Pick<typeof console, "warn">;

export type AgentFilesMode = "off" | "dual" | "only";

/**
 * Per-agent files are THE storage model: the default (env var unset) is
 * "only" -- agents live in `<state>/agents/<id>/agent.json`, openclaw.json
 * carries no agents.list, and the boot migrator moves any legacy array into
 * files automatically (keeping openclaw-agents-backup.json + the .bak ring).
 *
 * OPENCLAW_AGENT_FILES exists only as an explicit emergency override:
 * - "1"/"true"      -> "dual": files authoritative at read, array kept in
 *                      lockstep on disk (use to stage a downgrade -- booting
 *                      dual rematerializes the array from the files).
 * - "0"/"false"/... -> "off": legacy array-only behavior. Only safe after a
 *                      dual boot has rematerialized the array (or after
 *                      restoring agents.list from openclaw-agents-backup.json);
 *                      jumping straight here from "only" hides every agent.
 *
 * Unit-test processes (VITEST set) default to "off" so config fixtures stay
 * hermetic -- composition reads the real state dir, which tests must opt
 * into by setting OPENCLAW_AGENT_FILES explicitly.
 */
export function agentFilesMode(env: NodeJS.ProcessEnv = process.env): AgentFilesMode {
  const raw = (env.OPENCLAW_AGENT_FILES ?? "").trim().toLowerCase();
  if (raw === "only" || raw === "files-only") return "only";
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return "dual";
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return "off";
  return env.VITEST ? "off" : "only";
}

export function agentFilesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentFilesMode(env) !== "off";
}

/**
 * In "only" mode the on-disk openclaw.json carries no agents.list -- entries
 * live in the per-agent files. Returns the input untouched in other modes or
 * when there is no list to strip.
 */
export function stripAgentsListForDisk(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): OpenClawConfig {
  if (agentFilesMode(env) !== "only") {
    return cfg;
  }
  if (!cfg.agents || !Array.isArray(cfg.agents.list)) {
    return cfg;
  }
  const agents = { ...cfg.agents };
  delete agents.list;
  return { ...cfg, agents };
}

export function resolveAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "agents");
}

/**
 * Cheap change-detector for the agent-files layer, for callers that cache a
 * COMPOSED config (see configSnapshotCache in io.ts).
 *
 * The composed `agents.list` depends on `<state>/agents/<id>/agent.json`, but a
 * config-file cache keyed on openclaw.json alone cannot see those: creating or
 * deleting an agent leaves openclaw.json byte-stable, so a cached snapshot
 * keeps serving the old roster until something else happens to touch the config
 * -- which is how a newly created agent stays invisible to a running gateway.
 *
 * Creating or removing an agent adds or removes `<state>/agents/<id>/`, which
 * moves the AGENTS DIRECTORY's own mtime. Statting that one directory therefore
 * catches every add and remove for a single extra syscall per config read. In-
 * place edits of an existing agent.json do not move it, and do not need to:
 * those go through writeAgentEntryFileIfChanged, which is in-process and
 * already invalidates the config caches on the write path.
 */
export function agentsDirFingerprint(
  env: NodeJS.ProcessEnv = process.env,
  statSync: (p: string) => { mtimeMs: number; size: number } = fs.statSync,
): string | null {
  if (!agentFilesEnabled(env)) {
    return null;
  }
  try {
    const st = statSync(resolveAgentsDir(env));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    // No agents dir yet (fresh install). Stable sentinel: it becomes a real
    // fingerprint as soon as the directory appears, which invalidates.
    return "absent";
  }
}

export function agentFilePath(agentId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAgentsDir(env), agentId, AGENT_FILE_BASENAME);
}

/**
 * Deletion tombstone: `<agentsDir>/<id>/.deleted`. The mirror is upsert-only
 * by design (a stale agents.list must never DELETE agents), but that means a
 * config write carrying a list composed BEFORE a deletion silently
 * re-materialises the deleted agent's file. The tombstone closes that race:
 * deletion writes it, the mirror refuses to re-create a tombstoned file, and
 * intentional re-creation (agent_create for the same id) clears it first.
 */
export function agentDeletionTombstonePath(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveAgentsDir(env), agentId, ".deleted");
}

export function writeAgentDeletionTombstone(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const id = normalizeAgentId(agentId);
  if (!id) {
    return;
  }
  const p = agentDeletionTombstonePath(id, env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${new Date().toISOString()}\n`, "utf-8");
}

export function clearAgentDeletionTombstone(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const id = normalizeAgentId(agentId);
  if (!id) {
    return;
  }
  try {
    fs.unlinkSync(agentDeletionTombstonePath(id, env));
  } catch {
    // no tombstone -- fine
  }
}

export function hasAgentDeletionTombstone(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    fs.statSync(agentDeletionTombstonePath(agentId, env));
    return true;
  } catch {
    return false;
  }
}

export type AgentEntryFileReadResult = {
  entries: AgentEntry[];
  issues: string[];
};

/**
 * Scan <state>/agents/<dir>/agent.json. Invalid files (bad JSON, schema
 * failure, id/dir mismatch) are skipped with an issue string -- one bad file
 * must never prevent the rest of the platform from loading.
 */
export function listAgentEntryFiles(
  env: NodeJS.ProcessEnv = process.env,
): AgentEntryFileReadResult {
  const result: AgentEntryFileReadResult = { entries: [], issues: [] };
  const agentsDir = resolveAgentsDir(env);
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) {
      continue;
    }
    const filePath = path.join(agentsDir, dirent.name, AGENT_FILE_BASENAME);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue; // no agent.json in this dir -- normal for unmigrated agents
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      result.issues.push(`${filePath}: invalid JSON (${String(err)})`);
      continue;
    }
    const wrapper = parsed as { schemaVersion?: unknown; agent?: unknown };
    if (typeof wrapper !== "object" || wrapper === null || wrapper.agent === undefined) {
      result.issues.push(`${filePath}: missing "agent" field`);
      continue;
    }
    const validated = AgentEntrySchema.safeParse(wrapper.agent);
    if (!validated.success) {
      const detail = validated.error.issues
        .map((iss) => `${iss.path.join(".") || "<root>"}: ${iss.message}`)
        .join("; ");
      result.issues.push(`${filePath}: schema validation failed (${detail})`);
      continue;
    }
    const entry = validated.data as AgentEntry;
    const canonicalEntryId = normalizeAgentId(entry.id);
    if (
      !isValidAgentId(entry.id) ||
      !isValidAgentId(dirent.name) ||
      entry.id !== canonicalEntryId ||
      dirent.name !== canonicalEntryId
    ) {
      result.issues.push(
        `${filePath}: agent id "${entry.id}" does not match directory "${dirent.name}"`,
      );
      continue;
    }
    result.entries.push(entry);
  }
  return result;
}

/**
 * Merge per-agent files into cfg.agents.list. File wins by id (replaced in
 * place, array order preserved); file-only agents are appended sorted by id.
 * Returns the input untouched (same reference) when the gate is off or no
 * files exist, so legacy behavior stays bit-identical.
 */
export function composeAgentsListFromFiles(
  cfg: OpenClawConfig,
  opts: { env?: NodeJS.ProcessEnv; logger?: AgentFileLogger } = {},
): OpenClawConfig {
  const env = opts.env ?? process.env;
  if (!agentFilesEnabled(env)) {
    return cfg;
  }
  const { entries, issues } = listAgentEntryFiles(env);
  for (const issue of issues) {
    opts.logger?.warn(`agent-files: skipping invalid agent file -- ${issue}`);
  }
  if (entries.length === 0) {
    return cfg;
  }

  const list = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  const byId = new Map<string, AgentEntry>();
  for (const entry of entries) {
    byId.set(normalizeAgentId(entry.id), entry);
  }

  const merged: AgentEntry[] = list.map((arrayEntry) => {
    const id = arrayEntry?.id ? normalizeAgentId(arrayEntry.id) : "";
    const fileEntry = id ? byId.get(id) : undefined;
    if (fileEntry) {
      byId.delete(id);
      return structuredClone(fileEntry);
    }
    return arrayEntry;
  });

  // File-only agents (not in the array). Guard the one duplicate vector that
  // would crash config load (DuplicateAgentDirError): an explicit agentDir
  // colliding with an existing entry's. Shared WORKSPACES are legitimate
  // (e.g. a voice agent riding the main agent's workspace) and the gateway
  // allows them -- do not block on workspace. Id collisions are handled by
  // the replace above; default agentDirs derive from the id so they cannot
  // collide across distinct ids.
  const explicitAgentDirs = new Set<string>();
  for (const entry of merged) {
    if (typeof entry?.agentDir === "string") explicitAgentDirs.add(entry.agentDir);
  }
  const fileOnly = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of fileOnly) {
    if (typeof entry.agentDir === "string" && explicitAgentDirs.has(entry.agentDir)) {
      opts.logger?.warn(
        `agent-files: skipping file-only agent "${entry.id}" -- its agentDir collides with another agent`,
      );
      continue;
    }
    if (typeof entry.agentDir === "string") explicitAgentDirs.add(entry.agentDir);
    merged.push(structuredClone(entry));
  }

  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      list: merged,
    },
  };
}

function serializeAgentFile(entry: AgentEntry): string {
  return `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent: entry }, null, 2)}\n`;
}

/**
 * Atomically write one agent's file if its content changed. Returns true when
 * a write happened. Creates the agent dir if needed.
 */
export function writeAgentEntryFileIfChanged(
  entry: AgentEntry,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const id = normalizeAgentId(entry.id);
  if (!id) {
    return false;
  }
  const filePath = agentFilePath(id, env);
  const next = serializeAgentFile(entry);
  try {
    const current = fs.readFileSync(filePath, "utf-8");
    if (current === next) {
      return false;
    }
  } catch {
    // Missing or unreadable. Before writing, honour a deletion tombstone: a
    // missing file + tombstone means the agent was DELETED, and this entry is
    // a stale list from a config composed before the deletion (the mirror
    // fires on every writeConfigFile, from any process, without the plugin's
    // config lock). Re-creating it here would silently resurrect the agent.
    if (hasAgentDeletionTombstone(id, env)) {
      return false;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, next, "utf-8");
  fs.renameSync(tmp, filePath);
  return true;
}

/**
 * Remove one agent's file. The only deletion path -- the mirror never deletes.
 * Also drops the deletion tombstone: without it, the next writeConfigFile
 * from ANY process holding a config composed before this deletion would
 * re-materialise the file via the upsert-only mirror. Intentional re-creation
 * (agents.create / agent_create) clears the tombstone first.
 */
export function deleteAgentEntryFile(agentId: string, env: NodeJS.ProcessEnv = process.env): void {
  const id = normalizeAgentId(agentId);
  if (!id) {
    return;
  }
  try {
    fs.unlinkSync(agentFilePath(id, env));
  } catch {
    // already gone -- fine
  }
  try {
    writeAgentDeletionTombstone(id, env);
  } catch {
    // best-effort: a missing tombstone only re-opens the (narrow) stale-write race
  }
  // Remove the agent's capability card alongside its registration. Both are
  // per-agent files under <state>/agents/<id>/, and a surviving profile.json
  // is inherited wholesale -- role, domain, strengths, search keywords -- by
  // the next agent created with the same id. resolveAgentDir points at
  // <state>/agents/<id>/agent, one level below this file, so callers that trash
  // the agent dir do NOT remove it.
  try {
    fs.unlinkSync(agentProfilePath(id, env));
  } catch {
    // no card (built-ins, or already gone) -- fine
  }
  // Drop any cached profile for the deleted agent. The registry revalidates by
  // stat on every read, so this is belt-and-braces -- it closes the window
  // where a recreated agent lands on the same path within one mtime tick at an
  // identical size.
  clearAgentProfileCache(id);
}

/**
 * Upsert-only mirror: sync every agents.list entry of the given config into
 * its per-agent file. Never deletes files (a stale array must not be able to
 * remove agents from the file layer). Best-effort by design -- a mirror
 * failure must never fail the config write that triggered it.
 */
export function syncAgentEntryFilesBestEffort(
  cfg: OpenClawConfig,
  opts: { env?: NodeJS.ProcessEnv; logger?: AgentFileLogger } = {},
): number {
  const env = opts.env ?? process.env;
  if (!agentFilesEnabled(env)) {
    return 0;
  }
  const list = Array.isArray(cfg.agents?.list) ? cfg.agents.list : [];
  let written = 0;
  for (const entry of list) {
    if (!entry?.id) {
      continue;
    }
    try {
      if (writeAgentEntryFileIfChanged(entry, env)) {
        written += 1;
      }
    } catch (err) {
      opts.logger?.warn(`agent-files: failed to mirror agent "${entry.id}": ${String(err)}`);
    }
  }
  return written;
}
