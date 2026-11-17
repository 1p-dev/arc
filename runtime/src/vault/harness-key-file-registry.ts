import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The key files a coding-harness session has now: which variable names which
 * file, and the process that keeps it (`harness-key-files.ts`).
 *
 * Kept on a global singleton because the acpx plugin reads it through the
 * plugin SDK (`readHarnessKeyFileEnvironment`), which a build may bundle apart
 * from the gateway's copy of this module, as it does the harness's MCP
 * credential. Paths only: nothing here is a value.
 */
export type LiveHarnessKeyFile = {
  /** The harness session (`agent:claude:acp:<uuid>`) and its harness. */
  sessionKey: string;
  harness: string;
  itemId: string;
  /** The variable that holds the file's path. */
  env: string;
  /** The item's plain name, for the harness's prompt. */
  label: string;
  path: string;
  /** The `player-one-vault file` launcher that wrote the file and removes it when it ends. */
  child: ChildProcessWithoutNullStreams;
};

type Registry = Map<string, Map<string, LiveHarnessKeyFile>>;

const registry = resolveGlobalSingleton<Registry>(Symbol.for("player-one.vault.harness-key-files"), () => new Map());

/** The registry's key for a session: the manager's runtime cache folds case and spaces the same way. */
function slot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/** The session's live files by variable name, or undefined when it has none. */
export function liveHarnessKeyFiles(sessionKey: string): Map<string, LiveHarnessKeyFile> | undefined {
  return registry.get(slot(sessionKey));
}

export function everyLiveHarnessKeyFile(): LiveHarnessKeyFile[] {
  return [...registry.values()].flatMap((files) => [...files.values()]);
}

export function rememberHarnessKeyFile(file: LiveHarnessKeyFile): void {
  const key = slot(file.sessionKey);
  const files = registry.get(key) ?? new Map<string, LiveHarnessKeyFile>();
  files.set(file.env, file);
  registry.set(key, files);
}

/** Forgets one file, only when it is still the one the caller means (a restarted file is a new entry). */
export function forgetHarnessKeyFile(file: LiveHarnessKeyFile): void {
  const key = slot(file.sessionKey);
  const files = registry.get(key);
  if (files?.get(file.env) === file) {
    files.delete(file.env);
    if (files.size === 0) {
      registry.delete(key);
    }
  }
}

/**
 * The variables that name the session's key files, for the processes the acpx
 * plugin starts for it: `P1_KEY_FILE_<NAME>=<path>`. A file that has been
 * withdrawn or whose launcher ended is not here. Empty for a session with none.
 */
export function readHarnessKeyFileEnvironment(sessionKey: string): Record<string, string> {
  const files = registry.get(slot(sessionKey));
  return files ? Object.fromEntries([...files.values()].map((file) => [file.env, file.path])) : {};
}

export function resetHarnessKeyFilesForTests(): void {
  registry.clear();
}
