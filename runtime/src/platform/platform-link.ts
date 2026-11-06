/**
 * The platform link: the runtime asking the control plane, with the instance
 * credential it already holds, whether an upgrade is waiting, and starting one
 * from inside the instance (private-repo/1p/plans/platform-sign-in/PLAN.md, "Platform link").
 *
 * One poller for the whole gateway. It is wired from `server.impl.ts` beside the
 * npm update check and started only when `createPlayerOneAdminClientFromEnv()`
 * gives a client: a self-hosted install has no control plane, and this module
 * must cost it nothing and say nothing. The first poll runs thirty seconds after
 * boot; after that every five minutes with jitter, so a fleet of tenants does
 * not ask in step.
 *
 * The control plane is asynchronous. `GET` is the honest status; a `202` from
 * `POST` means the upgrade is queued, and the pod is replaced later, so the
 * runtime that asked never observes "done" from inside. The UI learns of the
 * roll through its reconnect path and never reloads on its own.
 *
 * Failure keeps the last value. A poll that fails leaves `status` as it was,
 * records the error for the status RPC, and logs ONCE for the outage, with one
 * line when the link recovers. The state sits on a process-wide slot
 * (`resolveGlobalSingleton`), as every cache a second module graph could
 * re-evaluate does (engram: plugin-double-evaluation). Nothing here feeds the
 * cached prompt prefix: an upgrade being available is exactly the kind of fact
 * that moves between two turns of one session.
 *
 * When the status fingerprint changes, the poller broadcasts
 * `platform.upgrade.changed {status}` to operator connections (guarded to the
 * read scope in `server-broadcast.ts`, advertised in `server-methods-list.ts`).
 */

import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createPlayerOneAdminClientFromEnv,
  PlayerOneAdminApiError,
  type PlayerOneAdminClient,
  type SidecarUpgradeRequest,
  type SidecarUpgradeStatus,
} from "./player-one-admin/client.js";

export const PLATFORM_UPGRADE_CHANGED_EVENT = "platform.upgrade.changed";

/** Late enough that the control plane's own boot work is not what the first poll hits. */
export const PLATFORM_LINK_BOOT_DELAY_MS = 30_000;
/** Five minutes, the same cadence as the component-versions refresh. */
export const PLATFORM_LINK_INTERVAL_MS = 5 * 60_000;
/** Plus or minus this share of the interval, so tenants do not poll in step. */
export const PLATFORM_LINK_JITTER = 0.2;
/** The status RPC refreshes first when the last attempt is older than this. */
export const PLATFORM_LINK_FRESH_MS = 60_000;
/** An error message kept for the status RPC is cut here: a proxy's HTML error page is not a status. */
const PLATFORM_LINK_ERROR_MAX_CHARS = 200;

export type PlatformUpgradeChangedPayload = { status: SidecarUpgradeStatus | null };

/** What `platform.upgrade.status` answers. */
export type PlatformLinkSnapshot = {
  /** True when the instance holds a control-plane credential. False on a self-hosted install. */
  configured: boolean;
  /** The last status the control plane gave, kept across failed polls. Null before the first success. */
  status: SidecarUpgradeStatus | null;
  /** When `status` was last read successfully. */
  lastPolledAtMs: number | null;
  /** The last poll's failure, or null when the last poll succeeded. */
  lastError: string | null;
};

export type PlatformUpgradeStartResult =
  | { ok: true; operationId: string }
  | { ok: false; reason: "not_configured" | "busy" | "refused" | "failed"; message: string; status?: number };

