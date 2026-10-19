import {
  onOAuthTerminalCredential,
  type OAuthTerminalCredentialEvent,
} from "../agents/auth-profiles/oauth-terminal-events.js";
import {
  onOAuthTransientStreak,
  type OAuthTransientStreakEvent,
} from "../agents/auth-profiles/oauth-transient-streak.js";
import { describeOAuthRefreshFailure } from "../canon/oauth-refresh-codes.js";
import { describeProviderAccount } from "../canon/provider-account-subject.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("agents/auth");

// Turns terminal-credential events (#453) into durable `connection-status`
// system entries on the main session, the #442 pattern: the operator's own
// timeline shows the moment a provider sign-in died, instead of the state
// waiting silently in `providers.health` until someone asks. #444 was found by
// the operator waking up to expired providers; this card is the difference.
//
// Lives runtime-side so auth-profiles stays free of runtime imports; wired
// from server.impl.ts next to the credential-degradation notices.

/**
 * "Claude (FRANK)" when the operator named or signed the account, else
 * "Claude" -- and never the bare profile id, which is what the dashboard row
 * showed the operator as "default" on 2026-09-15. The rule is the canon's; the
 * event already carries the operator name or the sign-in email as
 * `accountLabel`, and the profile id is the canon's own last resort.
 */
export function describeTerminalAccount(event: OAuthTerminalCredentialEvent | OAuthTransientStreakEvent): string {
  return describeProviderAccount({
    provider: event.provider,
    profileId: event.profileId,
    ...(event.accountLabel ? { accountName: event.accountLabel } : {}),
  }).subject;
}

export function formatProviderTerminalNotice(event: OAuthTerminalCredentialEvent): string {
  return (
    // "refused" rather than "unknown" when no code survived the exchange: this
    // event only fires on a state already classified TERMINAL, which is the
    // provider having rejected the credential.
    `${describeTerminalAccount(event)} can no longer sign in: ${describeOAuthRefreshFailure(event.code, "refused")}. ` +
    "Automatic retries have stopped; the account keeps working until its " +
    "current session expires, then shows Signed out. Reconnect it under " +
    "Settings -> Providers."
  );
}

/** "25 hours" under two days, then whole days: how long a run has failed. */
function describeFailingFor(ms: number): string {
  const hours = Math.max(1, Math.floor(ms / 3_600_000));
  if (hours < 48) {
    return `${hours} hours`;
  }
  return `${Math.floor(hours / 24)} days`;
}

export function formatProviderTransientStreakNotice(event: OAuthTransientStreakEvent): string {
  return (
    `${describeTerminalAccount(event)} has not been able to refresh its sign-in for ` +
    `${describeFailingFor(event.atMs - event.failingSinceMs)}. The provider has not said the sign-in ` +
    "is dead, so Player One keeps retrying every hour. If it does not recover, reconnect it under " +
    "Settings -> Providers."
  );
}

/**
 * The once-a-day-in notice for a credential that keeps failing transiently
 * (#14 operator ruling, 2026-10-19). Same card, same session and same rollup
 * as the terminal notice, so a later terminal card replaces it.
 */
function writeTransientStreakNotice(
  event: OAuthTransientStreakEvent,
  append: typeof appendBootSystemEntry,
  resolveSessionKey: () => string,
): void {
  try {
    void append({
      sessionKey: resolveSessionKey(),
      type: "connection-status",
      severity: "warn",
      text: formatProviderTransientStreakNotice(event),
      rollupKey: `provider-auth:${event.profileId}`,
      // One card per run of failures, durable across restarts: the persisted
      // state stops a second announcement, and this key stops a second card
      // if the store write that recorded the first one did not land.
      idempotencyKey: `provider-transient:${event.profileId}:${event.credentialHash.slice(0, 16)}:${event.failingSinceMs}`, // secret-scan-ok: hash prefix only
      data: {
        source: "provider-auth",
        status: "failed",
        provider: describeTerminalAccount(event),
        providerId: event.provider,
        profileId: event.profileId,
        failingSinceMs: event.failingSinceMs,
      },
    })
      .then((result) => {
        if (!result.ok) {
          log.warn(`provider transient refresh notice not written: ${result.error ?? "unknown"}`);
        }
      })
      .catch((err: unknown) => {
        log.warn(`provider transient refresh notice not written: ${String(err)}`);
      });
  } catch (err) {
    // Fail open: a notice failure must never affect the refresh path.
    log.warn(`provider transient refresh notice failed: ${String(err)}`);
  }
}

/**
 * Subscribe terminal-credential events, and day-long transient failures, to
 * main-session transcript notices. Returns the unsubscribe disposer
 * (credentialDegradationUnsub pattern).
 */
export function installProviderTerminalNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  const transientUnsub = onOAuthTransientStreak((event) =>
    writeTransientStreakNotice(event, append, resolveSessionKey),
  );
  const terminalUnsub = onOAuthTerminalCredential((event) => {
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
          // `provider` is what the card's headline reads, so it carries the
          // whole subject; `providerId` and `profileId` are what an action has
          // to target, kept separate so no consumer parses the headline back.
          provider: describeTerminalAccount(event),
          providerId: event.provider,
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
  return () => {
    terminalUnsub();
    transientUnsub();
  };
}
