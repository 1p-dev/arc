/**
 * The pending-work check the Memory Space scan and a manual trigger run, under
 * a deadline that also stops it.
 *
 * Until 2026-10-18 the check read synchronously inside its timeout, so the
 * timeout could never fire: the work settled before the timer ran. It now reads
 * through fs/promises (#13) and can outlast the deadline: about 25,000 inbox
 * files on an idle machine, or a hundred while the libuv pool is saturated. A
 * timeout is that one Space reading slowly, not a fault, so it comes back as a
 * value its caller defers on. Thrown, it carried no classification and went to
 * the global fail-safe: every Space's runs aborted, a 24 h cooldown, and seven
 * scans in a row disabled sleep everywhere (the #342 class). The deadline also
 * aborts the walk, so a check given up on does not keep reading under the next.
 */

import { withTimeout } from "../node-host/with-timeout.js";
import type { EngramPendingWork, EngramRuntimeAdapter } from "./types.js";

export const PENDING_SCAN_TIMEOUT_MS = 15_000;

/** Logged when a Space's check first outlasts its deadline, and when one completes again. */
export const PENDING_SCAN_DEFERRED_EVENT = "engram-pending-scan-deferred";
export const PENDING_SCAN_RECOVERED_EVENT = "engram-pending-scan-recovered";

/**
 * Deferred scans in a row after which the operator is told: about ten minutes at
 * the default 60 s scan interval. A Space deferred on every scan never sleeps
 * and still shows as on, and only a person can shrink its inbox or move it.
 */
export const PENDING_SCAN_DEFERRAL_NOTICE_SCANS = 10;

export type PendingScanResult = { ok: true; pending: EngramPendingWork } | { ok: false; timedOutAfterMs: number };

/**
 * Inspect `slug`'s pending work, or report that the deadline passed first. Any
 * other failure is thrown for the caller to classify, as before.
 */
export async function inspectPendingWithinDeadline(
  adapter: Pick<EngramRuntimeAdapter, "inspectPending">,
  slug: string,
  timeoutMs: number = PENDING_SCAN_TIMEOUT_MS,
): Promise<PendingScanResult> {
  let deadline: AbortSignal | undefined;
  try {
    const pending = await withTimeout(
      (signal) => {
        deadline = signal;
        return Promise.resolve(adapter.inspectPending(slug, undefined, { signal }));
      },
      timeoutMs,
      `Engram pending-work scan for ${slug}`,
    );
    return { ok: true, pending };
  } catch (error) {
    // The deadline's own abort is a result; the check failing is not.
    if (deadline?.aborted && error === deadline.reason) {
      return { ok: false, timedOutAfterMs: timeoutMs };
    }
    throw error;
  }
}

type DeferralLogger = { warn: (message: string) => void; info: (message: string) => void };

/**
 * After the operator is told about a Space's deferrals, how long before a later
 * run of deferrals for it is told again. A run ended by any completed check,
 * and nothing stopped the next run being told: a Space cycling ten deferrals
 * and one completion (an agent filling and draining a 25,000-file inbox) sent
 * 131 bell notices a day, and one hovering near the deadline 20 to 48.
 */
export const PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Which Spaces' checks are being deferred, so the scan logs a deferral when it
 * starts and when it ends instead of once a minute while it lasts, and tells
 * the operator once when one has lasted `PENDING_SCAN_DEFERRAL_NOTICE_SCANS`
 * scans, at most once per `PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS` for each
 * Space. Held in memory: a restart starts the counts again.
 */
export class PendingScanDeferrals {
  /** The current run of deferrals per Space, and whether the operator has been told about it. */
  private readonly deferred = new Map<string, { scans: number; told: boolean }>();
  /** When the operator was last told about each Space; kept when a run ends. */
  private readonly toldAt = new Map<string, number>();

  constructor(private readonly logger: DeferralLogger) {}

  /**
   * The check for `slug` outlasted its deadline: the Space waits for the next
   * scan. True on the one deferral, in a run of them, that the operator is to
   * be told about: the first at or past the notice count once a day has passed
   * since the last notice for this Space.
   */
  defer(slug: string, timedOutAfterMs: number, now: number): { scans: number; tellOperator: boolean } {
    const run = this.deferred.get(slug) ?? { scans: 0, told: false };
    run.scans += 1;
    this.deferred.set(slug, run);
    if (run.scans === 1) {
      this.logger.warn(
        `evt=${PENDING_SCAN_DEFERRED_EVENT} slug=${slug} timeoutMs=${timedOutAfterMs}; the Space waits for the next scan, and no other Space is affected`,
      );
    }
    const lastTold = this.toldAt.get(slug);
    const tellOperator =
      run.scans >= PENDING_SCAN_DEFERRAL_NOTICE_SCANS &&
      !run.told &&
      (lastTold === undefined || now - lastTold >= PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS);
    if (tellOperator) {
      run.told = true;
      this.toldAt.set(slug, now);
    }
    return { scans: run.scans, tellOperator };
  }

  /** The check for `slug` completed: end any deferral it was in. */
  completed(slug: string): void {
    const run = this.deferred.get(slug);
    if (run === undefined) {
      return;
    }
    this.deferred.delete(slug);
    this.logger.info(`evt=${PENDING_SCAN_RECOVERED_EVENT} slug=${slug} deferredScans=${run.scans}`);
  }
}
