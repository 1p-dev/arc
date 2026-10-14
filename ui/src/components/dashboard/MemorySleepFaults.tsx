import { AlertTriangle, ChevronDown, ChevronRight, MessageCircleQuestion } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useMemorySystemsMonitor } from "@/monitors/hooks";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { DashboardAlertCard } from "./DashboardAlertCard";

function buildMemorySleepRepairPrompt(slugs: readonly string[]): string {
  return (
    "Use the `heal-engram` skill to inspect the current sleep failures for these Memory Spaces: " +
    `${slugs.join(", ")}. Repair the underlying problem wherever a safe, authorised repair is needed, ` +
    "verify the result, and tell me about any step that only I can take."
  );
}

export function MemorySleepFaults() {
  const { data } = useMemorySystemsMonitor();
  const { openWithPrompt } = useSiteAssist();
  const faulted = (data?.systems ?? [])
    .filter((system) => Boolean(system.sleep_fault_at))
    .sort((a, b) => (b.sleep_fault_at ?? "").localeCompare(a.sleep_fault_at ?? ""));

  if (faulted.length === 0) return null;

  return (
    <DashboardAlertCard
      tone="warning"
      icon={AlertTriangle}
      label="Memory sleep"
      ariaLabel="Memory sleep errors"
      title="Memory sleep needs attention"
      description={
        <>
          Player One could not finish organising{" "}
          {faulted.length === 1 ? "this Memory Space" : "these Memory Spaces"} in the
          background. Review the affected spaces, or ask the assistant to investigate and
          repair them.
        </>
      }
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="hidden h-8 px-3 text-xs md:inline-flex"
            onClick={() =>
              openWithPrompt(
                buildMemorySleepRepairPrompt(faulted.map((system) => system.slug)),
                { mode: "send" },
              )
            }
          >
            <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
            Fix with assistant
          </Button>
          {/* A popover rather than an expanding section: the card sits in the
              status row's grid, where growing would stretch the whole row. */}
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="h-8 px-3 text-xs">
                {`Show ${faulted.length} affected ${faulted.length === 1 ? "space" : "spaces"}`}
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[22rem] max-w-[calc(100vw-2rem)] p-0">
              <div className="divide-y divide-border">
                {faulted.map((system) => (
                  <Link
                    key={system.slug}
                    to={`/manage/memories/${encodeURIComponent(system.slug)}`}
                    className="group flex items-center gap-3 px-[14px] py-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-sm font-medium text-foreground">
                        {system.title || system.slug}
                      </div>
                      <div className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
                        {system.sleep_fault_reason ||
                          "The last sleep run failed and requires review."}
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
            </PopoverContent>
          </Popover>
        </>
      }
    />
  );
}

export default MemorySleepFaults;
