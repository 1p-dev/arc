import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../canon/config-path.js";
import {
  anyChannelNamesAccounts,
  findOrphanedAccountSessions,
  type OrphanedAccountSession,
} from "../../routing/orphaned-account-sessions.js";

/**
 * Reads the session stores so #566's detection has keys to look at.
 *
 * Split from the detection itself, which is pure and tested without a disk. This
 * half exists to be dull: it runs on the CLI startup path for commands that may
 * mutate state, so it must be cheap when there is nothing to find and must never
 * turn a missing or malformed file into a failed command. Every read is
 * best-effort and every error means "no keys here", because a config preflight
 * that cannot start a command is worse than one that misses a warning.
 */

async function readSessionKeys(sessionsDir: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(path.join(sessionsDir, "sessions.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.keys(parsed)
      : [];
  } catch {
    return [];
  }
}

async function listAgentSessionDirs(stateDir: string): Promise<string[]> {
  try {
    const root = path.join(stateDir, "agents");
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name, "sessions"));
  } catch {
    return [];
  }
}

export async function scanOrphanedAccountSessions(params: {
  channels: unknown;
  env?: NodeJS.ProcessEnv;
}): Promise<OrphanedAccountSession[]> {
  // Cost only, never the answer: without this the stores are read and every key
  // is then discarded for exactly the same reason, so the short-circuit cannot
  // change what is returned. It is here because the common instance has no
  // multi-account channel, and reading every agent's store to find nothing is a
  // poor thing to do on the startup path of every state-mutating command.
  if (!anyChannelNamesAccounts(params.channels)) {
    return [];
  }
  const env = params.env ?? process.env;
  let stateDir: string;
  try {
    stateDir = resolveStateDir(env);
  } catch {
    return [];
  }
  const sessionDirs = await listAgentSessionDirs(stateDir);
  const keyLists = await Promise.all(sessionDirs.map((dir) => readSessionKeys(dir)));
  return findOrphanedAccountSessions({
    channels: params.channels,
    sessionKeys: keyLists.flat(),
  });
}
