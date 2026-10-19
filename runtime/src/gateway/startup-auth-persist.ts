/**
 * The startup-auth persist, retried off the boot path (#698).
 *
 * `ensureGatewayStartupAuth` replaces a gateway-auth credential it cannot
 * resolve, generates a token when nothing else protects the gateway, and
 * persists the result. That write is a compare-and-swap against the boot read,
 * so anything else touching the config in the same boot -- the container
 * reconcile, plugin auto-enable, a channel writer, an operator's `config set`
 * -- makes it throw `ConfigWriteConflictError`. Nothing caught it, so the
 * gateway failed to START over a write it could simply have retried; on a busy
 * box that race is the standing `server.preauth-hardening` red.
 *
 * The recovery is to keep booting on the credential already in memory and
 * re-apply the auth change afterwards. The conflict says the config moved, so
 * the retry never re-sends the boot's document: it takes the config as it now
 * is, through `mutateConfigFile` (the shared write lease, a fresh read inside
 * it, then the one write transaction), and applies only the fields the boot
 * changed. The first rung of the delay schedule keeps the write off the boot
 * path, where it would invalidate the CAS baseline of a writer still finishing
 * the boot -- which is the defect this repairs, pointed the other way.
 */

import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { sleepWithAbort } from "../infra/backoff.js";
import type { BootJobs } from "./boot-jobs.js";

/**
 * The auth change a boot made in memory and could not save: everything
 * `replaceUnavailableGatewayAuthRef` and the generated-token step do to
 * `gateway`, and nothing else. Expressed as a delta rather than a document so
 * the retry can apply it to a config that has moved on.
 */
export type GatewayAuthPersistIntent = {
  /**
   * The token the gateway is serving on, or null to drop a configured token
   * the boot could not resolve (the gateway is running on an env token, and
   * the dead ref is what the boot was removing).
   */
  token: string | null;
  /** The recovery dropped an unavailable password ref alongside the token. */
  clearPassword: boolean;
  /** Tailscale Funnel needs password auth, so the recovery turned it off. */
  disableTailscaleFunnel: boolean;
};

export type GatewayAuthPersistRetryDeps = {
  mutate: typeof mutateConfigFile;
  warn: (message: string) => void;
  /** Ends early, rejecting, when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** One rung per attempt: the wait BEFORE that attempt. */
  delaysMs: readonly number[];
};

/**
 * Four attempts across roughly two minutes. The first rung clears a normal
 * boot (about 25s on bare metal, longer on a loaded tenant); the rest cover a
 * writer that is still busy afterwards. Bounded, because a credential that
 * cannot be written after two minutes needs an operator, not a louder loop.
 */
export const GATEWAY_AUTH_PERSIST_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];

export const GATEWAY_AUTH_PERSIST_RETRY_LABEL = "gateway-startup-auth-retry";

/**
 * Unref'd while nothing can cancel the retry. With the gateway's close signal,
 * close ends the wait instead, so the timer need not be unref'd.
 */
function sleepBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return signal ? sleepWithAbort(ms, signal) : sleepUnref(ms);
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    // A pending retry must never be the reason a process stays alive.
    timer.unref?.();
  });
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type MutableRecord = Record<string, unknown>;

/**
 * The child record at `key`, created if it is missing or is not a record. A
 * config read off disk is untrusted shape: `gateway` could be a string, and
 * this must not throw inside a retry nobody is waiting on.
 */
function ensureRecord(parent: MutableRecord, key: string): MutableRecord {
  const existing = parent[key];
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    return existing as MutableRecord;
  }
  const created: MutableRecord = {};
  parent[key] = created;
  return created;
}

/**
 * Apply the boot's auth delta to a freshly read config, in place. Returns
 * whether anything actually changed: a config that already carries the intent
 * is left alone and nothing is written, so a repeat run is a no-op rather than
 * a second write.
 */
