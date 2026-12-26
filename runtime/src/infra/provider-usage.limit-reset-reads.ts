import { getKnownProvider } from "../agents/providers/known-providers.js";
import { getVirtualAccountAdapter } from "../agents/providers/virtual-account-adapter.js";
import { routerAccountManagementConnection } from "../gateway/router-panel/account-pause.js";
import type { ProviderAuth } from "./provider-usage.auth.js";
import {
  fillLimitResetCall,
  getProviderLimitResets,
  type ProviderLimitResetCall,
} from "./provider-usage.limit-reset-support.js";
import type { ProviderLimitResets, ProviderUsageSnapshot } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

/**
 * The reads of accounts' limit resets, apart from their usage reads: a failed, refused or slow one changes nothing
 * about an account's usage figures or its cooldown. Each account is read at most hourly, and sooner only when the
 * operator refreshes. One read runs at a time.
 */

const READ_INTERVAL_MS = 60 * 60 * 1000;
/** How often a refresh by hand may read one account again. */
const REQUESTED_INTERVAL_MS = 60 * 1000;
/** How long a refresh by hand waits for the answers. Later ones show with the next usage answer. */
const REQUESTED_WAIT_MS = 4_000;
/** After "too many requests" no read is made for this long, by hand either, or longer when the provider says so. */
const RATE_LIMITED_HOLD_MS = 6 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 8_000;

export type LimitResetAnswer = { status: number; body: unknown; retryAt?: number };
/** `not_sent` when nothing went out; undefined when it did and the provider's own answer isn't known. */
export type LimitResetSent = LimitResetAnswer | "not_sent" | undefined;

type HeldResets = {
  /** Whose resets these are, so another sign-in under the same profile starts anew. */
  identity: string;
  startedAt: number;
  holdUntil: number;
  /** Asked for before its hour is up (`requestLimitResetsRead`). */
  requested?: boolean;
  limitResets?: ProviderLimitResets;
};

const held = new Map<string, HeldResets>();
let queue: Promise<unknown> = Promise.resolve();

const identityOf = (auth: ProviderAuth) =>
  auth.virtualAccount?.via.ref ?? auth.accountId ?? auth.account?.accountId ?? "";

/** Send one of the provider's declared requests with the account's own sign-in, directly or through its router. */
export async function sendLimitResetCall(params: {
  auth: ProviderAuth;
  call: ProviderLimitResetCall;
  ids?: Readonly<Record<string, string>>;
  /** This is the use someone said yes to. Every other request is a read, and goes out only as a plain GET. */
  isUse?: true;
  fetchFn: typeof fetch;
  timeoutMs: number;
}): Promise<LimitResetSent> {
  const { auth, call, fetchFn, timeoutMs } = params;
  const ids = params.ids ?? {};
  if (!params.isUse && (call.method !== "GET" || call.body)) {
    return "not_sent";
  }
  if (auth.virtualAccount) {
    const conn = routerAccountManagementConnection(auth, fetchFn);
    const adapter = getVirtualAccountAdapter(auth.virtualAccount.via.adapter);
    return conn && adapter?.sendLimitResetCall
      ? await adapter.sendLimitResetCall({ ...conn, timeoutMs }, auth.virtualAccount.via, call, ids)
      : "not_sent";
  }
  // The sign-in goes only to the host core itself knows the provider by, whatever its plugin declared.
  const official = getKnownProvider(auth.provider)?.baseUrl;
  if (!official) {
    return "not_sent";
  }
  const request = fillLimitResetCall(auth.provider, call, {
    origin: new URL(official).origin,
    ids,
    ...(auth.accountId ? { accountId: auth.accountId } : {}),
  });
  return await withTimeout(
    async (signal) => {
      const res = await fetchFn(request.url, {
        method: request.method,
        headers: { ...request.headers, Authorization: `Bearer ${auth.token}` },
        ...(request.body ? { body: request.body } : {}),
        redirect: "error",
        signal,
      });
      const retryAfter = Number(res.headers.get("retry-after"));
      return {
        status: res.status,
        body: (await res.json().catch(() => undefined)) as unknown,
        ...(retryAfter > 0 ? { retryAt: Date.now() + retryAfter * 1000 } : {}),
      };
    },
    { timeoutMs, label: "Limit resets" },
  );
}

