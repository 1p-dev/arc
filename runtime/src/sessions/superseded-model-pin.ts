// A chat pinned to a superseded model moves to the model that replaced it.
//
// Called where a turn reads the chat's pin, with the session entry the turn
// already holds: no scan, no extra read. The entry is rewritten in memory so
// this turn runs on the successor at once, and that one entry is persisted off
// the turn's path through the session store's locked point update, which
// re-checks that the entry still names the superseded model before replacing
// it. An operator's pick made in between always wins.
//
// The successor comes from the catalogue (curatedSuccessor), so this is the
// same rule the routing store and config pins follow.

import { curatedSuccessor } from "../catalog/curated-models.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackOffPathEntryWrite } from "./off-path-entry-writes.js";

const log = createSubsystemLogger("model-router");

let storeRuntimePromise: Promise<typeof import("../config/sessions/store.runtime.js")> | undefined;
function loadStoreRuntime() {
  storeRuntimePromise ??= import("../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

const inFlight = new Set<string>();

/**
 * The pin's provider and model: an explicit provider, else a `provider/model`
 * value. A bare model with no provider is left alone rather than guessed.
 */
export function supersedablePinRef(entry: SessionEntry): { provider: string; model: string } | undefined {
  const model = entry.modelOverride?.trim();
  if (!model) {
    return undefined;
  }
  const provider = entry.providerOverride?.trim();
  if (provider) {
    return { provider, model };
  }
  const slash = model.indexOf("/");
  if (slash > 0) {
    return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
  }
  return undefined;
}

/**
 * Move a superseded pin on `entry` to its successor, in memory now and in the
 * store shortly. Returns true when the entry was changed. Safe to call on every
 * turn: a current pin costs one map lookup.
 */
export function supersedeSessionModelPin(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
}): boolean {
  const { entry } = params;
  if (!entry) {
    return false;
  }
  const ref = supersedablePinRef(entry);
  const successor = ref ? curatedSuccessor(ref.provider, ref.model) : undefined;
  if (!ref || !successor) {
    return false;
  }
  const before = entry.modelOverride;
  // Keep the pin's own shape: a `provider/model` value stays one.
  const after = before?.includes("/") && !entry.providerOverride?.trim() ? `${ref.provider}/${successor}` : successor;
  entry.modelOverride = after;

  const { storePath, sessionKey } = params;
  const flightKey = storePath && sessionKey ? `${storePath}\u0000${sessionKey}` : undefined;
  if (!flightKey || inFlight.has(flightKey)) {
    return true;
  }
  inFlight.add(flightKey);
  const write = loadStoreRuntime()
    .then(({ updateSessionStoreEntry }) =>
      updateSessionStoreEntry({
        storePath: storePath!,
        sessionKey: sessionKey!,
        // Replace only while the entry still names the superseded model.
        update: async (current) => (current.modelOverride === before ? { modelOverride: after } : null),
      }),
    )
    .then((updated) => {
      if (updated?.modelOverride === after) {
        log.info(
          `moved chat ${sessionKey} from superseded ${ref.provider}/${ref.model} to ${ref.provider}/${successor}`,
        );
      }
    })
    .catch((err) => {
      log.warn(
        `superseded-model update for chat ${sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      inFlight.delete(flightKey);
    });
  // Off the caller's path but owned: code removing the store waits for it (off-path-entry-writes.ts).
  trackOffPathEntryWrite(write);
  return true;
}