export type PlatformLinkBroadcast = (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;

export type PlatformLinkLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type PlatformLinkDeps = {
  broadcast: PlatformLinkBroadcast;
  logger: PlatformLinkLogger;
  /** The client to poll with; tests pass one over a fake fetch. Defaults to the env-configured client. */
  client?: PlayerOneAdminClient;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  random?: () => number;
};

type PlatformLinkState = {
  client: PlayerOneAdminClient | null;
  broadcast: PlatformLinkBroadcast | null;
  logger: PlatformLinkLogger | null;
  now: () => number;
  status: SidecarUpgradeStatus | null;
  fingerprint: string | null;
  lastPolledAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastError: string | null;
  /** True between the first failed poll of an outage and the next success: the one log line per outage. */
  outage: boolean;
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * True from a start until its stop. Not derived from `timer`: the timer is
   * null for the whole of an in-flight tick, and a second start arriving then
   * must still find the poller running rather than fork a second chain.
   */
  started: boolean;
  /**
   * Bumped by every start. A tick chain re-arms only while the generation it
   * was started under is current, so a chain whose stop landed mid-tick dies
   * out instead of re-arming beside the chain a later start began. The same
   * number binds a stop to its own start: a stale stop is a no-op.
   */
  generation: number;
};

function createState(): PlatformLinkState {
  return {
    client: null,
    broadcast: null,
    logger: null,
    now: Date.now,
    status: null,
    fingerprint: null,
    lastPolledAtMs: null,
    lastAttemptAtMs: null,
    lastError: null,
    outage: false,
    inFlight: null,
    timer: null,
    started: false,
    generation: 0,
  };
}

function linkState(): PlatformLinkState {
  return resolveGlobalSingleton<PlatformLinkState>(Symbol.for("player-one.platform.link"), createState);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The control plane's answer, checked field by field. The body is JSON from our
 * own control plane, but a proxy in front of it can answer anything with a 200,
 * and a status that is not an object must read as a failed poll (last value
 * kept) rather than as an upgrade with no target.
 */
export function normalizeUpgradeStatus(raw: unknown): SidecarUpgradeStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("the upgrade status is not an object");
  }
  const record = raw as Record<string, unknown>;
  const current =
    record.current && typeof record.current === "object" ? (record.current as Record<string, unknown>) : {};
  const targetRaw =
    record.target && typeof record.target === "object" ? (record.target as Record<string, unknown>) : null;
  const target =
    targetRaw && typeof targetRaw.name === "string"
      ? {
          name: targetRaw.name,
          gateway: asString(targetRaw.gateway) ?? "",
          ui: asString(targetRaw.ui) ?? "",
        }
      : null;
  return {
    upgradeAvailable: record.upgradeAvailable === true,
    current: { gateway: asString(current.gateway) ?? "", ui: asString(current.ui) ?? "" },
    target,
    deadline: asString(record.deadline),
    state: asString(record.state),
    operationId: asString(record.operationId),
  };
}

/** One line, bounded, with nothing from the request on it: the token rides the header, never an error. */
function describeError(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return message.length > PLATFORM_LINK_ERROR_MAX_CHARS
    ? `${message.slice(0, PLATFORM_LINK_ERROR_MAX_CHARS)}...`
    : message || "unknown error";
}

/** The control plane's `{message}` refusal body, or the HTTP status when the body is not that. */
function refusalMessage(error: PlayerOneAdminApiError): string {
  try {
    const parsed = JSON.parse(error.body) as unknown;
    if (parsed && typeof parsed === "object" && typeof (parsed as { message?: unknown }).message === "string") {
      return describeError(new Error((parsed as { message: string }).message));
    }
  } catch {
    // Not JSON: fall through to the status line.
  }
  return `the control plane answered HTTP ${error.status}`;
}

/** The interval with jitter applied, for the next tick. */
export function jitterPlatformLinkInterval(intervalMs: number, random: () => number = Math.random): number {
  const spread = intervalMs * PLATFORM_LINK_JITTER;
  return Math.max(PLATFORM_LINK_FRESH_MS, Math.round(intervalMs - spread + random() * spread * 2));
}

