/**
 * A coding harness's own subagents left "running" by a gateway that stopped (A-1125-65).
 *
 * A subagent's session (`harness-subagent-session.ts`) is set running when its harness says so, and ended when the
 * harness says it is idle or when its parent's connection closes. Both happen in the process that recorded it. A
 * gateway that is stopped or restarted mid-run does neither, so the row stays "running" for good. On mai on 25 Nov
 * 2026, nine of them sat in Live arc's Chats › Running, each last touched at the moment of a morning restart
 * (10:29, 11:31 and 12:01).
 *
 * At boot no run of such a subagent can be going on: its harness process went with the old gateway. So each row still
 * marked running is ended, as finished rather than failed, since nothing says the work failed. A row this process is
 * already recording (`isHarnessSubagentLive`) is left alone; none can be at boot, and the check makes sure.
 */

import {
  getManySessionEntries,
  listSessionKeysMatching,
  updateSessionStoreEntry,
} from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isHarnessSubagentLive } from "./harness-subagent-session.js";

/** A harness subagent's session key, as `harnessSubagentSessionKey` makes it, for the store's `LIKE`. */
export const HARNESS_SUBAGENT_KEY_PATTERN = "agent:%:subagent:harness-%";

export type HarnessSubagentSweepDeps = {
  listKeys: (storePath: string, patterns: readonly string[]) => string[];
  readMany: (storePath: string, sessionKeys: readonly string[]) => Map<string, SessionEntry>;
  update: typeof updateSessionStoreEntry;
  isLive: (sessionKey: string) => boolean;
  now: () => number;
};

const DEFAULT_DEPS: HarnessSubagentSweepDeps = {
  listKeys: listSessionKeysMatching,
  readMany: getManySessionEntries,
  update: updateSessionStoreEntry,
  isLive: isHarnessSubagentLive,
  now: () => Date.now(),
};

export type HarnessSubagentSweepResult = { ended: number; live: number };

function leftRunning(entry: SessionEntry | undefined): boolean {
  return Boolean(entry?.harnessSubagent) && entry?.status === "running";
}

/** End every harness subagent row an earlier process left running, in each store; answers how many, and how many live. */
export async function endHarnessSubagentsLeftRunning(
  params: { storePaths: readonly string[]; signal?: AbortSignal },
  deps: HarnessSubagentSweepDeps = DEFAULT_DEPS,
): Promise<HarnessSubagentSweepResult> {
  const result: HarnessSubagentSweepResult = { ended: 0, live: 0 };
  for (const storePath of params.storePaths) {
    params.signal?.throwIfAborted();
    const keys = deps.listKeys(storePath, [HARNESS_SUBAGENT_KEY_PATTERN]);
    const entries = deps.readMany(storePath, keys);
    for (const sessionKey of keys) {
      if (!leftRunning(entries.get(sessionKey))) {
        continue;
      }
      if (deps.isLive(sessionKey)) {
        result.live += 1;
        continue;
      }
      params.signal?.throwIfAborted();
      let ended = false;
      // Read again under the store's lock: a row that started running in this process since the read is left alone.
      await deps.update({
        storePath,
        sessionKey,
        update: async (current) => {
          if (!leftRunning(current) || deps.isLive(sessionKey)) {
            return null;
          }
          ended = true;
          const at = deps.now();
          return { status: "done", endedAt: at, updatedAt: at };
        },
      });
      if (ended) {
        result.ended += 1;
      }
    }
  }
  return result;
}
