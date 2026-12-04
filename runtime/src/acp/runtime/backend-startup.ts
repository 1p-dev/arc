/**
 * The boot window in which an ACP turn waits for its backend instead of
 * failing.
 *
 * At boot the gateway resumes the runs a restart cut short, and starts
 * draining queued input, before plugin services start; a backend a plugin
 * registers appears only when its service starts. On roll 55 on mai a coding
 * harness's resume ran 1.4 s before acpx (then a plugin) registered, failed
 * with "ACP runtime backend is not configured", and was never tried again,
 * since a restart's continuation is consumed when it is claimed. Arc's own
 * client (`arc`) is core and registers before the recovery, so it never waits
 * here; the window stays for a backend a plugin brings. So the gateway opens this window before that recovery and says when
 * plugin services have started, and an ACP turn that meets a missing or
 * not-yet-ready backend meanwhile waits for it, up to a bound. Ordinary agent
 * turns never come here, and outside a boot nothing waits.
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isAcpRuntimeError } from "./errors.js";
import type { AcpRuntimeBackend } from "./registry.js";

/** How long from the start of a boot an ACP turn may wait for its backend. */
export const ACP_BACKEND_STARTUP_MAX_WAIT_MS = 120_000;

/** How long from the start of a boot an ACP turn on a paired computer may wait for its Sidekick node to reconnect. */
export const ACP_COMPUTER_STARTUP_MAX_WAIT_MS = 60_000;

const POLL_MS = 250;

type StartupWindow = {
  /** Plugin services are still starting, so a missing backend may yet register. */
  starting: boolean;
  deadline: number;
  /** Until when a turn on a paired computer may wait for its Sidekick node to reconnect after a restart. */
  computerDeadline: number;
};

type StartupState = { window?: StartupWindow };

const STATE_KEY = Symbol.for("player-one.acpRuntimeBackendStartup");

function startupState(): StartupState {
  return resolveGlobalSingleton<StartupState>(STATE_KEY, () => ({}));
}

/**
 * Opens the window, for the boot that starts now. The returned function says
 * plugin services have started: from then on a backend that is still missing
 * never will be, so a turn fails at once, while one that is registered but not
 * ready yet is still waited for until the window ends. Paired-computer Sidekick
 * reconnect waits run against `computerDeadline`, since Sidekick reconnects over
 * the network independently of local plugin services.
 */
export function holdAcpBackendsForStartup(
  params: { now?: number; maxWaitMs?: number; computerMaxWaitMs?: number } = {},
): () => void {
  const startedAt = params.now ?? Date.now();
  const window: StartupWindow = {
    starting: true,
    deadline: startedAt + (params.maxWaitMs ?? ACP_BACKEND_STARTUP_MAX_WAIT_MS),
    computerDeadline: startedAt + (params.computerMaxWaitMs ?? ACP_COMPUTER_STARTUP_MAX_WAIT_MS),
  };
  startupState().window = window;
  return () => {
    window.starting = false;
  };
}

/** How much longer a turn may wait for a backend, in ms: 0 means fail now. */
export function acpBackendStartupWaitMs(params: { missing: boolean; now?: number }): number {
  const window = startupState().window;
  if (!window || (params.missing && !window.starting)) {
    return 0;
  }
  return Math.max(0, window.deadline - (params.now ?? Date.now()));
}

/** How much longer a turn at boot may wait for a paired computer's Sidekick node to reconnect, in ms: 0 means fail now. */
export function acpComputerStartupWaitMs(params: { now?: number } = {}): number {
  const window = startupState().window;
  if (!window) {
    return 0;
  }
  return Math.max(0, window.computerDeadline - (params.now ?? Date.now()));
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The backend `require` names, waited for inside the boot window while it is
 * missing or not ready yet. Any other failure, one outside the window, and one
 * whose turn was stopped (`signal`), is thrown at once, as before. `onSettled`
 * hears how a wait ended; a turn that found its backend at once does not wait
 * and is not reported.
 */
export async function requireAcpBackendWhenReady(params: {
  require: () => AcpRuntimeBackend;
  signal?: AbortSignal;
  onSettled?: (outcome: "ready" | "gave-up", waitedMs: number) => void;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<AcpRuntimeBackend> {
  const now = params.now ?? Date.now;
  const wait = params.wait ?? sleep;
  const startedAt = now();
  let waited = false;
  for (;;) {
    try {
      const backend = params.require();
      if (waited) {
        params.onSettled?.("ready", now() - startedAt);
      }
      return backend;
    } catch (error) {
      const missing = isAcpRuntimeError(error) && error.code === "ACP_BACKEND_MISSING";
      const notReady = isAcpRuntimeError(error) && error.code === "ACP_BACKEND_UNAVAILABLE";
      const remainingMs = missing || notReady ? acpBackendStartupWaitMs({ missing, now: now() }) : 0;
      if (remainingMs <= 0 || params.signal?.aborted) {
        if (waited) {
          params.onSettled?.("gave-up", now() - startedAt);
        }
        throw error;
      }
      waited = true;
      await wait(Math.min(POLL_MS, remainingMs), params.signal);
    }
  }
}

export const __testing = {
  resetAcpBackendStartupForTests(): void {
    delete startupState().window;
  },
};