function snapshotOf(state: PlatformLinkState, configured: boolean): PlatformLinkSnapshot {
  return {
    configured,
    status: state.status,
    lastPolledAtMs: state.lastPolledAtMs,
    lastError: state.lastError,
  };
}

/**
 * The client the link polls with, or the env-configured one when the poller was
 * never started in this process (a minimal test gateway, a unit test). Undefined
 * on a self-hosted install. Never cached from the env: the poller's own client
 * is the only one kept, so a test that injects one is not shadowed by a stale
 * env read.
 */
function resolveClient(state: PlatformLinkState): PlayerOneAdminClient | undefined {
  return state.client ?? createPlayerOneAdminClientFromEnv();
}

async function pollOnce(state: PlatformLinkState, client: PlayerOneAdminClient): Promise<void> {
  state.lastAttemptAtMs = state.now();
  try {
    const status = normalizeUpgradeStatus(await client.getUpgradeStatus());
    state.status = status;
    state.lastPolledAtMs = state.now();
    state.lastError = null;
    if (state.outage) {
      state.outage = false;
      state.logger?.info("platform link restored");
    }
    const fingerprint = JSON.stringify(status);
    if (fingerprint !== state.fingerprint) {
      state.fingerprint = fingerprint;
      const payload: PlatformUpgradeChangedPayload = { status };
      state.broadcast?.(PLATFORM_UPGRADE_CHANGED_EVENT, payload, { dropIfSlow: true });
    }
  } catch (error) {
    // The last status stands: a blip must not take a banner down and put it
    // back up, and the RPC carries the error beside the value it still has.
    state.lastError = describeError(error);
    if (!state.outage) {
      state.outage = true;
      state.logger?.warn(`platform link poll failed: ${state.lastError}`);
    }
  }
}

/** One poll at a time: a tick and an RPC refresh that overlap share the same read. */
function runPoll(state: PlatformLinkState, client: PlayerOneAdminClient): Promise<void> {
  if (!state.inFlight) {
    state.inFlight = pollOnce(state, client).finally(() => {
      state.inFlight = null;
    });
  }
  return state.inFlight;
}

/** Read the cached link state. Cheap, no I/O. */
export function getPlatformLinkSnapshot(): PlatformLinkSnapshot {
  const state = linkState();
  return snapshotOf(state, resolveClient(state) !== undefined);
}

/**
 * Poll now, unless the last attempt is younger than `maxAgeMs`, then answer the
 * snapshot. The status RPC calls this with `PLATFORM_LINK_FRESH_MS` so a page
 * opened between ticks reads something recent without turning every open into
 * a control-plane call. Measured from the last ATTEMPT: during an outage the
 * last success only gets older, and that must not make every call a retry.
 */
export async function refreshPlatformLink(opts: { maxAgeMs?: number } = {}): Promise<PlatformLinkSnapshot> {
  const state = linkState();
  const client = resolveClient(state);
  if (!client) {
    return snapshotOf(state, false);
  }
  // A poll already under way is the answer being fetched: wait for it rather
  // than reading the attempt stamp it has just written and answering the
  // snapshot from before it.
  if (state.inFlight) {
    await state.inFlight;
    return snapshotOf(state, true);
  }
  const maxAgeMs = opts.maxAgeMs ?? 0;
  if (state.lastAttemptAtMs !== null && state.now() - state.lastAttemptAtMs < maxAgeMs) {
    return snapshotOf(state, true);
  }
  await runPoll(state, client);
  return snapshotOf(state, true);
}

/**
 * Ask the control plane to upgrade this instance, in the acting user's name.
 * `ok` carries the operation id of a queued upgrade; the refusals are the
 * control plane's own (`busy`: an operation is already active; `refused`: not
 * active, nothing published, a downgrade, already current), with its sentence.
 * A queued upgrade also kicks a refresh so the next status read shows it.
 */
