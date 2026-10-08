import { AlertTriangle } from "lucide-react";
import { useSystemResources } from "@/monitors/hooks";
import { isStale } from "@/monitors/system-resources";
import { Notice, NoticeText } from "@/components/ui/notice";

/**
 * Global slim banner shown while the runtime reports high/critical memory
 * pressure. Self-subscribing (shares the capability-gated monitor with the
 * topbar chip) and renders nothing otherwise, so mounting it unconditionally
 * in Layout costs nothing on healthy or older runtimes.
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

  return (
    <div className="mx-auto max-w-5xl px-6 pt-4">
      <Notice tone={critical ? "danger" : "warning"} accent role="status">
        <AlertTriangle aria-hidden="true" />
        <NoticeText>
          System under memory pressure — new background jobs may be delayed.
        </NoticeText>
      </Notice>
    </div>
  );
}
