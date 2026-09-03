import {
  onOAuthTerminalCredential,
  type OAuthTerminalCredentialEvent,
} from "../agents/auth-profiles/oauth-terminal-events.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { PROVIDER_LABELS } from "../infra/provider-usage.shared.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry, type appendSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("agents/auth");

// Turns terminal-credential events (#453) into durable `connection-status`
// system entries on the main session, the #442 pattern: the operator's own
// timeline shows the moment a provider sign-in died, instead of the state
// waiting silently in `providers.health` until someone asks. #444 was found by
// the operator waking up to expired providers; this card is the difference.
//
// Lives runtime-side so auth-profiles stays free of runtime imports; wired
// from server.impl.ts next to the credential-degradation notices.

function providerLabel(provider: string): string {
  const label = (PROVIDER_LABELS as Record<string, string>)[provider];
  if (label) {
    return label;
  }
  return provider.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** "Claude (FRANK)" when the operator named or signed the account, else "Claude". */
export function describeTerminalAccount(event: OAuthTerminalCredentialEvent): string {
  const provider = providerLabel(event.provider);
  return event.accountLabel ? `${provider} (${event.accountLabel})` : provider;
}

export function formatProviderTerminalNotice(event: OAuthTerminalCredentialEvent): string {
  const label = describeTerminalAccount(event);
  const why =
    event.code === "refresh_not_supported"
      ? "this sign-in cannot refresh itself"
      : "the provider rejected its stored sign-in";
  return (
    `${label} can no longer refresh: ${why}. ` +
    "Automatic retries have stopped; the account keeps working until its " +
    "current session expires, then shows Signed out. Reconnect it under " +
    "Settings -> Providers."
  );
}

/**
 * Subscribe terminal-credential events to main-session transcript notices.
 * Returns the unsubscribe disposer (credentialDegradationUnsub pattern).
 */
export function installProviderTerminalNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onOAuthTerminalCredential((event) => {
    try {
      void append({
        sessionKey: resolveSessionKey(),
        type: "connection-status",
        severity: "error",
        text: formatProviderTerminalNotice(event),
        rollupKey: `provider-auth:${event.profileId}`,
        // Keyed by the credential fingerprint: one card per dead credential,
        // durable across restarts, while a reconnected-then-dead-again
        // replacement (new fingerprint) gets its own card.
        idempotencyKey: `provider-terminal:${event.profileId}:${event.credentialHash.slice(0, 16)}`, // secret-scan-ok: hash prefix only
        data: {
          source: "provider-auth",
          status: "expired",
          provider: describeTerminalAccount(event),
          profileId: event.profileId,
          ...(event.code ? { code: event.code } : {}),
        },
      })
        .then((result) => {
          if (!result.ok) {
            log.warn(`provider terminal notice not written: ${result.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`provider terminal notice not written: ${String(err)}`);
        });
    } catch (err) {
      // Fail open: a notice failure must never affect the refresh path.
      log.warn(`provider terminal notice failed: ${String(err)}`);
    }
  });
}
