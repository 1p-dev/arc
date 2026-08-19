import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import {
  consumeWatchdogRestartMarker,
  type WatchdogRestartMarker,
} from "../infra/systemd-watchdog.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("gateway/watchdog");

// Turns a watchdog restart (#468) into the two records the operator asked for:
// an ERROR journal line and a durable `connection-status` card on the main
// session, the #442/#453 pattern. systemd's own "Watchdog timeout!" line is
// free but easy to miss in a busy journal; this is the unmissable half. The
// marker is written by the unit's ExecStopPost hook (installed by
// scripts/install-gateway-watchdog.sh) because $SERVICE_RESULT is only visible
// there, never to the next start.
//
// Lives gateway-side so infra/ stays free of gateway imports; wired from
// server.impl.ts next to the safe-mode command notices, which are the same
// shape: "the previous instance died, tell the operator why".

export function formatWatchdogRestartNotice(
  marker: WatchdogRestartMarker,
  windowSeconds?: number,
): string {
  const window = windowSeconds
    ? `${Math.round(windowSeconds / 60)} minutes`
    : "the watchdog window";
  return (
    `The gateway restarted itself: its event loop was blocked for more than ${window}, ` +
    `so systemd's watchdog killed it at ${marker.at} and started a fresh process. ` +
    `Anything that was running at the time was cut off. See the gateway journal around that ` +
    `time for what was blocking (look for "Watchdog timeout" and the last "[event-loop] blocked" lines before it).`
  );
}

/**
 * Consume the ExecStopPost marker and, if the last stop was a watchdog kill,
 * write the journal line and the card. Returns true when a notice was written.
 * Fail open everywhere: this runs at boot and must never affect startup.
 */
export function writeWatchdogRestartNotice(deps?: {
  append?: typeof appendSystemEntry;
  resolveSessionKey?: () => string;
  marker?: WatchdogRestartMarker | null;
  windowSeconds?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const append = deps?.append ?? appendSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  const marker =
    deps?.marker !== undefined
      ? deps.marker
      : consumeWatchdogRestartMarker(deps?.env ?? process.env);
  if (!marker) {
    return false;
  }
  const windowSeconds = deps?.windowSeconds ?? readWindowSeconds(deps?.env ?? process.env);
  log.error(
    `gateway restarted itself: event loop blocked >${windowSeconds ? `${windowSeconds}s` : "watchdog window"}; ` +
      `systemd watchdog killed the previous process at ${marker.at}` +
      (marker.exit ? ` (exit ${marker.exit})` : ""),
  );
  try {
    const result = append({
      sessionKey: resolveSessionKey(),
      type: "connection-status",
      severity: "error",
      text: formatWatchdogRestartNotice(marker, windowSeconds),
      rollupKey: "gateway:watchdog-restart",
      // One card per kill: the main transcript outlives the process, so the
      // kill time is what makes a new incident distinct from the last one.
      idempotencyKey: `gateway-watchdog-restart:${marker.at}`,
      data: {
        source: "gateway-watchdog",
        status: "restarted",
        provider: "Gateway",
        at: marker.at,
        ...(marker.exit ? { exit: marker.exit } : {}),
        ...(windowSeconds ? { windowSeconds } : {}),
      },
    });
    if (!result.ok) {
      log.warn(`watchdog restart notice not written: ${result.error ?? "unknown"}`);
    }
  } catch (err) {
    log.warn(`watchdog restart notice failed: ${String(err)}`);
  }
  return true;
}

/** WATCHDOG_USEC is set on the new process too, so the card can name the window it was killed under. */
function readWindowSeconds(env: NodeJS.ProcessEnv): number | undefined {
  const usec = Number.parseInt(env.WATCHDOG_USEC ?? "", 10);
  return Number.isFinite(usec) && usec > 0 ? Math.round(usec / 1_000_000) : undefined;
}
