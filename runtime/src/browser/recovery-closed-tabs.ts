/**
 * Pages a recovery closed because they stopped answering, per browser, so the
 * next call to one of them says what happened instead of "tab not found" (#625).
 * Two recoveries write here: the attach that finds a wedged page, and the action
 * watchdog that abandons a hung call. Bounded both ways: a few entries per
 * browser, forgotten after a while.
 */
export const RECOVERY_CLOSED_TARGETS_LIMIT = 20;
export const RECOVERY_CLOSED_TARGETS_TTL_MS = 10 * 60 * 1000;

export type RecoveryClosedTarget = {
  targetId: string;
  /** Empty when the recovery knew the tab by its id only. */
  url: string;
  atMs: number;
  /** The chat whose own hung call closed it, which was told in that call's error. */
  toldSessionKey?: string;
};

const recoveryClosedByCdpUrl = new Map<string, RecoveryClosedTarget[]>();

function registryKey(cdpUrl: string): string {
  return cdpUrl.replace(/\/$/, "");
}

function liveRecoveryClosed(key: string, nowMs: number): RecoveryClosedTarget[] {
  const entries = (recoveryClosedByCdpUrl.get(key) ?? []).filter(
    (entry) => nowMs - entry.atMs < RECOVERY_CLOSED_TARGETS_TTL_MS,
  );
  if (entries.length === 0) {
    recoveryClosedByCdpUrl.delete(key);
  } else {
    recoveryClosedByCdpUrl.set(key, entries);
  }
  return entries;
}

export function rememberRecoveryClosedTargets(
  cdpUrl: string,
  targets: ReadonlyArray<{ targetId: string; url: string; toldSessionKey?: string }>,
  nowMs = Date.now(),
): void {
  if (targets.length === 0) {
    return;
  }
  const key = registryKey(cdpUrl);
  const entries = liveRecoveryClosed(key, nowMs).filter(
    (entry) => !targets.some((target) => target.targetId === entry.targetId),
  );
  for (const target of targets) {
    entries.push({
      targetId: target.targetId,
      url: target.url,
      atMs: nowMs,
      ...(target.toldSessionKey ? { toldSessionKey: target.toldSessionKey } : {}),
    });
  }
  recoveryClosedByCdpUrl.set(key, entries.slice(-RECOVERY_CLOSED_TARGETS_LIMIT));
}

export function findRecoveryClosedTarget(
  cdpUrl: string,
  targetId: string,
  nowMs = Date.now(),
): RecoveryClosedTarget | null {
  const wanted = targetId.trim();
  if (!wanted) {
    return null;
  }
  return liveRecoveryClosed(registryKey(cdpUrl), nowMs).find((entry) => entry.targetId === wanted) ?? null;
}
