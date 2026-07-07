import { AlertTriangle } from "lucide-react";
import { useSystemResources } from "@/monitors/hooks";
import { isStale } from "@/monitors/system-resources";

/**
 * Global slim banner shown while the gateway reports high/critical memory
 * pressure. Self-subscribing (shares the capability-gated monitor with the
 * topbar chip) and renders nothing otherwise, so mounting it unconditionally
 * in Layout costs nothing on healthy or older gateways.
 *
 * Deliberately not dismissible: unlike the plugin banner this reflects a live
 * condition that clears itself when pressure drops. A STALE snapshot must
 * therefore never show it: a wedged/disabled sampler keeps serving its last
 * reading forever, and the backend contract says stale reads as "unknown",
 * not as the recorded state (the chip and panel already honour this).
 */
export function PressureBanner() {
  const { data } = useSystemResources();
  const snapshot = data?.snapshot;
  if (!data || !snapshot) return null;
  const stale = data.stale || isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now());
  if (stale) return null;
  const state = snapshot.state;
  if (state !== "high" && state !== "critical") return null;

  const critical = state === "critical";
  const toneClasses = critical
    ? "border-destructive/30 bg-destructive/10 text-destructive"
    : "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]";

  return (
    <div className="mx-auto max-w-5xl px-6 pt-4">
      <div
        className={`rounded-lg border px-4 py-2 flex items-center gap-2.5 ${toneClasses}`}
        role="status"
      >
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <p className="text-xs font-medium text-foreground">
          System under memory pressure — new background jobs may be delayed.
        </p>
      </div>
    </div>
  );
}
