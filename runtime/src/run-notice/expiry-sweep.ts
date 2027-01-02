/**
 * The `run-notice-expiry` maintenance job: a run-notice URL that expires with
 * no result delivered tells its session so, once (Frank and the lead, 24 Nov
 * 2026). Before this an unposted URL expired silently, and a session that
 * relied on it slept on.
 *
 * "No result delivered" is read from the row: a delivered post spends the
 * endpoint (`one_shot_fired`, `gateway/webhook-dispatch.ts`), so an expired
 * `session_notice` endpoint that is still unrevoked never delivered one. That
 * includes a URL whose only posts were refused (a body outside its shape, or a
 * session the dispatch could not reach): the session heard nothing from those
 * either, and the notice says a post was refused.
 *
 * The notice goes through the same durable session-input path the result does
 * (`deliverSystemSessionInput`), keyed once per endpoint, and the endpoint is
 * then revoked as `expired`, so the next pass passes over it. A delivery the
 * queue did not take leaves the endpoint for the next pass, and the key keeps a
 * repeat to one turn; one still refused a day after its expiry is dropped, as
 * an owed lock wake is (`locks/sweeper.ts`). A session that no longer exists is
 * revoked and skipped. A pass with a failed delivery throws once it has tried
 * the rest, so Background Tasks counts it.
 *
 * Logs carry the endpoint id and the session key, never the URL or its name:
 * the name is the credential.
 */

import { type DeliverSessionInputParams, SessionInputTargetNotFoundError } from "../agents/session-input/types.js";
import type { RunNoticeSessionState } from "../gateway/run-notice-liveness.js";
import type { WebhookEndpoint, WebhookRevokeReason } from "../infra/webhook-endpoints.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers, ScheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { sessionNoticeProvenance, sessionNoticeTarget } from "./mint.js";
import { runNoticeExpiredDelivery } from "./notice.js";

export const RUN_NOTICE_EXPIRY_SWEEP = {
  intervalMs: 5 * 60_000,
  /** The most endpoints one pass tells; the rest wait for the next pass, oldest first. */
  maxPerPass: 50,
  /**
   * How long after its expiry an endpoint is left alone, so a post that
   * resolved the URL just before it expired finishes delivering, and spends
   * it, before this pass could call it lost.
   */
  graceMs: 60_000,
  /** A notice no queue has taken for this long after the expiry is dropped. */
  giveUpMs: 24 * 60 * 60_000,
} as const;

export type RunNoticeExpiryDeps = {
  now: () => number;
  /** Expired, unrevoked `session_notice` endpoints, oldest expiry first. */
  listExpired: (before: number, limit: number) => WebhookEndpoint[];
  deliver: (delivery: DeliverSessionInputParams) => Promise<unknown>;
  /** Revokes the endpoint (defaults to `expired`; `run_terminated` when dropped for a halted/trashed session). */
  revoke: (id: string, reason?: WebhookRevokeReason) => void;
  /** Checks whether the target session is live (not halted, trashed, or missing) before delivering a lapse turn. */
  checkSessionLive?: (sessionKey: string) => RunNoticeSessionState;
  /** Narrows recorded creator provenance against the receiving session's immutable ceiling. */
  narrowOrigin?: (params: {
    sessionKey: string;
    origin?: MessageOrigin;
    scheduledJobs?: readonly string[];
    scheduledJobMakers?: ScheduledJobMakers;
  }) => { origin?: MessageOrigin } & ScheduledJobsStamp;
  log: { info: (line: string) => void; warn: (line: string) => void };
};

export type RunNoticeExpiryCounts = { told: number; dropped: number; failed: number };

type Outcome = "told" | "dropped" | "failed";

async function tellOne(endpoint: WebhookEndpoint, now: number, deps: RunNoticeExpiryDeps): Promise<Outcome> {
  const sessionKey = sessionNoticeTarget(endpoint);
  if (!sessionKey || endpoint.expiresAt === null) {
    deps.revoke(endpoint.id, "expired");
    deps.log.info(`evt=run-notice-expired-dropped endpoint=${endpoint.id} reason=no-session`);
    return "dropped";
  }
  if (deps.checkSessionLive) {
    const state = deps.checkSessionLive(sessionKey);
    if (!state.live) {
      const revokeReason: WebhookRevokeReason =
        state.reason === "halted" || state.reason === "trashed" ? "run_terminated" : "expired";
      deps.revoke(endpoint.id, revokeReason);
      deps.log.info(
        `evt=run-notice-expired-dropped endpoint=${endpoint.id} session=${sessionKey} reason=${state.reason}`,
      );
      return "dropped";
    }
  }
  const prov = sessionNoticeProvenance(endpoint);
  const narrowed = prov.originRecorded
    ? deps.narrowOrigin
      ? deps.narrowOrigin({
          sessionKey,
          ...(prov.origin ? { origin: prov.origin } : {}),
          ...(prov.scheduledJobs?.length ? { scheduledJobs: prov.scheduledJobs } : {}),
          ...(prov.scheduledJobMakers ? { scheduledJobMakers: prov.scheduledJobMakers } : {}),
        })
      : {
          ...(prov.origin ? { origin: prov.origin } : {}),
          ...(prov.scheduledJobs?.length ? { scheduledJobs: prov.scheduledJobs } : {}),
          ...(prov.scheduledJobMakers ? { scheduledJobMakers: prov.scheduledJobMakers } : {}),
        }
    : undefined;
  try {
    await deps.deliver(
      runNoticeExpiredDelivery({
        endpointId: endpoint.id,
        sessionKey,
        expiresAt: endpoint.expiresAt,
        refusedPost: endpoint.fireCount > 0,
        ...(prov.originRecorded ? { originRecorded: true, ...narrowed } : {}),
        ...(prov.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      }),
    );
  } catch (error) {
    const gone = error instanceof SessionInputTargetNotFoundError;
    if (!gone && now - endpoint.expiresAt < RUN_NOTICE_EXPIRY_SWEEP.giveUpMs) {
      deps.log.warn(
        `evt=run-notice-expired-failed endpoint=${endpoint.id} session=${sessionKey} error=${String(error)}`,
      );
      return "failed";
    }
    deps.revoke(endpoint.id);
    const reason = error instanceof SessionInputTargetNotFoundError ? error.reason : "stale";
    deps.log.info(`evt=run-notice-expired-dropped endpoint=${endpoint.id} session=${sessionKey} reason=${reason}`);
    return "dropped";
  }
  deps.revoke(endpoint.id);
  deps.log.info(`evt=run-notice-expired endpoint=${endpoint.id} session=${sessionKey}`);
  return "told";
}

/** One pass. Throws after the pass when any delivery failed, so the scheduler counts the run as failed. */
export async function sweepExpiredRunNotices(deps: RunNoticeExpiryDeps): Promise<RunNoticeExpiryCounts> {
  const now = deps.now();
  if (!Number.isFinite(now)) {
    throw new Error("run-notice expiry sweep: the clock read is not a finite number");
  }
  const counts: RunNoticeExpiryCounts = { told: 0, dropped: 0, failed: 0 };
  const due = deps.listExpired(now - RUN_NOTICE_EXPIRY_SWEEP.graceMs, RUN_NOTICE_EXPIRY_SWEEP.maxPerPass);
  for (const endpoint of due) {
    counts[await tellOne(endpoint, now, deps)] += 1;
  }
  if (counts.failed > 0) {
    throw new Error(
      `run-notice expiry sweep: ${counts.failed} of ${due.length} notices were not delivered; they are tried again next pass`,
    );
  }
  return counts;
}
