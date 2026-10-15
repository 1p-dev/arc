// A legacy chat (a session entry with no Player One session version) is upgraded to
// the current version where it is read: when the page opens it (the activity
// snapshot, chat.history and the history page) and when a turn starts. The
// operator's legacy chats then get what a current chat has: the per-message
// usage ledger and cache markers, which the history index derives from the
// usage every assistant row already carries, once the entry says v1.
//
// Only the entry is stamped. A legacy transcript keeps its header, and that is
// safe because the entry is the authority: every history read passes the
// entry's version to the index (chat-history-index.ts `ensureFresh`), which
// rebuilds a chat whose index was built at another version, and a caller that
// passes none never forces a rebuild.
//
// No scan and no extra read: the entry in hand is stamped at once, so this very
// read already sees v1, and that one entry is persisted off the caller's path
// through the store's locked point update, which stamps only while the stored
// entry is still the same generation and still unversioned. Concurrent readers
// share one in-flight write per chat, and a second process finds nothing left
// to do.

import { CURRENT_PLAYER_ONE_SESSION_VERSION, type SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackOffPathEntryWrite } from "./off-path-entry-writes.js";

const log = createSubsystemLogger("sessions");

let storeRuntimePromise: Promise<typeof import("../config/sessions/store.runtime.js")> | undefined;
function loadStoreRuntime() {
  storeRuntimePromise ??= import("../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

const inFlight = new Set<string>();

/** A stored Player One session version: a positive integer, or absent. */
export function hasPlayerOneSessionVersion(entry: Pick<SessionEntry, "playerOneSessionVersion"> | undefined): boolean {
  const version = entry?.playerOneSessionVersion;
  return typeof version === "number" && Number.isSafeInteger(version) && version > 0;
}

/**
 * Stamp a legacy `entry` with the current Player One session version, in memory now
 * and in the store shortly. Returns true when the entry was legacy and is now
 * stamped. Safe on every read: a versioned entry costs one field check.
 */
export function upgradeLegacySessionVersion(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
}): boolean {
  const { entry } = params;
  const sessionId = entry?.sessionId?.trim();
  if (!entry || !sessionId || hasPlayerOneSessionVersion(entry)) {
    return false;
  }
  entry.playerOneSessionVersion = CURRENT_PLAYER_ONE_SESSION_VERSION;

  const { storePath, sessionKey } = params;
  const flightKey = storePath && sessionKey ? `${storePath}\u0000${sessionKey}` : undefined;
  if (!flightKey || inFlight.has(flightKey)) {
    return true;
  }
  inFlight.add(flightKey);
  let stamped = false;
  const write = loadStoreRuntime()
    .then(({ mutateSessionStoreEntry }) =>
      mutateSessionStoreEntry({
        storePath: storePath!,
        sessionKey: sessionKey!,
        // The same generation, still unversioned; anything else is left as it is.
        mutate: (current) => {
          if (!current || current.sessionId?.trim() !== sessionId || hasPlayerOneSessionVersion(current)) {
            return undefined;
          }
          stamped = true;
          return { ...current, playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION };
        },
      }),
    )
    .then(() => {
      if (stamped) {
        log.info(`upgraded legacy chat ${sessionKey} to Player One session v${CURRENT_PLAYER_ONE_SESSION_VERSION}`);
      }
    })
    .catch((err) => {
      log.warn(
        `session version upgrade for chat ${sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      inFlight.delete(flightKey);
    });
  // Off the caller's path but owned: code removing the store waits for it (off-path-entry-writes.ts).
  trackOffPathEntryWrite(write);
  return true;
}
