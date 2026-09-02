import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../canon/config-path.js";
import {
  anyChannelNamesAccounts,
  findOrphanedAccountSessions,
  type OrphanedAccountSession,
} from "../../routing/orphaned-account-sessions.js";
import { dbListKeys } from "./sessions-db.js";
import { resolveDefaultSessionStorePath } from "./paths.js";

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

/**
 * One agent's session keys, from whichever store actually holds them.
 *
 * The db is asked FIRST and it is the only one that matters on a current
 * instance: the session store is SQLite, one shared `<state>/sessions.db`
 * namespaced per store path, and `sessions.json` is the pre-migration format.
 * An earlier version of this scan read only the JSON, which on mai existed for
 * ONE of 59 agents -- so the detection was inert on the other 58 and reported
 * nothing at all, which is indistinguishable from "no orphans" (#566).
 *
 * `dbListKeys` is the store's own key lister rather than a query written here:
 * it resolves the namespace the same way the writer does, and returns `[]` when
 * the database cannot be opened, so a missing db degrades instead of throwing.
 */
function readDbSessionKeys(agentId: string): string[] {
  try {
    return dbListKeys(resolveDefaultSessionStorePath(agentId));
  } catch {
    return [];
  }
}

async function readJsonSessionKeys(sessionsDir: string): Promise<string[]> {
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

async function listAgentIds(stateDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(stateDir, "agents"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export type OrphanedAccountScan = {
  orphaned: OrphanedAccountSession[];
  /**
   * False when not one session key was found across every agent. That is the
   * difference between "checked, nothing orphaned" and "could not check", and
   * the two used to look identical from outside -- which is how #566's
   * detection stayed silent on an instance it could not read.
   */
  sessionStoreFound: boolean;
};

export async function scanOrphanedAccountSessions(params: {
  channels: unknown;
  env?: NodeJS.ProcessEnv;
}): Promise<OrphanedAccountScan> {
  // Cost only, never the answer: without this the stores are read and every key
  // is then discarded for exactly the same reason, so the short-circuit cannot
  // change what is returned. It is here because the common instance has no
  // multi-account channel, and reading every agent's store to find nothing is a
  // poor thing to do on the startup path of every state-mutating command.
  if (!anyChannelNamesAccounts(params.channels)) {
    // Nothing is detectable without a configured accounts map, so this is not
    // an unreadable store -- it is a correctly skipped check with nothing to say.
    return { orphaned: [], sessionStoreFound: true };
  }
  const env = params.env ?? process.env;
  let stateDir: string;
  try {
    stateDir = resolveStateDir(env);
  } catch {
    return { orphaned: [], sessionStoreFound: false };
  }
  const agentIds = await listAgentIds(stateDir);
  const sessionKeys: string[] = [];
  for (const agentId of agentIds) {
    const fromDb = readDbSessionKeys(agentId);
    if (fromDb.length > 0) {
      sessionKeys.push(...fromDb);
      continue;
    }
    // Only where the db yielded nothing: a pre-migration instance, or an agent
    // whose rows have not moved yet.
    sessionKeys.push(...(await readJsonSessionKeys(path.join(stateDir, "agents", agentId, "sessions"))));
  }
  return {
    orphaned: findOrphanedAccountSessions({ channels: params.channels, sessionKeys }),
    sessionStoreFound: sessionKeys.length > 0,
  };
}
