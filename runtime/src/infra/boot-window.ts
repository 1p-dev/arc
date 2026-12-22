/**
 * "Wait for the boot window to clear" -- the shared way a piece of every-boot
 * work that is NOT boot-critical stays out of the boot window.
 *
 * It was written for the sandbox jail sweep (#669) and lived in
 * `agents/sandbox/users-reconcile.ts`. Flow-run rehydration needs exactly the
 * same discipline for exactly the same reason, and a flowdown module reaching
 * into the sandbox tree for it would be the wrong direction, so the helper is
 * infra now and `users-reconcile` re-exports it under its own names. Verbatim
 * lift: the two phases, the two caps, the quiet-sample run and the unref'd
 * sleep are unchanged, and `users-reconcile.boot-window.test.ts` still pins
 * them through the re-export.
 */

export type BootWindowWait = { waitedMs: number; reason: string };

/** Poll/probe knobs; only the pins pass them. */
export type BootWindowOptions = {
  readyPollMs?: number;
  readyCapMs?: number;
  lagProbeMs?: number;
  lagCeilingMs?: number;
  quietSamples?: number;
  idleCapMs?: number;
  isReady?: () => boolean;
};

/**
 * Whether the gateway has PUBLISHED readiness: the warm-up state that
 * `/health` serves says `ready`. Since #878 that is written only once the
 * boot steps have closed, so it is the end of the boot, where `__gatewayReady`
 * (the default `isReady` below) flips at the catalogue load, half way through
 * it. For work that must not compete with the boot steps at all. Read off
 * globalThis for the same reason as `__gatewayReady`.
 */
export function isGatewayReadinessPublished(): boolean {
  const state = (globalThis as Record<string, unknown>).__gatewayWarmupState as { status?: unknown } | undefined;
  return state?.status === "ready";
}

/**
 * Whether the gateway is in its boot window: the warm-up state says `starting`. Not `idle` (no gateway in this process,
 * such as a CLI or a test), not `failed` and not `ready`, so a caller that answers "still starting" never says it after
 * the boot, nor where no boot is running.
 */
export function isGatewayStarting(): boolean {
  const state = (globalThis as Record<string, unknown>).__gatewayWarmupState as { status?: unknown } | undefined;
  return state?.status === "starting";
}

/**
 * When the gateway published readiness (`isGatewayReadinessPublished`), in
 * epoch ms: the warm-up state's `finishedAt`. Null while it is not ready. For
 * background work that must wait until the gateway has been serving for a
 * while, not merely until the boot steps closed.
 */
export function gatewayReadySinceMs(): number | null {
  const state = (globalThis as Record<string, unknown>).__gatewayWarmupState as
    | { status?: unknown; finishedAt?: unknown }
    | undefined;
  if (state?.status !== "ready" || typeof state.finishedAt !== "string") {
    return null;
  }
  const at = Date.parse(state.finishedAt);
  return Number.isFinite(at) ? at : null;
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // Never hold a process open for this. The work behind the wait is
    // best-effort work on a runtime that is already serving; a CLI process
    // that happens to evaluate this module must still be able to exit.
    (t as unknown as { unref?: () => void }).unref?.();
  });
}

/**
 * Hold deferred boot work out of the boot window.
 *
 * The work is legitimately asynchronous but it is not free, and it competed
 * with boot: each awaited call is delivered behind whatever else boot is doing.
 * That is why such a span reads longer on heavier builds at a CONSTANT
 * workload (#669: 7.0 -> 8.5 -> 9.0s for the same two agents) -- `bootTime`
 * records WALL, and the wall of an awaited subprocess during boot is mostly
 * other people's work.
 *
 * Two bounded phases: wait for the runtime to report ready, then wait for the
 * event loop to go quiet. BOTH are capped, and the work runs when a cap
 * expires. The cap is the safety property, not a fallback: the work behind this
 * wait is work the platform is broken without, so a wait that could become
 * indefinite would be worse than the overlap it removes.
 */
export async function waitForBootWindowToClear(opts: BootWindowOptions = {}): Promise<BootWindowWait> {
  const readyPollMs = opts.readyPollMs ?? 250;
  const readyCapMs = opts.readyCapMs ?? 60_000;
  const lagProbeMs = opts.lagProbeMs ?? 50;
  const lagCeilingMs = opts.lagCeilingMs ?? 150;
  const quietSamples = opts.quietSamples ?? 2;
  const idleCapMs = opts.idleCapMs ?? 15_000;
  // `__gatewayReady` is the flag gateway-warmup.ts sets on the ready
  // transition. Read off globalThis rather than imported: this module is
  // evaluated in the plugin loader's second graph too, and the flag is
  // process-global by construction.
  const isReady = opts.isReady ?? (() => (globalThis as Record<string, unknown>).__gatewayReady === true);

  const startedAt = Date.now();
  let reason = "ready";
  while (!isReady()) {
    if (Date.now() - startedAt >= readyCapMs) {
      reason = "ready-cap";
      break;
    }
    await sleepUnref(readyPollMs);
  }

  const idleStartedAt = Date.now();
  let quiet = 0;
  while (quiet < quietSamples) {
    if (Date.now() - idleStartedAt >= idleCapMs) {
      reason = reason === "ready" ? "idle-cap" : reason;
      break;
    }
    const probeStartedAt = Date.now();
    await sleepUnref(lagProbeMs);
    const lag = Date.now() - probeStartedAt - lagProbeMs;
    // A run of quiet samples, not one: a single quiet tick between two heavy
    // boot tasks says nothing.
    quiet = lag <= lagCeilingMs ? quiet + 1 : 0;
  }

  return { waitedMs: Date.now() - startedAt, reason };
}

/**
 * `waitForBootWindowToClear`, with the ready phase keyed on published
 * readiness (`isGatewayReadinessPublished`) rather than the catalogue load:
 * for background work that must not compete with the boot steps the marker
 * waits for, such as the first walk of a file watcher's tree.
 */
export function waitForPublishedBootWindowToClear(opts: BootWindowOptions = {}): Promise<BootWindowWait> {
  return waitForBootWindowToClear({ isReady: isGatewayReadinessPublished, ...opts });
}