export function applyGatewayAuthPersistIntent(config: MutableRecord, intent: GatewayAuthPersistIntent): boolean {
  let changed = false;
  const gateway = ensureRecord(config, "gateway");
  const auth = ensureRecord(gateway, "auth");
  if (auth.mode !== "token") {
    auth.mode = "token";
    changed = true;
  }
  if (intent.token === null) {
    if (auth.token !== undefined) {
      delete auth.token;
      changed = true;
    }
  } else if (auth.token !== intent.token) {
    auth.token = intent.token;
    changed = true;
  }
  if (intent.clearPassword && auth.password !== undefined) {
    delete auth.password;
    changed = true;
  }
  if (intent.disableTailscaleFunnel) {
    const tailscale = ensureRecord(gateway, "tailscale");
    if (tailscale.mode !== "off") {
      tailscale.mode = "off";
      changed = true;
    }
  }
  return changed;
}

let testDeps: Partial<GatewayAuthPersistRetryDeps> | undefined;
let pending: Promise<void> | undefined;

function resolveDeps(overrides: Partial<GatewayAuthPersistRetryDeps>): GatewayAuthPersistRetryDeps {
  return {
    mutate: mutateConfigFile,
    warn: (message: string) => console.warn(message),
    sleep: sleepBeforeRetry,
    delaysMs: GATEWAY_AUTH_PERSIST_RETRY_DELAYS_MS,
    ...testDeps,
    ...overrides,
  };
}

export type GatewayAuthPersistRetryOutcome = "persisted" | "already-current" | "failed";

/**
 * Re-apply a startup-auth change the boot could not save. Waits before every
 * attempt, so the caller may await this from the boot path only in a test.
 */
export async function retryGatewayAuthPersist(
  intent: GatewayAuthPersistIntent,
  overrides: Partial<GatewayAuthPersistRetryDeps> = {},
  // The gateway's close (`gateway/boot-jobs.ts`): it ends the wait between
  // attempts and drops an attempt that has not begun, rejecting. The next
  // boot recovers the credential again.
  signal?: AbortSignal,
): Promise<GatewayAuthPersistRetryOutcome> {
  const deps = resolveDeps(overrides);
  let lastError: unknown;
  for (const delayMs of deps.delaysMs) {
    await deps.sleep(delayMs, signal);
    try {
      const outcome = await deps.mutate(
        (config) => (applyGatewayAuthPersistIntent(config, intent) ? "persisted" : SKIP_WRITE),
        { label: GATEWAY_AUTH_PERSIST_RETRY_LABEL, signal },
      );
      return outcome === SKIP_WRITE ? "already-current" : "persisted";
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      lastError = err;
    }
  }
  deps.warn(
    `[gateway] gateway-auth startup persist was not saved after ${deps.delaysMs.length} attempts: ${describeError(lastError)}. ` +
      "The gateway is running on a credential that is not in the config, and the next restart will recover again.",
  );
  return "failed";
}

/**
 * Fire and forget: the boot must not wait for this, and it must not fail
 * because of it either.
 */
export function scheduleGatewayAuthPersistRetry(
  intent: GatewayAuthPersistIntent,
  overrides: Partial<GatewayAuthPersistRetryDeps> = {},
  // The booting gateway's owner: the retry is one of its jobs, so the
  // gateway's close stops it. Without one (a caller outside a gateway boot) it
  // runs detached.
  bootJobs?: Pick<BootJobs, "start">,
): void {
  if (bootJobs) {
    bootJobs.start(GATEWAY_AUTH_PERSIST_RETRY_LABEL, (signal) => retryGatewayAuthPersist(intent, overrides, signal));
    return;
  }
  const attempt = retryGatewayAuthPersist(intent, overrides).then(
    () => {},
    () => {},
  );
  pending = pending ? pending.then(() => attempt) : attempt;
}

/** Test-only: the scheduled retries, so a case can wait for them to settle. */
export function whenGatewayAuthPersistRetryIdleForTests(): Promise<void> {
  return pending ?? Promise.resolve();
}

/** Test-only: fast, deterministic deps for a retry a product path schedules. */
export function setGatewayAuthPersistRetryDepsForTests(deps?: Partial<GatewayAuthPersistRetryDeps>): void {
  testDeps = deps;
}

/** Test-only: forget the scheduled chain and any injected deps. */
export function resetGatewayAuthPersistRetryForTests(): void {
  testDeps = undefined;
  pending = undefined;
}
