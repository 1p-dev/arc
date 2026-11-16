import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone } from "@/monitors/system-resources";

/** Near-max threshold: a value at or beyond 90% of its ceiling turns the readout red. */
export const NEAR_MAX_PCT = 90;

/**
 * The resources monitor's reading as the status controls show it: the figures, the pressure's tone, whether the
 * reading is stale, and the alerts (pressure at its worst, memory or CPU near its ceiling). The desktop corner's
 * segment (SystemResourcesChip) and the phone's bell (mobile/usePhoneBellStatus) read the same, so the bell turns red
 * on the alert the segment fills red for. `shown` is false while there is nothing to show (an older runtime, the
 * monitor off, no snapshot yet), where both render nothing.
 */
export function useResourcesReading() {
  const { data } = useSystemResources();
  const snapshot = data?.snapshot ?? null;
  const ready = Boolean(data?.available && snapshot);
  const cpuPct = snapshot?.cpu.percent ?? null;
  const memPct = snapshot?.memory.fraction !== null && snapshot?.memory.fraction !== undefined
    ? snapshot.memory.fraction * 100
    : null;
  const tone = snapshot ? pressureTone(snapshot.state) : null;
  const memNearMax = memPct !== null && memPct >= NEAR_MAX_PCT;
  const cpuNearMax = cpuPct !== null && cpuPct >= NEAR_MAX_PCT;
  const activeAlertKeys = [
    tone === "bad" && snapshot ? `pressure:${snapshot.state}` : null,
    memNearMax ? "memory:near-max" : null,
    cpuNearMax ? "cpu:near-max" : null,
  ].filter((value): value is string => value !== null);
  const shown = Boolean(data?.available && snapshot && tone !== null);
  // Stale when EITHER side says so: the server's flag catches a wedged sampler, the client comparison catches a dead
  // poll/WS path. Recomputed on every poll-driven re-render (the monitor emits change OR error each 15s cycle).
  const stale = shown && data && snapshot
    ? data.stale || isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now())
    : false;
  return {
    data,
    snapshot,
    ready,
    shown,
    stale,
    tone,
    cpuPct,
    memPct,
    memNearMax,
    cpuNearMax,
    activeAlertKeys,
    alert: activeAlertKeys.length > 0,
  };
}
