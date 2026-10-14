/**
 * The one chat notice: an email account has stopped receiving, and the
 * operator's own chat is where they will find out.
 *
 * Three rules decide it, and all three exist because this is a background
 * connection loop talking into a person's main session:
 *
 * 1. Only a park, or a cooldown long enough to matter. A ninety-second
 *    reconnect is the channel working; an account that will not try again for
 *    an hour is the operator's mail sitting unread, and nobody was told. On mai
 *    on 2026-09-11 an account died at 05:31 and was still dead nine restarts
 *    later, with nothing in chat and nothing at info level naming a cause.
 * 2. Once per episode, keyed on when the episode began, so a gateway that
 *    restarts inside the episode says nothing new. That key is persisted with
 *    the failure state, which is what makes the rule survive the restart --
 *    in memory it would not, and a pod that restarts nightly would announce
 *    the same dead account every night.
 * 3. Never for a restored state. A state read back from disk at boot is a
 *    report of something the operator was already told about, not a change.
 */

import { buildAgentMainSessionKey } from "player-one/plugin-sdk/routing";
import { appendSystemEntryInSessionLane } from "player-one/plugin-sdk/system-entry";

/** A cooldown at least this long is worth waking the operator for. */
export const IMAP_COOLDOWN_NOTICE_MS = 60 * 60_000;

export type ImapFailureNotice = {
  accountId: string;
  /** The mailbox address, because "support" means nothing and the address means everything. */
  address: string;
  agentId: string;
  /** True when automatic retries have stopped altogether. */
  parked: boolean;
  /** The short, provider-text-free clause from the retry policy. */
  cause: string;
  nextRetryAt: number | null;
  /** Stable identity of the failure episode; the notice is said once per value. */
  episodeKey: string;
  text: string;
};

export type ImapFailureNoticeDelivery = (notice: ImapFailureNotice) => Promise<void>;

/**
 * Whether this state change is worth one chat turn.
 *
 * Pure, so the rule is tested without a runtime: a park, or a cooldown whose
 * next attempt is at least an hour out, and nothing else.
 */
export function shouldNoticeImapFailure(params: {
  phase: "reconnecting" | "cooldown" | "failed" | "stable";
  restored?: boolean;
  nextRetryAt: number | null;
  nowMs: number;
  cooldownNoticeMs?: number;
}): boolean {
  if (params.restored) {
    return false;
  }
  if (params.phase === "failed") {
    return true;
  }
  if (params.phase !== "cooldown" || params.nextRetryAt === null) {
    return false;
  }
  const threshold = params.cooldownNoticeMs ?? IMAP_COOLDOWN_NOTICE_MS;
  return params.nextRetryAt - params.nowMs >= threshold;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function describeWait(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) {
    return plural(Math.max(1, minutes), "minute");
  }
  const hours = Math.round(minutes / 60);
  if (hours < 36) {
    return plural(hours, "hour");
  }
  return plural(Math.round(hours / 24), "day");
}

/**
 * What the operator reads. The cause first, because that is the part they
 * cannot get anywhere else, then what the channel is doing about it.
 */
export function imapFailureNoticeText(params: {
  address: string;
  parked: boolean;
  cause: string;
  nextRetryAt: number | null;
  nowMs: number;
}): string {
  const head = `Email for ${params.address} is not receiving: IMAP ${params.cause}.`;
  if (params.parked) {
    return `${head} Automatic retries have stopped. Fix the account's settings and save it, and I will reconnect it.`;
  }
  const waitMs = params.nextRetryAt === null ? 0 : Math.max(0, params.nextRetryAt - params.nowMs);
  const when = waitMs > 0 ? ` The next attempt is in about ${describeWait(waitMs)}.` : "";
  return `${head} I keep retrying and will reconnect on my own when the provider recovers.${when} Sending still works.`;
}

/**
 * What the operator reads when the GATEWAY parked the account rather than the
 * IMAP layer.
 *
 * The wording avoids naming IMAP, because the gateway's health monitor parks
 * send-only and webhook accounts too, and telling an operator their webhook
 * account has an IMAP problem sends them to the wrong settings page.
 */
export function restartExhaustedNoticeText(params: { address: string; diagnostic: string }): string {
  const cause = params.diagnostic.trim();
  const tail = cause ? ` Last reported: ${cause}` : "";
  return (
    `Email for ${params.address} has stopped: automatic restarts have been given up on.` +
    ` Check the account's settings and save it, and I will start it again.${tail}`
  );
}

/**
 * Write the notice into the operator's main chat as a PASSIVE line.
 *
 * It used to go through the durable session-input queue, which starts a typed
 * TURN. Measured on mai (2026-09-12), on the same delivery the Fold sweep was
 * using: every notice woke the main chat into a tool-free turn the agent could
 * do nothing with, and the runtime logged `[diagnostic] steer batch failed ...
 * reason=no_active_run` beside each one. The reader of a connection notice is
 * the OPERATOR -- "fix the account's settings and save it" is an instruction to
 * a person -- so it is context for the agent's next turn, never a reason to
 * start one.
 *
 * `appendSystemEntryInSessionLane` is the passive append (dev-skills/
 * system-entry-turns), queued behind whatever is already writing that
 * transcript. The idempotency key is still the episode's, so a notice already
 * written for this episode is discarded rather than said twice, and the rollup
 * key still supersedes the earlier card for the same account.
 *
 * A refused append THROWS, which is what makes the caller forget the episode
 * and try again on the next qualifying transition rather than record a notice
 * nobody ever saw.
 */
export const deliverImapFailureNotice: ImapFailureNoticeDelivery = async (notice) => {
  const result = await appendSystemEntryInSessionLane({
    sessionKey: buildAgentMainSessionKey({ agentId: notice.agentId }),
    type: "connection-status",
    text: notice.text,
    severity: notice.parked ? "error" : "warn",
    // One rollup key per account: a later episode supersedes the earlier
    // card rather than stacking beside it.
    rollupKey: `email-imap:${notice.accountId}`,
    modelContextLimit: 1,
    idempotencyKey: `email-imap:${notice.accountId}:${notice.episodeKey}`,
    data: {
      source: "email-imap-monitor",
      account_id: notice.accountId,
      address: notice.address,
      status: notice.parked ? "parked" : "cooldown",
      cause: notice.cause,
      ...(notice.nextRetryAt === null ? {} : { next_retry_at: new Date(notice.nextRetryAt).toISOString() }),
    },
  });
  if (!result.ok) {
    throw new Error(result.error ?? "the email notice could not be written to the operator's chat");
  }
};
