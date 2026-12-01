/**
 * One hold on a router's management key, shared by every read that sends it (router plan v2, B-5a and B-2).
 *
 * CLIProxyAPI counts wrong management keys per client address and, on the fifth, locks that address out of its whole
 * management API (the operator's own panel included) for 30 minutes (`handler.go` AuthenticateManagementKey). The
 * usage read (header) and the declaration read (discovery) both send the key, so a refusal either of them meets holds
 * both: while the hold lasts, the guarded fetch answers with the router's last refusal and never sends the key.
 *
 * Keyed by provider and a hash of the key (the key itself is never kept), so linking another key reads at once.
 * In memory: a gateway restart forgets the hold, which costs at most one refused request per restart.
 */

import { createHash } from "node:crypto";

/** How long a refused key is left alone: one refusal a day, never a walk into the router's lock. */
export const ROUTER_REJECTED_KEY_HOLD_MS = 24 * 60 * 60 * 1000;
/** Never sooner than this after the router locks the address out, whatever it says. */
export const ROUTER_REJECTED_KEY_MIN_BACKOFF_MS = 30 * 60 * 1000;
/** The refusal body kept to answer with while held (the router's own words; never a header). */
const KEPT_BODY_CHARS = 400;

type Hold = { until: number; status: 401 | 403; body: string };

const holds = new Map<string, Hold>();

function holdKey(provider: string, managementKey: string): string {
  const digest = createHash("sha256").update(managementKey).digest("hex").slice(0, 32);
  return `${provider.trim().toLowerCase()}\u0000${digest}`;
}

/** "Try again in 29m12s" from CLIProxyAPI's lock-out answer, in ms. */
function lockRemainingMs(body: string): number | undefined {
  const match = /try again in ((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/iu.exec(body);
  if (!match?.[1]) {
    return undefined;
  }
  const part = (unit: string) => Number(new RegExp(`(\\d+(?:\\.\\d+)?)${unit}`, "u").exec(match[1])?.[1] ?? 0);
  const ms = (part("h") * 3600 + part("m") * 60 + part("s")) * 1000;
  return ms > 0 ? ms : undefined;
}

/**
 * How long a management answer holds the key: a 401 (wrong key) or a plain 403 (remote management off) for a day; the
 * router's lock-out (403 "banned") for what it says plus a minute, and at least 30 minutes. Undefined for any other
 * answer, which holds nothing.
 */
export function routerManagementHoldMs(status: number, body: string): number | undefined {
  if (status === 401) {
    return ROUTER_REJECTED_KEY_HOLD_MS;
  }
  if (status !== 403) {
    return undefined;
  }
  if (/banned/iu.test(body)) {
    return Math.max(ROUTER_REJECTED_KEY_MIN_BACKOFF_MS, (lockRemainingMs(body) ?? 0) + 60_000);
  }
  return ROUTER_REJECTED_KEY_HOLD_MS;
}

/** Until when the key is held for this router (epoch ms), or undefined. */
export function routerManagementHeldUntil(
  provider: string,
  managementKey: string,
  now = Date.now(),
): number | undefined {
  const hold = holds.get(holdKey(provider, managementKey));
  if (!hold) {
    return undefined;
  }
  if (hold.until <= now) {
    holds.delete(holdKey(provider, managementKey));
    return undefined;
  }
  return hold.until;
}

/**
 * The fetch every management read gets: while the key is held it answers with the router's last refusal and sends
 * nothing; otherwise it sends the request, and a refusal (401 or 403) starts the hold.
 */
export function guardRouterManagementFetch(params: {
  provider: string;
  managementKey: string;
  fetchFn: typeof fetch;
  now?: () => number;
}): { fetchFn: typeof fetch; heldUntil: () => number | undefined } {
  const now = params.now ?? Date.now;
  const key = holdKey(params.provider, params.managementKey);
  const heldUntil = () => routerManagementHeldUntil(params.provider, params.managementKey, now());
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (heldUntil() !== undefined) {
      const hold = holds.get(key);
      return new Response(hold?.body ?? "", { status: hold?.status ?? 401 });
    }
    const res = await params.fetchFn(input, init);
    if (res.status === 401 || res.status === 403) {
      const body = (
        await res
          .clone()
          .text()
          .catch(() => "")
      ).slice(0, KEPT_BODY_CHARS);
      const ms = routerManagementHoldMs(res.status, body);
      if (ms !== undefined) {
        holds.set(key, { until: now() + ms, status: res.status, body });
      }
    }
    return res;
  }) as typeof fetch;
  return { fetchFn, heldUntil };
}

/** Test isolation only. */
export function resetRouterManagementHoldsForTests(): void {
  holds.clear();
}
