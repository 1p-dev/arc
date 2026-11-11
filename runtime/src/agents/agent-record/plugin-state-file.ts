/**
 * The one reader and writer of `<state>/plugin-state.json`.
 *
 * The file holds five sections about agents, each with a module of its own
 * that parses it and keeps its cache: `toolConfig` and `toolConfigVersion`
 * (tools/registry/agent-tool-config.ts), `ownerAgent` (sandbox/ownership.ts),
 * `agentTitle` (registry/title.ts), `preloadSkills`
 * (registry/preload-skills.ts) and `agentUsage` (usage/rpc.ts). Until
 * 2026-11-11 each of them read the whole file, changed its own key and wrote
 * the whole file back, with nothing between them:
 *
 * - two writers that interleaved lost one entry, and one `agent_create` calls
 *   three or four of them while a model issues several creates in a message;
 * - a file that could not be parsed read as `{}`, so the next writer wrote
 *   back its own key alone and every other section was gone. Four of the
 *   writers wrote in place, so a crash mid-write left exactly that file.
 *
 * So every write is one read-modify-write here: queued in this process, under
 * a file lock other processes honor (the CLI writes this file beside a running
 * gateway), read fresh inside the lock, and replaced by rename. The path, the
 * keys and the JSON are what they were, so an older image reads and writes the
 * file as before; its writers are unlocked, which is what they always were.
 *
 * A FILE THAT IS THERE AND CANNOT BE PARSED IS NEVER WRITTEN OVER. The write
 * throws `PluginStateUnreadableError` and the file stays for whoever repairs
 * it; a reader answers `{}` and the sections keep the caches they loaded. An
 * empty file is the one exception: it holds nothing to lose, and it is what a
 * crash in an older image's in-place write leaves, so it reads as no file.
 *
 * The read, the change and the rename happen in one synchronous step. That is
 * what lets `updatePluginStateFileSync` exist for the callers that cannot
 * wait (the tool-config version migration at load, a migration's `run`): no
 * update in this process can land between another's read and its write.
 * The synchronous form takes no file lock, so only another PROCESS writing in
 * the same instant can cost it its change; both of its callers run again or
 * are harmless to lose.
 *
 * The queue and the once-only log latch are on a `Symbol.for` slot: the plugin
 * loader evaluates this module a second time in a registry of its own, and two
 * queues would be two writers again.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import { playerOneStatePath } from "../../canon/paths.js";
import { type FileLockOptions, withFileLock } from "../../infra/file-lock.js";
import { writeTextFileAtomicSync } from "../../infra/json-file.js";
import { createAsyncLock } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export const PLUGIN_STATE_BASENAME = "plugin-state.json";

/** The whole document. Each section's module parses its own key. */
export type PluginState = Record<string, unknown>;

/** The stable name of the line logged when the file cannot be parsed. */
export const PLUGIN_STATE_UNREADABLE_EVENT = "plugin_state_unreadable";

/** A write was refused because the file is there and is not a JSON object. */
export class PluginStateUnreadableError extends Error {
  readonly code = PLUGIN_STATE_UNREADABLE_EVENT;
  constructor(reason: string) {
    super(`${PLUGIN_STATE_BASENAME} cannot be parsed, so it was not written: ${reason}`);
    this.name = "PluginStateUnreadableError";
  }
}

const log = createSubsystemLogger("plugin-state");

const shared = resolveGlobalSingleton(Symbol.for("player-one.agents.agent-record.plugin-state-file"), () => ({
  queue: createAsyncLock(),
  unreadableLogged: false,
}));

/**
 * Another process holds the lock for one small synchronous write, so a wait is
 * milliseconds; the retries cover a holder that is slow to release, and a
 * holder that died is reclaimed by the lock itself.
 */
const LOCK_OPTIONS: FileLockOptions = {
  retries: { retries: 12, factor: 2, minTimeout: 10, maxTimeout: 1_000, randomize: true },
  stale: 30_000,
};

export function pluginStateFilePath(): string {
  return playerOneStatePath(PLUGIN_STATE_BASENAME);
}

type ParsedFile = { ok: true; state: PluginState } | { ok: false; reason: string };

function parseFile(raw: string): ParsedFile {
  if (raw.trim() === "") {
    return { ok: true, state: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "not a JSON object" };
    }
    // Checked above: a non-null, non-array object parsed from JSON.
    return { ok: true, state: parsed as PluginState };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function unreadable(reason: string): ParsedFile {
  return { ok: false, reason };
}

function readParsedSync(): ParsedFile {
  try {
    return parseFile(fs.readFileSync(pluginStateFilePath(), "utf8"));
  } catch (error) {
    return isMissing(error) ? { ok: true, state: {} } : unreadable(String(error));
  }
}

/** Once per process until the file reads again: every writer would repeat it. */
function settle(parsed: ParsedFile): ParsedFile {
  if (parsed.ok) {
    shared.unreadableLogged = false;
  } else if (!shared.unreadableLogged) {
    shared.unreadableLogged = true;
    log.warn(
      `evt=${PLUGIN_STATE_UNREADABLE_EVENT} file=${PLUGIN_STATE_BASENAME} reason=${JSON.stringify(parsed.reason)}: ` +
        "writes to it are refused and readers answer from what they loaded, until the file is repaired or removed",
    );
  }
  return parsed;
}

/** The document, or `{}` when there is no file or it cannot be parsed. */
export function readPluginStateFileSync(): PluginState {
  const parsed = settle(readParsedSync());
  return parsed.ok ? parsed.state : {};
}

/** The document, or `{}` when there is no file or it cannot be parsed. */
export async function readPluginStateFile(): Promise<PluginState> {
  let parsed: ParsedFile;
  try {
    parsed = parseFile(await fsp.readFile(pluginStateFilePath(), "utf8"));
  } catch (error) {
    parsed = isMissing(error) ? { ok: true, state: {} } : unreadable(String(error));
  }
  settle(parsed);
  return parsed.ok ? parsed.state : {};
}

/** The file keeps the mode it has; a new one is the owner's alone, as the atomic writer makes them. */
function fileMode(filePath: string): number {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return 0o600;
  }
}

/**
 * Read, change, write: the one step every writer shares. `change` edits the
 * document it is handed and answers what its caller wants back. A change that
 * leaves the document as it was writes nothing, so a save of what is already
 * stored costs no rewrite.
 */
function applyChange<T>(change: (state: PluginState) => T): T {
  const parsed = settle(readParsedSync());
  if (!parsed.ok) {
    throw new PluginStateUnreadableError(parsed.reason);
  }
  const before = JSON.stringify(parsed.state);
  const result = change(parsed.state);
  if (JSON.stringify(parsed.state) !== before) {
    const filePath = pluginStateFilePath();
    writeTextFileAtomicSync(filePath, `${JSON.stringify(parsed.state, null, 2)}\n`, { mode: fileMode(filePath) });
  }
  return result;
}

/**
 * Change the file under the queue and the file lock. Rejects, having written
 * nothing, when the file cannot be parsed, the lock cannot be had or the write
 * fails.
 */
export async function updatePluginStateFile<T>(change: (state: PluginState) => T): Promise<T> {
  return await shared.queue(
    async () => await withFileLock(pluginStateFilePath(), LOCK_OPTIONS, async () => applyChange(change)),
  );
}

/**
 * The same change for a caller that cannot wait, with no file lock: see the
 * header for what that leaves open. Throws as `updatePluginStateFile` rejects.
 */
export function updatePluginStateFileSync<T>(change: (state: PluginState) => T): T {
  return applyChange(change);
}
