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
// Why: the agents.list array in 1p.json is one document mutated by many
// writers -- concurrent read-modify-write cycles silently drop each other's
// entries (arrays merge wholesale), and one malformed entry fails the whole
// strict-schema config, crash-looping the runtime. Per-agent files make
// concurrent creates safe by construction and shrink the blast radius of a
// bad entry to that one agent. See private-repo/1p/plans/agent-storage/sections/01-per-agent-files.md.
//
// Gated by PLAYER_ONE_AGENT_FILES (opt-in: "1"/"true"/"yes"/"on"). When the
// gate is off, or no files exist, every function here is a no-op and
// composeAgentsListFromFiles returns its input untouched (same reference) --
// the legacy behavior is bit-identical.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agentProfilePath, clearAgentProfileCache } from "../agents/agent-registry.js";
import { resolveConfigHome } from "../canon/config-path.js";
import { normalizeLegacyAgentEntryPaths } from "../canon/legacy-names.js";
import { resolvePlayerOneAgentsDir } from "../canon/paths.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PlayerOneConfig } from "./config.js";
import { retiredMemorySearchSettingsInAgentEntry, withoutRetiredAgentEntryKeys } from "./retired-memory-search-keys.js";
import { assertConfigWriteLeaseForPath, ConfigWriteConflictError, type ConfigWriteLease } from "./write-transaction.js";
import { AgentEntrySchema } from "./zod-schema.agent-runtime.js";

export type AgentEntry = NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number];

export type ConfigCommittedOptions = {
  /** When false, only caches that already hold a last-good value refresh. */
  seedWhenCold: boolean;
};

type ConfigCommittedListener = (
  configPath: string,
  config: Record<string, unknown>,
  generation: number,
  options: ConfigCommittedOptions,
) => void;

const CONFIG_SOURCE_GENERATION_KEY = Symbol.for("player-one.config.source-generation");
const CONFIG_COMMITTED_LISTENERS_KEY = Symbol.for("player-one.config.committed-listeners");

function configSourceGenerationState(): { generation: number } {
  return resolveGlobalSingleton<{ generation: number }>(CONFIG_SOURCE_GENERATION_KEY, () => ({
    generation: 0,
  }));
}

function configCommittedListeners(): Map<symbol, ConfigCommittedListener> {
  return resolveGlobalSingleton<{ listeners: Map<symbol, ConfigCommittedListener> }>(
    CONFIG_COMMITTED_LISTENERS_KEY,
    () => ({ listeners: new Map() }),
  ).listeners;
}

/** Record that this process committed a config or agent-file write. */
export function noteConfigSourcesChanged(): void {
  configSourceGenerationState().generation += 1;
}

/** Process-wide monotonic counter bumped on every committed config or agent-file write. */
export function getConfigSourcesGeneration(): number {
  return configSourceGenerationState().generation;
}

/**
 * Register a listener (keyed by a process-wide Symbol so multiple module graphs
 * share one slot) invoked synchronously after a valid composed config commits.
 */
export function onConfigCommitted(key: symbol, listener: ConfigCommittedListener): void {
  configCommittedListeners().set(key, listener);
}

/** True when at least one cache has registered for committed-config notifications. */
export function hasConfigCommittedListeners(): boolean {
  return configCommittedListeners().size > 0;
}

/** Notify registered caches of a newly committed composed config at the current generation. */
export function notifyConfigCommitted(
  configPath: string,
  composedConfig: Record<string, unknown>,
  options: ConfigCommittedOptions,
): void {
  const generation = getConfigSourcesGeneration();
  for (const listener of configCommittedListeners().values()) {
    try {
      listener(configPath, composedConfig, generation, options);
    } catch {
      // Never let a cache listener break a committed config write.
    }
  }
}

export const AGENT_FILE_BASENAME = "agent.json";
export const AGENT_FILE_SCHEMA_VERSION = 1;

type AgentFileLogger = Pick<typeof console, "warn">;

export type AgentFilesMode = "off" | "dual" | "only";

/**
 * Per-agent files are THE storage model: the default (env var unset) is
 * "only" -- agents live in `<state>/agents/<id>/agent.json`, 1p.json
 * carries no agents.list, and the boot migrator moves any legacy array into
 * files automatically (keeping player-one-agents-backup.json + the .bak ring).
 *
 * PLAYER_ONE_AGENT_FILES exists only as an explicit emergency override:
 * - "1"/"true"      -> "dual": files authoritative at read, array kept in
 *                      lockstep on disk (use to stage a downgrade -- booting
 *                      dual rematerializes the array from the files).
 * - "0"/"false"/... -> "off": legacy array-only behavior. Only safe after a
 *                      dual boot has rematerialized the array (or after
 *                      restoring agents.list from player-one-agents-backup.json);
 *                      jumping straight here from "only" hides every agent.
 *
 * Unit-test processes (VITEST set) default to "off" so config fixtures stay
 * hermetic -- composition reads the real state dir, which tests must opt
 * into by setting PLAYER_ONE_AGENT_FILES explicitly.
 */
export function agentFilesMode(env: NodeJS.ProcessEnv = process.env): AgentFilesMode {
  const raw = (env.PLAYER_ONE_AGENT_FILES ?? "").trim().toLowerCase();
  if (raw === "only" || raw === "files-only") {
    return "only";
  }
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
    return "dual";
  }
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return "off";
  }
  return env.VITEST ? "off" : "only";
}

/**
 * An agent file's entry as the strict schema reads it: this build's path
 * spellings (ruling 45), and without the retired `memorySearch`, so an agent
 * whose file still carries it loads with the setting gone instead of being
 * skipped as invalid (config/retired-memory-search-keys.ts).
 */
