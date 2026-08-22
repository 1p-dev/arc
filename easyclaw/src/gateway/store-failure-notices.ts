import { onStoreOpenFailure, type StoreOpenFailureEvent } from "../agents/store-open-events.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("gateway/store-notices");

// Turns a failed store open (#558) into a durable notice on the operator's own
// timeline, through #469's boot-notice path -- the same mechanism as the
// provider-terminal and credential-degradation notices, not a new surface.
//
// The notice says what the instance is running on INSTEAD, because "providers
// store unavailable" describes our internals and tells the operator nothing
// about what they will see. What they will see is a provider list that is not
// theirs, or routing that is not theirs.

/**
 * The window this covers is one process. A failed open latches (`openFailed`),
 * so within a boot the notice would otherwise repeat for every caller that
 * retried; across a restart it should speak again, because a second boot on
 * fallbacks is news. Process start is the only identifier with that shape.
 */
const PROCESS_START_MS = Math.floor(Date.now() - process.uptime() * 1000);

export function formatStoreFailureNotice(event: StoreOpenFailureEvent): string {
  const recovery = event.retries
    ? "It retries by itself on the next model or provider cache flush: connecting or removing a provider does one, and so does the flush-caches tool."
    : "It will keep serving that way until the gateway restarts.";
  if (event.store === "providers") {
    return (
  // Since #561 both stores answer `true`, and both are cleared by the same
  // events, so the sentence is shared. It stays a switch rather than a constant
  // because a store that cannot recover must not be told it will: that was the
  // providers answer until #561, and a third store could reintroduce it.
      "Provider connections are not being read from the provider store: it could not be opened " +
      `(${event.error}). Until then they are served from openclaw.json, so the provider list and ` +
      `its switches may not be the ones you set. ${recovery}`
    );
  }
  return (
    "Model routing is not being read from the routing store: it could not be opened " +
    `(${event.error}). Until then turns follow the platform default chain rather than the routing ` +
    `you configured, including any model you have ignored. ${recovery}`
  );
}

/**
 * Subscribe store-open failures to main-session notices. Returns the disposer,
 * following the credentialDegradationUnsub pattern.
 */
export function installStoreFailureNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
  now?: () => number;
}): () => void {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  const processStart = deps?.now ? deps.now() : PROCESS_START_MS;
  return onStoreOpenFailure((event) => {
    try {
      void append({
        sessionKey: resolveSessionKey(),
        type: "system-notice",
        severity: "error",
        text: formatStoreFailureNotice(event),
        rollupKey: `store-open:${event.store}`,
        idempotencyKey: `store-open-failed:${event.store}:${processStart}`,
        data: {
          source: "store-open",
          store: event.store,
          servingFrom: event.store === "providers" ? "openclaw.json" : "platform-default-chain",
          retries: event.retries,
          error: event.error,
        },
      })
        .then((result) => {
          if (!result.ok) {
            log.warn(`${event.store} store notice not written: ${result.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`${event.store} store notice not written: ${String(err)}`);
        });
    } catch (err) {
      // Fail open, twice over: the store already failed open, and a notice about
      // it must not be the thing that stops the boot.
      log.warn(`${event.store} store notice failed: ${String(err)}`);
    }
  });
}