async function readAccount(auth: ProviderAuth, entry: HeldResets, fetchFn: typeof fetch, now: number): Promise<void> {
  const read = getProviderLimitResets(auth.provider)?.read;
  const answer = read
    ? await sendLimitResetCall({ auth, call: read.call, fetchFn, timeoutMs: READ_TIMEOUT_MS }).catch(() => undefined)
    : undefined;
  if (!read || !answer || answer === "not_sent") {
    return;
  }
  if (answer.status === 429) {
    entry.holdUntil = Math.max(now + RATE_LIMITED_HOLD_MS, answer.retryAt ?? 0);
  } else if (answer.status >= 200 && answer.status < 300) {
    entry.limitResets = read.parse(answer.body, now);
  }
}

/** Whether this account's resets have a read of their own that may be made with the sign-in at hand. */
function isReadable(auth: ProviderAuth): boolean {
  return Boolean(
    auth.profileId &&
    auth.token &&
    !auth.readSkip &&
    auth.credentialType !== "api_key" &&
    getProviderLimitResets(auth.provider)?.read?.call.method === "GET",
  );
}

/** The operator asked for fresh figures: read every known account's resets again with the next usage load. */
export function requestLimitResetsRead(): void {
  for (const entry of held.values()) {
    entry.requested = true;
  }
}

/** Arc just tried to use a reset on this account: read them again at once, and forget them if one was used. */
export function rereadLimitResets(profileId: string, used: boolean): void {
  const entry = held.get(profileId);
  if (entry) {
    entry.requested = true;
    entry.startedAt = 0;
    if (used) {
      entry.limitResets = undefined;
    }
  }
}

/** The account's resets as shown: the provider's own page where its plugin declares no way to use them. */
function withUse(snapshot: ProviderUsageSnapshot): ProviderUsageSnapshot {
  const { limitResets } = snapshot;
  if (limitResets?.use !== "arc" || (snapshot.profileId && getProviderLimitResets(snapshot.provider)?.use)) {
    return snapshot;
  }
  return { ...snapshot, limitResets: { ...limitResets, use: "link" } };
}

/** Start the reads that are due. Waits, for a moment, only for those the operator asked for. */
export async function refreshLimitResets(params: {
  auths: readonly ProviderAuth[];
  fetchFn: typeof fetch;
  now: number;
}): Promise<void> {
  const awaited: Promise<unknown>[] = [];
  for (const auth of params.auths) {
    if (auth.readSkip && auth.profileId) {
      held.delete(auth.profileId);
    }
  }
  for (const auth of params.auths.filter(isReadable)) {
    const profileId = auth.profileId as string;
    const identity = identityOf(auth);
    let entry = held.get(profileId);
    const isNew = entry?.identity !== identity;
    if (!entry || isNew) {
      entry = { identity, startedAt: 0, holdUntil: 0 };
      held.set(profileId, entry);
    }
    const { requested } = entry;
    entry.requested = false;
    const waitMs = requested ? REQUESTED_INTERVAL_MS : READ_INTERVAL_MS;
    if (!isNew && (params.now < entry.holdUntil || params.now - entry.startedAt < waitMs)) {
      continue;
    }
    const own = entry;
    own.startedAt = params.now;
    const run = queue.then(async () => await readAccount(auth, own, params.fetchFn, params.now));
    queue = run.catch(() => undefined);
    if (requested) {
      awaited.push(queue);
    }
  }
  if (awaited.length > 0) {
    await withTimeout(async () => await Promise.all(awaited), { timeoutMs: REQUESTED_WAIT_MS }).catch(() => undefined);
  }
}

/** The snapshot with the resets held for its account, naming only windows it has. */
export function withHeldLimitResets(snapshot: ProviderUsageSnapshot): ProviderUsageSnapshot {
  const limitResets = snapshot.profileId ? held.get(snapshot.profileId)?.limitResets : undefined;
  if (!limitResets) {
    return withUse(snapshot);
  }
  const labels = new Set(snapshot.windows.map((window) => window.label));
  const resets = limitResets.resets.map((reset) => ({
    ...reset,
    refills: reset.refills.filter((label) => labels.has(label)),
  }));
  return withUse({ ...snapshot, limitResets: { ...limitResets, resets } });
}

/** Test isolation only. */
export function resetHeldLimitResetsForTests(): void {
  held.clear();
  queue = Promise.resolve();
}
