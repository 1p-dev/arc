import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import {
  listSessionKeysMatching,
  resolveStorePath,
  updateSessionStoreKeys,
} from "player-one/plugin-sdk/config-runtime";

/**
 * Marks every session entry in the store whose key contains {@link threadId}
 * as "reset" by setting `updatedAt` to 0.
 *
 * This mirrors how the daily / idle session reset works: zeroing `updatedAt`
 * makes `evaluateSessionFreshness` treat the session as stale on the next
 * inbound message, so the bot starts a fresh conversation without deleting
 * any on-disk transcript history.
 */
export async function closeDiscordThreadSessions(params: {
  cfg: PlayerOneConfig;
  accountId: string;
  threadId: string;
}): Promise<number> {
  const { cfg, accountId, threadId } = params;

  const normalizedThreadId = threadId.trim().toLowerCase();
  if (!normalizedThreadId) {
    return 0;
  }

  // Match when the threadId appears as a complete colon-separated segment.
  // e.g. "999" must be followed by ":" (middle) or end-of-string (final).
  // Using a regex avoids false-positives where one snowflake is a prefix of
  // another (e.g. searching for "999" must not match ":99900").
  //
  // Session key shapes:
  //   agent:<agentId>:discord:channel:<threadId>
  //   agent:<agentId>:discord:channel:<parentId>:thread:<threadId>
  const segmentRe = new RegExp(`:${normalizedThreadId}(?::|$)`, "i");

  function sessionKeyContainsThreadId(key: string): boolean {
    return segmentRe.test(key);
  }

  // Resolve the store file. We pass `accountId` as `agentId` here to mirror
  // how other Discord subsystems resolve their per-account sessions stores.
  const storePath = resolveStorePath(cfg.session?.store, {
    agentId: accountId,
  });

  let resetCount = 0;

  // Indexed, not scanned (#735). This used to read and JSON.parse every session
  // of the account to find the few carrying this thread id. The `LIKE` patterns
  // narrow the candidates in SQL over the key column alone; `segmentRe` is still
  // the authority, so a candidate the pattern lets through is rejected here
  // exactly as it was before. The patterns can only over-select, because every
  // key the regex matches contains `:<threadId>` somewhere.
  const escapedThreadId = normalizedThreadId.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  const candidateKeys = listSessionKeysMatching(storePath, [`%:${escapedThreadId}`, `%:${escapedThreadId}:%`]).filter(
    (key) => sessionKeyContainsThreadId(key),
  );
  if (candidateKeys.length === 0) {
    return 0;
  }

  await updateSessionStoreKeys({
    storePath,
    caller: "discord:thread-session-close",
    sessionKeys: candidateKeys,
    mutate: (store) => {
      for (const [key, entry] of Object.entries(store)) {
        if (!entry || !sessionKeyContainsThreadId(key)) {
          continue;
        }
        if (entry.updatedAt === 0) {
          continue;
        }
        // Setting updatedAt to 0 signals that this session is stale.
        // evaluateSessionFreshness will create a new session on the next message.
        entry.updatedAt = 0;
        resetCount += 1;
      }
      return resetCount;
    },
  });

  return resetCount;
}