function readableAgentEntry(entry: unknown): unknown {
  return withoutRetiredAgentEntryKeys(normalizeLegacyAgentEntryPaths(entry, resolveConfigHome()));
}

export function agentFilesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentFilesMode(env) !== "off";
}

/**
 * In "only" mode the on-disk 1p.json carries no agents.list -- entries
 * live in the per-agent files. Returns the input untouched in other modes or
 * when there is no list to strip.
 */
export function stripAgentsListForDisk(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): PlayerOneConfig {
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
  return resolvePlayerOneAgentsDir(env);
}

/**
 * Cheap change-detector for the agent-files layer, for callers that cache a
 * COMPOSED config (see configSnapshotCache in io.ts).
 *
 * The composed `agents.list` depends on `<state>/agents/<id>/agent.json`, but a
 * config-file cache keyed on 1p.json alone cannot see those: creating or
 * deleting an agent leaves 1p.json byte-stable, so a cached snapshot
 * keeps serving the old roster until something else happens to touch the config
 * -- which is how a newly created agent stays invisible to a running runtime.
 *
 * The AGENTS DIRECTORY's own mtime moves when `<state>/agents/<id>/` is first
 * created, so statting that one directory catches a new agent for a single
 * extra syscall per config read. A delete leaves `<id>/` behind with a
 * `.deleted` tombstone, and re-creating that id reuses it, so neither moves
 * it; in this process the write generation in config-source-key.ts catches
 * them, and from another process nothing does until 1p.json or that
 * generation moves. In-place edits of an existing agent.json do not move it
 * either: those go through writeAgentEntryFileIfChanged, which is in-process
 * and already invalidates the config caches on the write path.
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

function updateFramedHash(hash: crypto.Hash, label: string, value: string | Buffer): void {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf-8");
  hash.update(`${label.length}:${label}:${bytes.length}:`, "utf-8");
  hash.update(bytes);
  hash.update(";", "utf-8");
}

/**
 * Strong identity for every file-backed config source. Unlike the cheap cache
 * fingerprint above, this catches in-place same-size/same-mtime edits and
 * tombstone changes made by another process.
 */
export type AgentFilesSourceState = {
  mode: AgentFilesMode;
  hash: string;
  hasConfigSources: boolean;
};

type AgentFilesSourceSnapshot = {
  state: AgentFilesSourceState;
  canonicalAgentsDir: string;
  agentsDirExists: boolean;
  sources: Map<string, Buffer | null>;
};

function hashAgentFilesSourceSnapshot(params: {
  mode: AgentFilesMode;
  canonicalAgentsDir: string;
  agentsDirExists: boolean;
  sources: ReadonlyMap<string, Buffer | null>;
}): AgentFilesSourceState {
  const hash = crypto.createHash("sha256");
  updateFramedHash(hash, "format", "agent-files-v1");
  updateFramedHash(hash, "mode", params.mode);
  if (params.mode === "off") {
    return { mode: params.mode, hash: hash.digest("hex"), hasConfigSources: false };
  }
  updateFramedHash(hash, "agents-root-path", params.canonicalAgentsDir);
  if (!params.agentsDirExists) {
    updateFramedHash(hash, "agents-dir", "absent");
    return { mode: params.mode, hash: hash.digest("hex"), hasConfigSources: false };
  }

  updateFramedHash(hash, "agents-dir", "present");
  let hasConfigSources = false;
  const agentNames = [
    ...new Set(
      [...params.sources.keys()].map((sourcePath) => {
        return path.basename(path.dirname(sourcePath));
      }),
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  for (const name of agentNames) {
    updateFramedHash(hash, "agent-dir", name);
    for (const basename of [AGENT_FILE_BASENAME, ".deleted"] as const) {
      const sourcePath = path.join(params.canonicalAgentsDir, name, basename);
      const raw = params.sources.get(sourcePath) ?? null;
      updateFramedHash(hash, "source-kind", basename);
      updateFramedHash(hash, "source-path", sourcePath);
      if (raw === null) {
        updateFramedHash(hash, "source-exists", "0");
      } else {
        hasConfigSources = true;
        updateFramedHash(hash, "source-exists", "1");
        updateFramedHash(hash, "source-raw", raw);
      }
    }
  }
  return { mode: params.mode, hash: hash.digest("hex"), hasConfigSources };
}

function readAgentFilesSourceSnapshot(
  env: NodeJS.ProcessEnv = process.env,
  fsModule: typeof fs = fs,
): AgentFilesSourceSnapshot {
  const mode = agentFilesMode(env);
  const agentsDir = resolveAgentsDir(env);
  let canonicalAgentsDir: string;
  try {
    canonicalAgentsDir = fsModule.realpathSync(agentsDir);
  } catch {
    try {
      canonicalAgentsDir = path.join(fsModule.realpathSync(path.dirname(agentsDir)), path.basename(agentsDir));
    } catch {
      canonicalAgentsDir = path.resolve(agentsDir);
    }
  }
  if (mode === "off") {
    const sources = new Map<string, Buffer | null>();
    return {
      state: hashAgentFilesSourceSnapshot({
        mode,
        canonicalAgentsDir,
        agentsDirExists: false,
        sources,
      }),
      canonicalAgentsDir,
      agentsDirExists: false,
      sources,
    };
  }

  let dirs: fs.Dirent[];
  try {
    dirs = fsModule.readdirSync(agentsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const sources = new Map<string, Buffer | null>();
      return {
        state: hashAgentFilesSourceSnapshot({
          mode,
          canonicalAgentsDir,
          agentsDirExists: false,
          sources,
        }),
        canonicalAgentsDir,
        agentsDirExists: false,
        sources,
      };
    }
    throw error;
  }

  const names = dirs
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));
  const sources = new Map<string, Buffer | null>();
  for (const name of names) {
    for (const basename of [AGENT_FILE_BASENAME, ".deleted"] as const) {
      const filePath = path.join(agentsDir, name, basename);
      const canonicalPath = path.join(canonicalAgentsDir, name, basename);
      try {
        const raw = fsModule.readFileSync(filePath);
        sources.set(canonicalPath, raw);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          sources.set(canonicalPath, null);
          continue;
        }
        throw error;
      }
    }
  }
  return {
    state: hashAgentFilesSourceSnapshot({
      mode,
      canonicalAgentsDir,
      agentsDirExists: true,
      sources,
    }),
    canonicalAgentsDir,
    agentsDirExists: true,
    sources,
  };
}

