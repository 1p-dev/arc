import { CheckCircle2, Circle, Layers, SkipForward, TriangleAlert } from "lucide-react";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import type { WhatDecidesTraceModel } from "./what-decides-trace";

/**
 * "What decides?" explainer trace (05-ui-map-and-screens.md §2B).
 *
 * Displays the exact 6-step resolution chain:
 *   Session pin → Chat route → Rule → Pool strategy → Default strategy → Pool account order
 * highlighting which step won, which pool is active, and why skipped models/accounts were skipped.
 */
export function WhatDecidesTrace({
  trace,
  loading = false,
}: {
  trace: WhatDecidesTraceModel;
  loading?: boolean;
}) {
  return (
    <section
      aria-label="What decides?"
      data-what-decides-trace
      className="space-y-4 rounded-2xl border border-border/70 bg-card p-5 shadow-surface"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-foreground">What decides?</h3>
            <span
              data-what-decides-pool
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground"
            >
              <Layers className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
              Active pool: {trace.activePoolName}
            </span>
          </div>
          <p className="text-sm text-muted-foreground" data-what-decides-summary>
            {loading ? "Checking resolution chain…" : trace.decidingSummary}
          </p>
        </div>

        {trace.winningModelLabel && !trace.poolChatDisabled ? (
          <div
            data-what-decides-winner
            className="inline-flex flex-wrap items-center gap-1.5 rounded-xl bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary"
          >
            <span>Runs:</span>
            <span className="font-semibold text-foreground">{trace.winningModelLabel}</span>
            {trace.winningEffort ? (
              <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {trace.winningEffort} effort
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Exact 6-step precedence chain */}
      <ol
        aria-label="Model resolution chain"
        data-what-decides-steps
        className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3"
      >
        {trace.steps.map((step, index) => {
          const isWon = step.state === "won";
          const isNotReached = step.state === "not_reached";
          return (
            <li
              key={step.id}
              data-trace-step={step.id}
              data-trace-state={step.state}
              className={cn(
                "flex flex-col gap-1 rounded-xl border p-3 transition-colors",
                isWon
                  ? "border-primary/50 bg-primary/8 shadow-sm"
                  : isNotReached
                    ? "border-border/50 bg-muted/25 opacity-65"
                    : "border-border/70 bg-background/60",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-bold tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                  {step.label}
                </span>
                {isWon ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    Won
                  </span>
                ) : isNotReached ? (
                  <span className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                    <Circle className="h-2.5 w-2.5" aria-hidden="true" />
                    Not reached
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                    <SkipForward className="h-3 w-3" aria-hidden="true" />
                    Passed
                  </span>
                )}
              </div>
              <p className="text-xs leading-snug text-muted-foreground">{step.detail}</p>
            </li>
          );
        })}
      </ol>

      {/* Why skipped models/accounts were skipped */}
      {trace.skipped.length > 0 ? (
        <div
          data-what-decides-skipped
          className="space-y-2 rounded-xl border border-border/60 bg-muted/30 p-3.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <TriangleAlert className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>Skipped models &amp; accounts</span>
          </div>
          <ul className="space-y-1.5">
            {trace.skipped.map((item) => (
              <li
                key={item.key}
                data-skipped-item={item.key}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <span className="font-medium text-foreground">{item.modelLabel}</span>
                <span
                  className={cn(
                    "inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium",
                    availabilityToneClasses(item.tone),
                  )}
                >
                  {item.reason}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
