import { AlertTriangle, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";

import { useMemorySystemsMonitor } from "@/monitors/hooks";

export function MemorySleepFaults() {
  const { data } = useMemorySystemsMonitor();
  const faulted = (data?.systems ?? [])
    .filter((system) => Boolean(system.sleep_fault_at))
    .sort((a, b) => (b.sleep_fault_at ?? "").localeCompare(a.sleep_fault_at ?? ""));

  if (faulted.length === 0) return null;

  return (
    <section
      role="alert"
      aria-label="Memory sleep errors"
      className="overflow-hidden rounded-2xl border border-amber-500/35 bg-amber-500/10 shadow-sm"
    >
      <div className="flex items-start gap-3 border-b border-amber-500/20 px-4 py-3">
        <AlertTriangle aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Memory sleep needs attention</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            The last sleep run failed for {faulted.length} Memory Space{faulted.length === 1 ? "" : "s"}. Only a confirmed permanent fault confined to one space switches sleep off there; every other failure leaves the space enabled while Engram follows its global safety pause.
          </p>
        </div>
      </div>
      <div className="divide-y divide-amber-500/15">
        {faulted.map((system) => (
          <Link
            key={system.slug}
            to={`/manage/memories/${encodeURIComponent(system.slug)}`}
            className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <div className="min-w-0 flex-1">
              <div className="break-words text-sm font-medium text-foreground">{system.title || system.slug}</div>
              <div className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
                {system.sleep_fault_reason || "The last sleep run failed and requires review."}
              </div>
              <div className="mt-1 text-xs font-medium text-foreground/80">
                {system.sleep_enabled === false
                  ? "Sleep is off for this Memory Space. Repair it, then re-enable sleep."
                  : "Sleep remains enabled. Engram will retry after any global safety pause."}
              </div>
            </div>
            <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none" />
          </Link>
        ))}
      </div>
    </section>
  );
}

export default MemorySleepFaults;