export function readAgentFilesSourceState(
  env: NodeJS.ProcessEnv = process.env,
  fsModule: typeof fs = fs,
): AgentFilesSourceState {
  return readAgentFilesSourceSnapshot(env, fsModule).state;
}

export function agentFilesSourceHash(env: NodeJS.ProcessEnv = process.env, fsModule: typeof fs = fs): string {
  return readAgentFilesSourceState(env, fsModule).hash;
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
export function agentDeletionTombstonePath(agentId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAgentsDir(env), agentId, ".deleted");
}

export function writeAgentDeletionTombstone(agentId: string, env: NodeJS.ProcessEnv = process.env): void {
  const id = normalizeAgentId(agentId);
  if (!id) {
    return;
  }
  const p = agentDeletionTombstonePath(id, env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${new Date().toISOString()}\n`, "utf-8");
}

export function clearAgentDeletionTombstone(agentId: string, env: NodeJS.ProcessEnv = process.env): void {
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

export function hasAgentDeletionTombstone(agentId: string, env: NodeJS.ProcessEnv = process.env): boolean {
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
  /**
   * The retired settings the reader dropped from the files before validating
   * them, as config paths (`agents.list[<id>].memorySearch.remote.apiKey`),
   * never a value. A file keeps them until its agent is next written, so the
   * re-add check reads them here (gateway/provider-readd-notice.ts).
   */
  retired: string[];
};

type CachedAgentEntryFile = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
  dirName: string;
  entry?: AgentEntry;
  issue?: string;
  retired: string[];
};

type CachedAgentsDirList = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
  dirNames: string[];
};

const agentEntryFileCache = new Map<string, CachedAgentEntryFile>();
const agentsDirListCache = new Map<string, CachedAgentsDirList>();

/** Drop cached per-agent file reads and directory listings (in-process writes / test isolation). */
export function clearAgentEntryFilesCache(filePath?: string): void {
  if (filePath === undefined) {
    agentEntryFileCache.clear();
    agentsDirListCache.clear();
    return;
  }
  agentEntryFileCache.delete(filePath);
  agentsDirListCache.delete(path.dirname(path.dirname(filePath)));
}

function statSignatureMatches(
  cached: { mtimeMs: number; size: number; ctimeMs: number; ino: number },
  stat: fs.Stats,
): boolean {
  return (
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  );
}

function parseAgentEntryFile(
  filePath: string,
  dirName: string,
  raw: string,
): Omit<CachedAgentEntryFile, "mtimeMs" | "size" | "ctimeMs" | "ino"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { dirName, issue: `${filePath}: invalid JSON (${String(err)})`, retired: [] };
  }
  const wrapper = parsed as { schemaVersion?: unknown; agent?: unknown };
  if (typeof wrapper !== "object" || wrapper === null || wrapper.agent === undefined) {
    return { dirName, issue: `${filePath}: missing "agent" field`, retired: [] };
  }
  const validated = AgentEntrySchema.safeParse(readableAgentEntry(wrapper.agent));
  if (!validated.success) {
    const detail = validated.error.issues.map((iss) => `${iss.path.join(".") || "<root>"}: ${iss.message}`).join("; ");
    return { dirName, issue: `${filePath}: schema validation failed (${detail})`, retired: [] };
  }
  const entry = validated.data as AgentEntry;
  const canonicalEntryId = normalizeAgentId(entry.id);
  if (
    !isValidAgentId(entry.id) ||
    !isValidAgentId(dirName) ||
    entry.id !== canonicalEntryId ||
    dirName !== canonicalEntryId
  ) {
    return {
      dirName,
      issue: `${filePath}: agent id "${entry.id}" does not match directory "${dirName}"`,
      retired: [],
    };
  }
  return {
    dirName,
    entry,
    retired: retiredMemorySearchSettingsInAgentEntry(entry.id, wrapper.agent),
  };
}

function readCachedAgentEntryFile(
  filePath: string,
  dirName: string,
  fsModule: typeof fs,
): Omit<CachedAgentEntryFile, "mtimeMs" | "size" | "ctimeMs" | "ino"> | null {
  const useCache = fsModule === fs;
  if (useCache) {
    let stat: fs.Stats;
    try {
      stat = fsModule.statSync(filePath);
    } catch {
      agentEntryFileCache.delete(filePath);
      return null;
    }
    const cached = agentEntryFileCache.get(filePath);
    if (cached && cached.dirName === dirName && statSignatureMatches(cached, stat)) {
      return cached;
    }
    let raw: string;
    try {
      raw = fsModule.readFileSync(filePath, "utf-8");
    } catch {
      agentEntryFileCache.delete(filePath);
      return null;
    }
    const parsed = parseAgentEntryFile(filePath, dirName, raw);
    agentEntryFileCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      ...parsed,
    });
    return parsed;
  }

  let raw: string;
  try {
    raw = fsModule.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
  return parseAgentEntryFile(filePath, dirName, raw);
}

function listAgentDirNames(agentsDir: string, fsModule: typeof fs): string[] | null {
  const useCache = fsModule === fs;
  if (useCache) {
    let dirStat: fs.Stats;
    try {
      dirStat = fsModule.statSync(agentsDir);
    } catch {
      agentsDirListCache.delete(agentsDir);
      return null;
    }
    const cached = agentsDirListCache.get(agentsDir);
    if (cached && statSignatureMatches(cached, dirStat)) {
      return cached.dirNames;
    }
    let dirs: fs.Dirent[];
    try {
      dirs = fsModule.readdirSync(agentsDir, { withFileTypes: true });
    } catch {
      agentsDirListCache.delete(agentsDir);
      return null;
    }
    const dirNames = dirs.filter((dirent) => dirent.isDirectory()).map((dirent) => dirent.name);
    agentsDirListCache.set(agentsDir, {
      mtimeMs: dirStat.mtimeMs,
      size: dirStat.size,
      ctimeMs: dirStat.ctimeMs,
      ino: dirStat.ino,
      dirNames,
    });
    return dirNames;
  }

  try {
    return fsModule
      .readdirSync(agentsDir, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name);
  } catch {
    return null;
  }
}

/**
 * Scan <state>/agents/<dir>/agent.json. Invalid files (bad JSON, schema
 * failure, id/dir mismatch) are skipped with an issue string -- one bad file
 * must never prevent the rest of the platform from loading.
 */
export function listAgentEntryFiles(
  env: NodeJS.ProcessEnv = process.env,
  fsModule: typeof fs = fs,
): AgentEntryFileReadResult {
  const result: AgentEntryFileReadResult = { entries: [], issues: [], retired: [] };
  const agentsDir = resolveAgentsDir(env);
  const dirNames = listAgentDirNames(agentsDir, fsModule);
  if (!dirNames) {
    return result;
  }
  for (const dirName of dirNames) {
    const filePath = path.join(agentsDir, dirName, AGENT_FILE_BASENAME);
    const parsed = readCachedAgentEntryFile(filePath, dirName, fsModule);
    if (!parsed) {
      continue; // no agent.json in this dir -- normal for unmigrated agents
    }
    if (parsed.issue) {
      result.issues.push(parsed.issue);
      continue;
    }
    if (parsed.entry) {
      result.entries.push(structuredClone(parsed.entry));
      result.retired.push(...parsed.retired);
    }
  }
  return result;
}

/**
 * Read ONE agent's registration file and return the inner `agent` entry, or
 * undefined if absent, unreadable, invalid, or not the agent the directory
 * names. The targeted counterpart to listAgentEntryFiles for callers that hold
 * an agent id but no config object -- the tools-phase prompt hook, whose ctx
 * carries no config, so composing ctx.config there can never resolve a
 * file-backed agent. A bad file is the caller's non-answer, not an error.
 */
export function readAgentEntryFile(agentId: string, env: NodeJS.ProcessEnv = process.env): AgentEntry | undefined {
  if (!isValidAgentId(agentId) || agentId !== normalizeAgentId(agentId)) {
    return undefined;
  }
  const parsed = readCachedAgentEntryFile(agentFilePath(agentId, env), agentId, fs);
  if (!parsed || parsed.issue || !parsed.entry || parsed.entry.id !== agentId) {
    return undefined;
  }
  return structuredClone(parsed.entry);
}

/**
 * Merge per-agent files into cfg.agents.list. File wins by id (replaced in
 * place, array order preserved); file-only agents are appended sorted by id.
 * Returns the input untouched (same reference) when the gate is off or no
 * files exist, so legacy behavior stays bit-identical.
 */
export function composeAgentsListFromFiles(
  cfg: PlayerOneConfig,
  opts: { env?: NodeJS.ProcessEnv; logger?: AgentFileLogger; fsModule?: typeof fs } = {},
): PlayerOneConfig {
  const env = opts.env ?? process.env;
  if (!agentFilesEnabled(env)) {
    return cfg;
  }
  const { entries, issues } = listAgentEntryFiles(env, opts.fsModule ?? fs);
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
  // (e.g. a voice agent riding the main agent's workspace) and the runtime
  // allows them -- do not block on workspace. Id collisions are handled by
  // the replace above; default agentDirs derive from the id so they cannot
  // collide across distinct ids.
  const explicitAgentDirs = new Set<string>();
  for (const entry of merged) {
    if (typeof entry?.agentDir === "string") {
      explicitAgentDirs.add(entry.agentDir);
    }
  }
  const fileOnly = [...byId.values()].toSorted((a, b) => a.id.localeCompare(b.id));
  for (const entry of fileOnly) {
    if (typeof entry.agentDir === "string" && explicitAgentDirs.has(entry.agentDir)) {
      opts.logger?.warn(
        `agent-files: skipping file-only agent "${entry.id}" -- its agentDir collides with another agent`,
      );
      continue;
    }
    if (typeof entry.agentDir === "string") {
      explicitAgentDirs.add(entry.agentDir);
    }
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

type CapturedAgentFile = {
  path: string;
  existed: boolean;
  data?: Buffer;
  mode?: number;
};

type StagedAgentFileMutation = {
  before: CapturedAgentFile;
  after: CapturedAgentFile;
};

/**
 * One agent file this transaction actually changed, for the write's audit line.
 * The invisibility was half the damage in #663: the root document stays
 * byte-identical in files-only mode, so nothing rotated a `.bak` and no
 * `Config overwrite:` line was emitted while an agent's registration was
 * replaced by a stub.
 */
export type AgentFileMutationRecord = {
  id: string;
  action: "create" | "write" | "delete";
  /** Keys kept from the file because this roster was not authoritative for it. */
  preservedKeys: string[];
  /** Keys the file had and this (authoritative) writer dropped. */
  removedKeys: string[];
};

export type AgentFileTransactionStage = {
  changed: boolean;
  /** Empty unless a file's bytes actually moved. */
  records: AgentFileMutationRecord[];
  commit: () => void;
  rollback: () => void;
};

function canonicalAgentEntries(config: PlayerOneConfig): Map<string, AgentEntry> | null {
  if (!Array.isArray(config.agents?.list)) {
    return null;
  }
  const entries = new Map<string, AgentEntry>();
  for (const entry of config.agents.list) {
    const id = entry?.id ? normalizeAgentId(entry.id) : "";
    if (!id || entry.id !== id || !isValidAgentId(id)) {
      continue;
    }
    entries.set(id, entry);
  }
  return entries;
}

/**
 * The agent ids a candidate config's `agents.list` names, normalised and
 * filtered by exactly the rules the stage applies to it. Exported so a caller
 * declaring `authoritativeAgentIds` for its whole roster spells the ids the
 * same way the stage will, rather than re-deriving the normalisation and
 * drifting from it.
 */
export function canonicalAgentEntryIds(config: PlayerOneConfig): string[] {
  return [...(canonicalAgentEntries(config)?.keys() ?? [])];
}

/**
 * The ids the per-agent files would contribute to a composed roster, derived by
 * running the composer itself over an EMPTY config. Going through
 * `composeAgentsListFromFiles` rather than re-deriving the rules is the whole
 * point: whatever it skips (an unparseable file, an id that disagrees with its
 * directory, an agentDir that collides with another agent's) is skipped here
 * too, so a candidate built on a composed read covers this set by construction
 * and can never be mistaken for a partial roster.
 */
function fileBackedAgentIds(env: NodeJS.ProcessEnv, fsModule: typeof fs): Set<string> {
  const composed = composeAgentsListFromFiles({} as PlayerOneConfig, { env, fsModule });
  const ids = new Set<string>();
  for (const entry of composed.agents?.list ?? []) {
    const id = entry?.id ? normalizeAgentId(entry.id) : "";
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * The entry currently in an agent's file, exactly as stored. Deliberately not
 * schema-parsed: this is the thing being PRESERVED, and running it through
 * `AgentEntrySchema` would materialise defaults the file never carried and add
 * keys nobody chose. A file that is missing, unreadable or not an object has
 * nothing to preserve and yields null.
 */
function readCapturedAgentEntry(captured: CapturedAgentFile): Record<string, unknown> | null {
  if (!captured.existed || !captured.data) {
    return null;
  }
  try {
    const agent = (JSON.parse(captured.data.toString("utf-8")) as { agent?: unknown })?.agent;
    if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
      return null;
    }
    return agent as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Keys the file carries that the candidate entry does not mention at all. */
function unmentionedKeys(existing: Record<string, unknown> | null, candidate: AgentEntry): string[] {
  if (!existing) {
    return [];
  }
  const mentioned = new Set(
    Object.entries(candidate as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
  );
  return Object.keys(existing)
    .filter((key) => !mentioned.has(key))
    .toSorted();
}

/**
 * Apply a candidate entry over the one already in the file, TOP-LEVEL keys
 * only. A key the caller named is the caller's wholesale -- so "replace the
 * tools block" and "drop one deny rule" both do what they say, which a deep
 * merge would break -- and a key the caller never mentioned keeps the value it
 * has. Starting from the stored object also preserves its key ORDER, so a
 * patch that changes nothing re-serialises byte-identically and skips the write.
 */
function mergeAgentEntryOverFile(candidate: AgentEntry, existing: Record<string, unknown> | null): AgentEntry {
  if (!existing) {
    return candidate;
  }
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    // `undefined` is not representable in JSON, so a caller cannot have meant
    // it as a value. Treating it as "not mentioned" keeps it from erasing a key
    // through the back door.
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as AgentEntry;
}

function captureAgentFile(filePath: string, fsModule: typeof fs): CapturedAgentFile {
  try {
    const stat = fsModule.statSync(filePath);
    return {
      path: filePath,
      existed: true,
      data: fsModule.readFileSync(filePath),
      mode: stat.mode & 0o777,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: filePath, existed: false };
    }
    throw error;
  }
}

function writeAgentFileAtomic(
  filePath: string,
  data: string | Buffer,
  fsModule: typeof fs,
  mode = 0o600,
  beforeReplace?: () => void,
): void {
  fsModule.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fsModule.writeFileSync(tmp, data, { mode });
    beforeReplace?.();
    fsModule.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fsModule.unlinkSync(tmp);
    } catch {
      // best-effort temporary-file cleanup
    }
    throw error;
  }
}

function capturedAgentFilesEqual(left: CapturedAgentFile, right: CapturedAgentFile): boolean {
  if (left.existed !== right.existed) {
    return false;
  }
  if (!left.existed) {
    return true;
  }
  return left.mode === right.mode && Boolean(left.data?.equals(right.data ?? Buffer.alloc(0)));
}

function agentFilesSourceStatesEqual(
  left: { mode: string; hash: string; hasConfigSources: boolean },
  right: { mode: string; hash: string; hasConfigSources: boolean },
): boolean {
  return left.mode === right.mode && left.hash === right.hash && left.hasConfigSources === right.hasConfigSources;
}

function applyExpectedAgentSourceMutation(
  snapshot: AgentFilesSourceSnapshot,
  filePath: string,
  expectedData: string | Buffer | null,
): AgentFilesSourceSnapshot {
  const basename = path.basename(filePath);
  if (basename !== AGENT_FILE_BASENAME && basename !== ".deleted") {
    return snapshot;
  }
  const agentId = path.basename(path.dirname(filePath));
  const sources = new Map(snapshot.sources);
  for (const sourceBasename of [AGENT_FILE_BASENAME, ".deleted"] as const) {
    const sourcePath = path.join(snapshot.canonicalAgentsDir, agentId, sourceBasename);
    if (!sources.has(sourcePath)) {
      sources.set(sourcePath, null);
    }
  }
  const canonicalPath = path.join(snapshot.canonicalAgentsDir, agentId, basename);
  sources.set(canonicalPath, expectedData === null ? null : Buffer.from(expectedData));
  const agentsDirExists = snapshot.agentsDirExists || expectedData !== null;
  return {
    state: hashAgentFilesSourceSnapshot({
      mode: snapshot.state.mode,
      canonicalAgentsDir: snapshot.canonicalAgentsDir,
      agentsDirExists,
      sources,
    }),
    canonicalAgentsDir: snapshot.canonicalAgentsDir,
    agentsDirExists,
    sources,
  };
}

function applyExpectedAgentDirectoryCreation(
  snapshot: AgentFilesSourceSnapshot,
  agentId: string,
): AgentFilesSourceSnapshot {
  const sources = new Map(snapshot.sources);
  for (const basename of [AGENT_FILE_BASENAME, ".deleted"] as const) {
    const sourcePath = path.join(snapshot.canonicalAgentsDir, agentId, basename);
    if (!sources.has(sourcePath)) {
      sources.set(sourcePath, null);
    }
  }
  return {
    state: hashAgentFilesSourceSnapshot({
      mode: snapshot.state.mode,
      canonicalAgentsDir: snapshot.canonicalAgentsDir,
      agentsDirExists: true,
      sources,
    }),
    canonicalAgentsDir: snapshot.canonicalAgentsDir,
    agentsDirExists: true,
    sources,
  };
}

/**
 * Apply the candidate's explicit agents.list as a reversible pre-commit stage.
 * The caller must hold the config write lease. A missing list means "no agent
 * intent" and never mass-deletes file-backed agents.
 *
 * ## Whole-entry replacement, and when it is not safe (#663)
 *
 * Each entry is serialised WHOLE over its file, so every key the candidate
 * omits is erased. That is right for a writer that read the composed roster and
 * deliberately shrank an entry -- the boot sweep's `stripUnknownAgentKeys`, the
 * engram canonicaliser, the legacy `heartbeat` -> `sentry` rename, a
 * `config.patch` null-deletion all rely on it -- and catastrophic for one that
 * never saw the entry at all. In files-only mode the snapshot readers return an
 * UNCOMPOSED config, so a writer that builds a list against `snapshot.config`
 * produces a roster of only the ids it invented, and each of those lands as a
 * stub over a full registration. On mai `agents/main/agent.json` went from nine
 * keys to `{id, tools}` that way, taking the default-agent flag, the workspace
 * pointer and a hundred tools with it, with the root document byte-stable.
 *
 * The two are told apart by the ROSTER, not by the entry. A writer that saw the
 * composed config necessarily carries every file-backed agent; one that did not
 * cannot. So a roster covering every file-backed agent is AUTHORITATIVE and
 * replaces, and a roster that omits one is partial: its entries are applied as
 * shallow patches, keys the caller named taken wholesale, keys it never
 * mentioned preserved. Every legitimate shrink above carries a full roster and
 * is unaffected.
 *
 * `authoritativeAgentIds` is the explicit override for a writer that holds a
 * whole entry without holding the whole roster. Its one user is the boot
 * migrator, which materialises the legacy array and then verifies each file
 * deep-equals what it wrote -- a check a patch would fail.
 */
export function stageAgentEntryFileChanges(params: {
  configPath: string;
  lease: ConfigWriteLease;
  candidateConfig: PlayerOneConfig;
  deleteAgentIds?: readonly string[];
  reviveAgentIds?: readonly string[];
  /** Ids whose candidate entry is the whole entry, roster coverage aside. */
  authoritativeAgentIds?: readonly string[];
  expectedSource: {
    mode: string;
    hash: string;
    hasConfigSources: boolean;
  };
  env?: NodeJS.ProcessEnv;
  fsModule?: typeof fs;
}): AgentFileTransactionStage {
  assertConfigWriteLeaseForPath(params.lease, params.configPath);
  const env = params.env ?? process.env;
  const fsModule = params.fsModule ?? fs;
  const candidateEntries = canonicalAgentEntries(params.candidateConfig);
  const deleteAgentIds = [...new Set(params.deleteAgentIds ?? [])];
  const reviveAgentIds = [...new Set(params.reviveAgentIds ?? [])];
  if ((!candidateEntries && deleteAgentIds.length === 0 && reviveAgentIds.length === 0) || !agentFilesEnabled(env)) {
    return { changed: false, records: [], commit: () => {}, rollback: () => {} };
  }
  // Roster coverage decides replace-vs-patch for every entry below. Computed
  // once, before anything is written, from the files as they stand.
  const authoritativeAgentIds = new Set(params.authoritativeAgentIds ?? []);
  let rosterCoversEveryAgentFile = true;
  if (candidateEntries && candidateEntries.size > 0) {
    for (const id of fileBackedAgentIds(env, fsModule)) {
      if (!candidateEntries.has(id)) {
        rosterCoversEveryAgentFile = false;
        break;
      }
    }
  }
  let expectedSnapshot = readAgentFilesSourceSnapshot(env, fsModule);
  if (!agentFilesSourceStatesEqual(expectedSnapshot.state, params.expectedSource)) {
    throw new ConfigWriteConflictError("Agent config sources changed before staging; reload the config and retry.");
  }
  const assertExpectedSource = () => {
    const actualSource = readAgentFilesSourceSnapshot(env, fsModule).state;
    if (!agentFilesSourceStatesEqual(actualSource, expectedSnapshot.state)) {
      throw new ConfigWriteConflictError("Agent config sources changed during staging; reload the config and retry.");
    }
  };
  assertExpectedSource();
  for (const agentId of deleteAgentIds) {
    if (normalizeAgentId(agentId) !== agentId || !isValidAgentId(agentId)) {
      throw new Error(`invalid explicit agent-file deletion id: ${agentId}`);
    }
    if (candidateEntries?.has(agentId)) {
      throw new Error(`agent-file transaction cannot both upsert and delete ${agentId}`);
    }
  }
  const reviveAgentIdSet = new Set(reviveAgentIds);
  for (const agentId of reviveAgentIdSet) {
    if (normalizeAgentId(agentId) !== agentId || !isValidAgentId(agentId)) {
      throw new Error(`invalid explicit agent-file revival id: ${agentId}`);
    }
    if (!candidateEntries?.has(agentId)) {
      throw new Error(`agent-file revival candidate is missing ${agentId}`);
    }
    if (deleteAgentIds.includes(agentId)) {
      throw new Error(`agent-file transaction cannot both delete and revive ${agentId}`);
    }
  }
  const captured = new Map<string, CapturedAgentFile>();
  const mutations = new Map<string, StagedAgentFileMutation>();
  const records: AgentFileMutationRecord[] = [];
  const mutationOrder: string[] = [];
  const createdAgentDirs = new Set<string>();
  const agentsDir = resolveAgentsDir(env);
  let createdAgentsDir = false;
  const touchedAgentIds = new Set<string>();
  let active = true;
  let changed = false;

  const capture = (filePath: string) => {
    let saved = captured.get(filePath);
    if (!saved) {
      saved = captureAgentFile(filePath, fsModule);
      captured.set(filePath, saved);
    }
    return saved;
  };
  const ensureAgentDir = (agentId: string) => {
    const agentDir = path.dirname(agentFilePath(agentId, env));
    if (fsModule.existsSync(agentDir)) {
      return;
    }
    assertExpectedSource();
    if (!fsModule.existsSync(agentsDir)) {
      createdAgentsDir = true;
    }
    fsModule.mkdirSync(agentDir, { recursive: true });
    createdAgentDirs.add(agentDir);
    const nextExpectedSnapshot = applyExpectedAgentDirectoryCreation(expectedSnapshot, agentId);
    const actualSnapshot = readAgentFilesSourceSnapshot(env, fsModule);
    if (!agentFilesSourceStatesEqual(actualSnapshot.state, nextExpectedSnapshot.state)) {
      throw new ConfigWriteConflictError(
        "Agent config source changed while its directory was being staged; reload and retry.",
      );
    }
    expectedSnapshot = nextExpectedSnapshot;
  };
  const recordMutation = (filePath: string, before: CapturedAgentFile, expectedData: string | Buffer | null) => {
    const actual = captureAgentFile(filePath, fsModule);
    const expectedBytes = expectedData === null ? undefined : Buffer.from(expectedData);
    const after: CapturedAgentFile =
      expectedData === null
        ? { path: filePath, existed: false }
        : {
            path: filePath,
            existed: true,
            data: expectedBytes,
            mode: actual.mode,
          };
    if (!mutations.has(filePath)) {
      mutationOrder.push(filePath);
      mutations.set(filePath, { before, after });
    } else {
      mutations.get(filePath)!.after = after;
    }
    if (!capturedAgentFilesEqual(actual, after)) {
      throw new ConfigWriteConflictError("Agent config source changed while it was being staged; reload and retry.");
    }
    const nextExpectedSnapshot = applyExpectedAgentSourceMutation(expectedSnapshot, filePath, expectedData);
    const actualSnapshot = readAgentFilesSourceSnapshot(env, fsModule);
    if (!agentFilesSourceStatesEqual(actualSnapshot.state, nextExpectedSnapshot.state)) {
      throw new ConfigWriteConflictError("Another agent config source changed while staging; reload and retry.");
    }
    // Advance only by the exact mutation we just installed. Never bless a
    // wholesale reread: that could absorb a raw edit to a later agent and let
    // this transaction overwrite it from its stale candidate.
    expectedSnapshot = nextExpectedSnapshot;
  };

  const rollback = () => {
    if (!active) {
      return;
    }
    active = false;
    // Nothing landed, so nothing may be reported as landed.
    records.length = 0;
    const failures: unknown[] = [];
    for (const filePath of [...mutationOrder].toReversed()) {
      const mutation = mutations.get(filePath);
      if (!mutation) {
        continue;
      }
      try {
        const current = captureAgentFile(filePath, fsModule);
        // Never overwrite a raw edit that landed after our stage. Roll back
        // only when the live file still equals the exact state we installed.
        if (!capturedAgentFilesEqual(current, mutation.after)) {
          continue;
        }
        if (mutation.before.existed) {
          writeAgentFileAtomic(
            mutation.before.path,
            mutation.before.data ?? Buffer.alloc(0),
            fsModule,
            mutation.before.mode,
          );
        } else {
          try {
            fsModule.unlinkSync(mutation.before.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        }
      } catch (error) {
        failures.push(error);
      }
    }
    for (const agentDir of [...createdAgentDirs].toReversed()) {
      try {
        fsModule.rmdirSync(agentDir);
      } catch (error) {
        if (!(["ENOENT", "ENOTEMPTY"] as const).includes((error as NodeJS.ErrnoException).code as never)) {
          failures.push(error);
        }
      }
    }
    if (createdAgentsDir) {
      try {
        fsModule.rmdirSync(agentsDir);
      } catch (error) {
        if (!(["ENOENT", "ENOTEMPTY"] as const).includes((error as NodeJS.ErrnoException).code as never)) {
          failures.push(error);
        }
      }
    }
    for (const agentId of touchedAgentIds) {
      clearAgentProfileCache(agentId);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "failed to roll back staged agent files");
    }
  };

  try {
    // Absence from a generic full-config candidate is not deletion intent:
    // the root snapshot may omit file-only agents. Only explicit transactional
    // deletion IDs may tombstone/remove agent files.
    for (const agentId of deleteAgentIds) {
      ensureAgentDir(agentId);
      touchedAgentIds.add(agentId);
      const entryPath = agentFilePath(agentId, env);
      const tombstonePath = agentDeletionTombstonePath(agentId, env);
      const profilePath = agentProfilePath(agentId, env);
      const entryBefore = capture(entryPath);
      const tombstoneBefore = capture(tombstonePath);
      const profileBefore = capture(profilePath);
      try {
        assertExpectedSource();
        fsModule.unlinkSync(entryPath);
        recordMutation(entryPath, entryBefore, null);
        records.push({ id: agentId, action: "delete", preservedKeys: [], removedKeys: [] });
        changed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const tombstone = `${new Date().toISOString()}\n`;
      writeAgentFileAtomic(tombstonePath, tombstone, fsModule, 0o600, assertExpectedSource);
      recordMutation(tombstonePath, tombstoneBefore, tombstone);
      changed = true;
      try {
        assertExpectedSource();
        fsModule.unlinkSync(profilePath);
        recordMutation(profilePath, profileBefore, null);
        changed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      clearAgentProfileCache(agentId);
    }

    for (const [agentId, entry] of candidateEntries ?? []) {
      ensureAgentDir(agentId);
      const entryPath = agentFilePath(agentId, env);
      const tombstonePath = agentDeletionTombstonePath(agentId, env);
      const entryBefore = capture(entryPath);
      const tombstoneBefore = capture(tombstonePath);
      // A tombstone represents an intentional deletion. Generic full-config
      // writes must never clear it or recreate the agent from a stale roster;
      // only an explicit create transaction may revive the id.
      if (tombstoneBefore.existed && !reviveAgentIdSet.has(agentId)) {
        continue;
      }
      const existingEntry = readCapturedAgentEntry(entryBefore);
      const authoritative = rosterCoversEveryAgentFile || authoritativeAgentIds.has(agentId);
      const resolvedEntry = authoritative ? entry : mergeAgentEntryOverFile(entry, existingEntry);
      const next = Buffer.from(serializeAgentFile(resolvedEntry), "utf-8");
      if (!entryBefore.data?.equals(next)) {
        writeAgentFileAtomic(entryPath, next, fsModule, 0o600, assertExpectedSource);
        recordMutation(entryPath, entryBefore, next);
        const droppedKeys = unmentionedKeys(existingEntry, entry);
        records.push({
          id: agentId,
          action: entryBefore.existed ? "write" : "create",
          preservedKeys: authoritative ? [] : droppedKeys,
          removedKeys: authoritative ? droppedKeys : [],
        });
        touchedAgentIds.add(agentId);
        changed = true;
      }
      if (tombstoneBefore.existed) {
        assertExpectedSource();
        fsModule.unlinkSync(tombstonePath);
        recordMutation(tombstonePath, tombstoneBefore, null);
        touchedAgentIds.add(agentId);
        changed = true;
      }
    }
  } catch (error) {
    try {
      rollback();
    } catch (rollbackError) {
      // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
      throw new AggregateError([error, rollbackError], "failed to stage agent files and restore their prior state", {
        cause: rollbackError,
      });
    }
    throw error;
  }

  return {
    changed,
    records,
    commit: () => {
      active = false;
      captured.clear();
      mutations.clear();
      mutationOrder.length = 0;
      createdAgentDirs.clear();
      createdAgentsDir = false;
      clearAgentEntryFilesCache();
    },
    rollback: () => {
      rollback();
      clearAgentEntryFilesCache();
    },
  };
}

/**
 * Atomically write one agent's file if its content changed. Returns true when
 * a write happened. Creates the agent dir if needed.
 */
export function writeAgentEntryFileIfChanged(entry: AgentEntry, env: NodeJS.ProcessEnv = process.env): boolean {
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
  clearAgentEntryFilesCache(filePath);
  noteConfigSourcesChanged();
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
  const filePath = agentFilePath(id, env);
  try {
    fs.unlinkSync(filePath);
  } catch {
    // already gone -- fine
  }
  clearAgentEntryFilesCache(filePath);
  noteConfigSourcesChanged();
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
  cfg: PlayerOneConfig,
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
