import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { CDP_WS_HANDSHAKE_TIMEOUT_MS } from "./cdp-timeouts.js";
import { type CdpSendFn, withCdpSocket } from "./cdp.helpers.js";

/**
 * A page whose renderer has stopped answering. The browser process is fine and
 * answers browser-level CDP; this one target does not.
 *
 * Playwright's connectOverCDP waits for every existing page to initialize
 * before it resolves (crBrowser `_waitForAllPagesToBeInitialized`), with no
 * per-page budget, so a single wedged renderer times out the whole attach and
 * keeps timing it out until that target is gone (old tracker #373).
 */
export type UnresponsivePageTarget = {
  targetId: string;
  url: string;
  title?: string;
};

export const TARGET_PROBE_TIMEOUT_MS = 3000;
export const TARGET_PROBE_BUDGET_MS = 8000;
export const MAX_TARGETS_CLOSED_PER_RECOVERY = 5;

type CdpTargetInfo = {
  targetId?: unknown;
  type?: unknown;
  url?: unknown;
  title?: unknown;
  attached?: unknown;
};

function readTargetInfos(result: unknown): CdpTargetInfo[] {
  const infos = (result as { targetInfos?: unknown } | null)?.targetInfos;
  return Array.isArray(infos) ? (infos as CdpTargetInfo[]) : [];
}

function asPageTarget(info: CdpTargetInfo): { targetId: string; url: string; title?: string } | null {
  if (info.type !== "page") {
    return null;
  }
  const targetId = typeof info.targetId === "string" ? info.targetId : "";
  if (!targetId) {
    return null;
  }
  return {
    targetId,
    url: typeof info.url === "string" ? info.url : "",
    title: typeof info.title === "string" ? info.title : undefined,
  };
}

/** A probe's answer within `timeoutMs`, as a value; it stops waiting and does not cancel the command. */
async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await withTimeout(() => promise, { timeoutMs, label: "CDP target probe" }) };
  } catch (error) {
    if (TimeoutError.is(error)) {
      return { ok: false };
    }
    // A probe that rejects still proves the target answered something, but we
    // cannot tell what, so treat it as responsive rather than close a page on a
    // protocol quirk.
    return { ok: true, value: undefined as T };
  }
}

/**
 * Asks each page target to evaluate a trivial expression. A live renderer
 * answers in milliseconds; a wedged one never answers at all.
 *
 * Only ever called after an attach has already failed, so it costs nothing on
 * a healthy connection and the probe budget can be generous: a page that
 * cannot answer `1` in three seconds, having already blocked a nine second
 * attach, is not merely busy.
 */
export async function findUnresponsivePageTargets(params: {
  wsUrl: string;
  probeTimeoutMs?: number;
}): Promise<{ checked: number; unresponsive: UnresponsivePageTarget[] }> {
  const probeTimeoutMs = params.probeTimeoutMs ?? TARGET_PROBE_TIMEOUT_MS;
  return await withCdpSocket(
    params.wsUrl,
    async (send: CdpSendFn) => {
      const targets = readTargetInfos(await send("Target.getTargets"))
        .map(asPageTarget)
        .filter((target): target is NonNullable<typeof target> => target !== null);
      if (targets.length === 0) {
        return { checked: 0, unresponsive: [] };
      }

      const probes = targets.map(async (target) => {
        const attached = await withDeadline(
          send("Target.attachToTarget", { targetId: target.targetId, flatten: true }),
          probeTimeoutMs,
        );
        if (!attached.ok) {
          // The browser itself would not attach us; that is a browser-level
          // fault, not this page's, so leave it alone.
          return null;
        }
        const sessionId = (attached.value as { sessionId?: unknown } | null)?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) {
          return null;
        }
        try {
          const answered = await withDeadline(
            send("Runtime.evaluate", { expression: "1", returnByValue: true }, sessionId),
            probeTimeoutMs,
          );
          return answered.ok ? null : target;
        } finally {
          await withDeadline(send("Target.detachFromTarget", { sessionId }), probeTimeoutMs).catch(() => undefined);
        }
      });

      const results = await withDeadline(Promise.all(probes), TARGET_PROBE_BUDGET_MS);
      const unresponsive = results.ok
        ? results.value.filter((target): target is UnresponsivePageTarget => target !== null)
        : [];
      return { checked: targets.length, unresponsive };
    },
    { handshakeTimeoutMs: CDP_WS_HANDSHAKE_TIMEOUT_MS },
  );
}

/**
 * Closes wedged page targets so the next attach has nothing to block on.
 * Bounded: a browser where everything is unresponsive is a browser to restart,
 * not one to empty a tab at a time.
 */
export async function closeUnresponsivePageTargets(params: {
  wsUrl: string;
  targets: UnresponsivePageTarget[];
}): Promise<UnresponsivePageTarget[]> {
  const toClose = params.targets.slice(0, MAX_TARGETS_CLOSED_PER_RECOVERY);
  if (toClose.length === 0) {
    return [];
  }
  return await withCdpSocket(
    params.wsUrl,
    async (send: CdpSendFn) => {
      const closed: UnresponsivePageTarget[] = [];
      for (const target of toClose) {
        const result = await withDeadline(
          send("Target.closeTarget", { targetId: target.targetId }),
          TARGET_PROBE_TIMEOUT_MS,
        );
        if (result.ok) {
          closed.push(target);
        }
      }
      return closed;
    },
    { handshakeTimeoutMs: CDP_WS_HANDSHAKE_TIMEOUT_MS },
  );
}

export function describeUnresponsiveTargets(targets: UnresponsivePageTarget[]): string {
  return targets
    .map((target) => target.url || target.title || target.targetId)
    .map((label) => (label.length > 120 ? `${label.slice(0, 117)}...` : label))
    .join(", ");
}