export async function requestPlatformUpgrade(request: SidecarUpgradeRequest): Promise<PlatformUpgradeStartResult> {
  const state = linkState();
  const client = resolveClient(state);
  if (!client) {
    return { ok: false, reason: "not_configured", message: "This instance is not linked to a control plane." };
  }
  const body: SidecarUpgradeRequest = {};
  if (request.userId) {
    body.userId = request.userId;
  }
  if (request.userEmail) {
    body.userEmail = request.userEmail;
  }
  try {
    const response = await client.requestUpgrade(body);
    const operationId = asString((response as { operationId?: unknown } | null)?.operationId);
    if (!operationId) {
      return {
        ok: false,
        reason: "failed",
        message: "The control plane accepted the upgrade without an operation id.",
      };
    }
    void refreshPlatformLink().catch(() => {});
    return { ok: true, operationId };
  } catch (error) {
    if (error instanceof PlayerOneAdminApiError) {
      if (error.status === 409) {
        return { ok: false, reason: "busy", message: refusalMessage(error), status: error.status };
      }
      if (error.status === 400) {
        return { ok: false, reason: "refused", message: refusalMessage(error), status: error.status };
      }
      return { ok: false, reason: "failed", message: refusalMessage(error), status: error.status };
    }
    return { ok: false, reason: "failed", message: describeError(error) };
  }
}

/**
 * The stop for the poller started under `generation`. Bound to that start:
 * once the poller has stopped, or a later start has moved the generation on,
 * it does nothing, so a gateway closing late cannot halt the poller of the
 * gateway that started after it.
 */
function stopFor(state: PlatformLinkState, generation: number): () => void {
  return () => {
    if (!state.started || state.generation !== generation) {
      return;
    }
    state.started = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  };
}

/**
 * Start the gateway's one platform poller. Returns the stop function, or null
 * when there is no control plane to poll (self-hosted: silent by design). A
 * second start while the first runs, a tick in flight included, returns a stop
 * for the running poller rather than scheduling another.
 */
export function startPlatformLink(deps: PlatformLinkDeps): (() => void) | null {
  const client = deps.client ?? createPlayerOneAdminClientFromEnv(deps.env ?? process.env);
  if (!client) {
    return null;
  }
  const state = linkState();
  if (state.started) {
    return stopFor(state, state.generation);
  }
  const generation = state.generation + 1;
  state.generation = generation;
  state.started = true;
  state.client = client;
  state.broadcast = deps.broadcast;
  state.logger = deps.logger;
  state.now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  const schedule = (delayMs: number) => {
    // Stopped, or superseded by a later start while this chain's tick was in
    // flight: the chain dies out here rather than re-arming beside the new one.
    if (!state.started || state.generation !== generation) {
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      // `runPoll` settles without rejecting (the poll keeps its own errors), so
      // the chain below only reschedules; the trailing catch is the guarantee
      // that a tick can never surface as an unhandled rejection.
      void runPeriodicTask(
        "platform-link",
        () => runPoll(state, client),
        (error) => deps.logger.warn(`platform link tick failed: ${describeError(error)}`),
      )
        .finally(() => schedule(jitterPlatformLinkInterval(PLATFORM_LINK_INTERVAL_MS, random)))
        .catch(() => {});
    }, delayMs);
    state.timer.unref?.();
  };

  schedule(PLATFORM_LINK_BOOT_DELAY_MS);
  deps.logger.info(
    `platform link started (every ${Math.round(PLATFORM_LINK_INTERVAL_MS / 60_000)} min, first poll in ${Math.round(PLATFORM_LINK_BOOT_DELAY_MS / 1000)}s)`,
  );
  return stopFor(state, generation);
}

export function resetPlatformLinkForTests(): void {
  const state = linkState();
  if (state.timer) {
    clearTimeout(state.timer);
  }
  // The generation keeps counting across a reset so a tick still in flight
  // from the previous test cannot re-arm under the next test's first start.
  Object.assign(state, createState(), { generation: state.generation + 1 });
}
