import { setWaitingTrialRouterSink } from "../agents/providers/discovery-cache.js";
import { setProviderCredentialRefusedSink, type ProviderCredentialRefusedEvent } from "../agents/providers/events.js";
import { removePlayerOnePlansForWaitingRouter } from "../agents/providers/player-one-plans-own-account.js";
import { describeProviderAccount } from "../canon/provider-account-subject.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { removePlansAfterChatUse } from "./player-one-plans-own-account.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("providers-discovery");

// Turns a refused discovery credential into one durable `connection-status`
// system entry on the main session -- the #442/#453 pattern used by the
// credential-degradation and provider-terminal notices beside this file.
//
// The failure it replaces: on tenant-1a2b3c4e a discovery provider whose stored key
// was refused answered 401 to a fetch every 30-40 seconds for a whole shakedown
// and said so only in the subsystem log, where nobody was looking. The retry is
// now bounded by the discovery cache's back-off; this is the other half, so the
// operator's own timeline carries the one fact that matters -- the key on this
// account is wrong or expired and the provider will stay empty until it is
// replaced.
//
// Lives runtime-side so agents/providers stays free of runtime imports; wired
// from server.impl.ts next to the provider-terminal notices.

/** "Kimi API (API key)" when the account is known, else the provider. The
 *  provider label, the account precedence and the no-stutter rule are the
 *  canon's, shared with the terminal-credential card and the dashboard row. */
export function describeRefusedProviderAccount(event: ProviderCredentialRefusedEvent): string {
  return describeProviderAccount({
    provider: event.providerId,
    ...(event.profileId ? { profileId: event.profileId, accountKind: "api" as const } : {}),
  }).subject;
}

export function formatProviderCredentialRefusedNotice(event: ProviderCredentialRefusedEvent): string {
  return (
    `${describeRefusedProviderAccount(event)} refused its stored API key (HTTP ${event.status}), so its model ` +
    "list could not be read. Retries have been backed off; the models stay missing until the key is " +
    "replaced under Admin → Accounts & Pools."
  );
}

/**
 * Subscribe refused-discovery-credential events to main-session transcript
 * notices. Returns a disposer that clears the sink (the installProviderTerminal
 * Notices pattern; this one owns a single sink rather than a listener list).
 */
export function installProviderDiscoveryNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  setProviderCredentialRefusedSink((event) => {
    try {
      void append({
        sessionKey: resolveSessionKey(),
        type: "connection-status",
        severity: "error",
        text: formatProviderCredentialRefusedNotice(event),
        rollupKey: `provider-discovery:${event.providerId}`,
        // Keyed by provider + account, with no time salt: a refused key is one
        // standing condition, not an incident per boot, and re-arming the card
        // on every restart is the log loop wearing a different hat.
        idempotencyKey: `provider-discovery-refused:${event.providerId}:${event.profileId ?? "unknown"}`,
        data: {
          source: "provider-discovery",
          status: "refused",
          // The headline subject; `providerId`/`profileId` below stay separate
          // so an action targets ids rather than parsing the headline back.
          provider: describeRefusedProviderAccount(event),
          providerId: event.providerId,
          ...(event.profileId ? { profileId: event.profileId } : {}),
          code: `http_${event.status}`,
        },
      })
        .then((result) => {
          if (!result.ok) {
            log.warn(`provider discovery notice not written: ${result.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`provider discovery notice not written: ${String(err)}`);
        });
    } catch (err) {
      // Fail open: a notice failure must never affect discovery.
      log.warn(`provider discovery notice failed: ${String(err)}`);
    }
  });
  setWaitingTrialRouterSink((routerId) =>
    removePlansAfterChatUse(routerId, { remove: removePlayerOnePlansForWaitingRouter }),
  );
  return () => {
    setProviderCredentialRefusedSink(null);
    setWaitingTrialRouterSink(null);
  };
}
