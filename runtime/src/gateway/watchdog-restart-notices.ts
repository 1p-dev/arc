import {
  consumeWatchdogRestartMarker,
  type WatchdogRestartMarker,
} from "../infra/systemd-watchdog.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("gateway/liveness");

// Turns a watchdog restart (#468) into the record the operator asked for: one
// ERROR journal line on the boot after the kill. systemd's own "Watchdog
// timeout!" line is free but easy to miss in a busy journal; this is the
// unmissable half, and it is what diagnostics greps for.
//
// Operator ruling 2026-08-19, verbatim: "we dont need the card, just the log
// entry so diagnostics can take care of it - if you really want to put a
// notice in the web ui notifications." So: no main-session transcript card
// (the first cut wrote a connection-status card here; removed). A web-UI
// notification would need a new runtime event plus a plugin subscriber, which
// is new plumbing for an optional nicety; it is filed as a follow-up, not
// built here.
//
// The marker is written by the unit's ExecStopPost hook (installed by
// scripts/install-gateway-watchdog.sh) because $SERVICE_RESULT is only
// visible there, never to the next start. Wired from server.impl.ts next to
// the safe-mode command notices, which are the same shape: "the previous
// instance died, say why".

export function formatWatchdogRestartLogLine(
  marker: WatchdogRestartMarker,
  windowSeconds?: number,
): string {
  return (
    `gateway restarted itself: event loop blocked >${windowSeconds ? `${windowSeconds}s` : "watchdog window"}; ` +
    `systemd watchdog killed the previous process at ${marker.at}` +
    (marker.exit ? ` (exit ${marker.exit})` : "") +
    `. Look for "Watchdog timeout" and the last "[event-loop] blocked" lines before it.`
  );
}

/**
 * Consume the ExecStopPost marker and, if the last stop was a watchdog kill,
 * write the ERROR line. Returns true when the previous instance was killed by
 * the watchdog. Fail open everywhere: this runs at boot and must never affect
 * startup.
 */
export function reportWatchdogRestart(deps?: {
  marker?: WatchdogRestartMarker | null;
  windowSeconds?: number;
  env?: NodeJS.ProcessEnv;
  logger?: Pick<typeof log, "error">;
}): boolean {
  const env = deps?.env ?? process.env;
  const marker = deps?.marker !== undefined ? deps.marker : consumeWatchdogRestartMarker(env);
  if (!marker) {
    return false;
  }
  const windowSeconds = deps?.windowSeconds ?? readWindowSeconds(env);
  (deps?.logger ?? log).error(formatWatchdogRestartLogLine(marker, windowSeconds));
  return true;
}

/** WATCHDOG_USEC is set on the new process too, so the line can name the window it was killed under. */
function readWindowSeconds(env: NodeJS.ProcessEnv): number | undefined {
  const usec = Number.parseInt(env.WATCHDOG_USEC ?? "", 10);
  return Number.isFinite(usec) && usec > 0 ? Math.round(usec / 1_000_000) : undefined;
}
