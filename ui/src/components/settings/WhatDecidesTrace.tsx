import { CheckCircle2, Circle, Info, Layers, SkipForward, TriangleAlert } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import { MODEL_LIST_CONTAINER, MODEL_ROW_DIVIDER } from "@/components/model-row-surface";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import type { WhatDecidesTraceModel } from "./what-decides-trace";

/**
 * "What decides?" explainer trace (05-ui-map-and-screens.md §2B).
 *
 * Displays the exact 6-step resolution chain:
 *   Session pin → Chat route → Rule → Pool strategy → Default strategy → Pool account order
 * highlighting which step won, which pool is active and why, and why skipped models/accounts were skipped.
 */
export function WhatDecidesTrace({
  trace,
  poolHref = "/admin/accounts",
  harnessSummary = null,
  loading = false,
  stale = false,
  failed = false,
}: {
  trace: WhatDecidesTraceModel;
  poolHref?: string;
  harnessSummary?: string | null;
  loading?: boolean;
  stale?: boolean;
  failed?: boolean;
}) {
  const inRouter = useInRouterContext();
  const showLoading = useDelayedTrue(loading, LOADER_DELAY_MS);
  const showHarnessOnly = !failed && Boolean(harnessSummary);
  const canRun =
    !failed &&
    !showHarnessOnly &&
    Boolean(trace.winningModelLabel) &&
    !trace.poolChatDisabled &&
    trace.activePoolExists &&
    !trace.poolStoreUnavailableFenced &&
    !trace.poolRefused;
  const resolvedPoolHref =
    trace.activePoolExists && !trace.poolStoreUnavailableFenced ? poolHref : "/admin/accounts";

  return (
    <section
      aria-label="What decides?"
      data-what-decides-trace
      className="space-y-4"
    >
      <div
        data-what-decides-header
        className="flex flex-col items-start gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
      >
        <div className="w-full min-w-0 space-y-1 sm:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-foreground">What decides?</h3>
            {!failed && !showHarnessOnly ? (
              <span
                data-what-decides-pool
                className="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap rounded-full [corner-shape:round] bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground"
              >
                <Layers className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="inline-flex min-w-0 items-center gap-1">
                  <span className="shrink-0">Active pool:</span>
                  {inRouter ? (
                    <Link
                      to={resolvedPoolHref}
                      className="relative inline-flex min-w-0 items-center underline decoration-muted-foreground/60 underline-offset-2 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:content-[''] [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:h-11 [@media(pointer:coarse)]:after:w-[max(100%,44px)] [@media(pointer:coarse)]:after:min-w-11 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2 motion-reduce:transition-none"
                    >
                      <span className="truncate">{trace.activePoolName}</span>
                    </Link>
                  ) : (
                    <span className="truncate">{trace.activePoolName}</span>
                  )}
                </span>
                {trace.poolStoreUnavailableFenced || (trace.poolRefused && !trace.activePoolExists) ? (
                  <span
                    data-what-decides-pool-source="unavailable"
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full [corner-shape:round] px-1.5 py-0.5 text-[10px] font-semibold",
                      availabilityToneClasses("automatic"),
                    )}
                  >
                    Unavailable
                  </span>
                ) : !trace.activePoolExists ? (
                  <span
                    data-what-decides-pool-source="deleted"
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full [corner-shape:round] px-1.5 py-0.5 text-[10px] font-semibold",
                      availabilityToneClasses("intent"),
                    )}
                  >
                    Deleted
                  </span>
                ) : trace.activePoolSourceLabel ? (
                  <span
                    data-what-decides-pool-source={trace.activePoolSource ?? undefined}
                    className="inline-flex shrink-0 items-center rounded-full [corner-shape:round] bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                  >
                    {trace.activePoolSourceLabel}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
          <p
            role="status"
            aria-live="polite"
            className="text-sm text-muted-foreground"
            data-what-decides-summary
          >
            {showLoading
              ? "Checking resolution chain…"
              : failed
                ? "Simulation failed — retry to inspect this context."
                : showHarnessOnly
                  ? harnessSummary
                  : trace.decidingSummary}
          </p>
          {!failed && !showHarnessOnly && trace.activePoolReason ? (
            <p className="text-xs text-muted-foreground" data-what-decides-pool-why>
              {trace.activePoolReason}
            </p>
          ) : null}
          {!failed && !showHarnessOnly && trace.poolConfirmationNote ? (
            <p
              className="flex items-start gap-1.5 text-xs text-foreground"
              data-what-decides-pool-confirmation
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
              <span className="min-w-0 break-words">{trace.poolConfirmationNote}</span>
            </p>
          ) : null}
          {!failed && !showHarnessOnly && trace.poolSimulationNote ? (
            <p
              className="text-xs text-muted-foreground break-words"
              data-what-decides-pool-simulation-note
            >
              {trace.poolSimulationNote}
            </p>
          ) : null}
          {stale && !loading && !failed ? (
            <p className="text-xs text-muted-foreground" data-what-decides-stale>
              Inputs changed — run simulation to refresh this trace.
            </p>
          ) : null}
        </div>

        {canRun ? (
          <div
            data-what-decides-winner
            className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-xl bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-surface sm:shrink-0"
          >
            <span>Runs:</span>
            <span className="min-w-0 break-words font-semibold text-foreground">
              {trace.winningModelLabel}
            </span>
            {trace.winningEffort ? (
              <span className="rounded-lg bg-[hsl(var(--button-hover))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--admin-row-foreground))]">
                {trace.winningEffort} effort
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {!failed && !showHarnessOnly ? (
        <>
          {trace.poolStoreUnavailableFenced ? (
            <Notice tone="warning" accent role="status" data-what-decides-fenced>
              <TriangleAlert aria-hidden="true" />
              <NoticeTitle>Pool settings unavailable</NoticeTitle>
              <NoticeText>
                {trace.poolRefusalReason ??
                  (trace.activePoolExists
                    ? "Pool settings could not be read, so this context is fenced to an empty Default Pool until the store recovers."
                    : "Pool settings could not be read, so chat paused until the store recovers.")}
              </NoticeText>
            </Notice>
          ) : trace.poolRefused && !trace.activePoolExists ? (
            <Notice tone="warning" accent role="status" data-what-decides-refused-pool>
              <TriangleAlert aria-hidden="true" />
              <NoticeTitle>Pool unavailable</NoticeTitle>
              <NoticeText>
                {trace.poolRefusalReason ??
                  "This account pool is unavailable, so nothing runs until another pool is chosen."}
              </NoticeText>
            </Notice>
          ) : !trace.activePoolExists ? (
            <Notice tone="danger" accent role="status" data-what-decides-missing-pool>
              <TriangleAlert aria-hidden="true" />
              <NoticeTitle>Assigned pool deleted</NoticeTitle>
              <NoticeText>
                The account pool assigned to this context no longer exists, so nothing runs until another pool is chosen.
              </NoticeText>
            </Notice>
          ) : null}

          {/* Exact 6-step precedence chain on one flat surface with hairline dividers */}
          <ol
            aria-label="Model resolution chain"
            data-what-decides-steps
            className={MODEL_LIST_CONTAINER}
          >
            {trace.steps.map((step, index) => {
              const isWon = step.state === "won";
              const isStopped = step.state === "stopped";
              const isNotReached = step.state === "not_reached";
              return (
                <li
                  key={step.id}
                  data-trace-step={step.id}
                  data-trace-state={step.state}
                  className={cn(
                    "flex flex-wrap items-start justify-between gap-x-4 gap-y-1 px-4 py-3 transition-colors duration-150 motion-reduce:transition-none",
                    MODEL_ROW_DIVIDER,
                    isWon
                      ? "bg-[color-mix(in_srgb,hsl(var(--primary))_6%,hsl(var(--card)))] shadow-[inset_0_0_0_1.5px_hsl(var(--ring)/0.35)]"
                      : isStopped
                        ? "bg-[color-mix(in_srgb,hsl(var(--status-warn))_8%,hsl(var(--card)))] shadow-[inset_0_0_0_1.5px_hsl(var(--status-warn)/0.35)]"
                        : isNotReached
                          ? "bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))]"
                          : "bg-card",
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <span
                      className={cn(
                        "inline-flex items-center gap-2 text-sm font-medium",
                        isNotReached ? "text-muted-foreground" : "text-foreground",
                      )}
                    >
                      <span
                        data-trace-step-badge
                        className={cn(
                          "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-[10px] font-semibold tabular-nums",
                          isWon
                            ? "bg-[color-mix(in_srgb,hsl(var(--primary))_14%,hsl(var(--card)))] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--ring)/0.3)]"
                            : isStopped
                              ? "bg-[color-mix(in_srgb,hsl(var(--status-warn))_16%,hsl(var(--card)))] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--status-warn)/0.35)]"
                              : "bg-[hsl(var(--button-hover))] text-[hsl(var(--admin-row-foreground))] shadow-[inset_0_0_0_1px_hsl(var(--button-border)/0.5)]",
                        )}
                      >
                        {index + 1}
                      </span>
                      <span>{step.label}</span>
                    </span>
                    <p className="pl-7 text-xs leading-snug text-muted-foreground break-words">
                      {step.detail}
                    </p>
                  </div>
                  <div className="shrink-0 pt-0.5">
                    {isWon ? (
                      <span
                        data-trace-won-badge
                        className="inline-flex items-center gap-1 rounded-full [corner-shape:round] bg-[color-mix(in_srgb,hsl(var(--primary))_12%,hsl(var(--card)))] px-2 py-0.5 text-[10px] font-semibold text-foreground shadow-[inset_0_0_0_1px_hsl(var(--ring)/0.25)]"
                      >
                        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                        Won
                      </span>
                    ) : isStopped ? (
                      <span
                        data-trace-stopped-badge
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full [corner-shape:round] px-2 py-0.5 text-[10px] font-semibold",
                          availabilityToneClasses("automatic"),
                        )}
                      >
                        <TriangleAlert className="h-3 w-3" aria-hidden="true" />
                        Stopped
                      </span>
                    ) : isNotReached ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                        <Circle className="h-2.5 w-2.5" aria-hidden="true" />
                        Not reached
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                        <SkipForward className="h-3 w-3" aria-hidden="true" />
                        Passed
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {/* Why skipped models/accounts were skipped */}
          {trace.skipped.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <TriangleAlert className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                <span>Skipped models &amp; accounts</span>
              </div>
              <ul data-what-decides-skipped className={MODEL_LIST_CONTAINER}>
                {trace.skipped.map((item) => (
                  <li
                    key={item.key}
                    data-skipped-item={item.key}
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs",
                      MODEL_ROW_DIVIDER,
                    )}
                  >
                    <span className="min-w-0 break-words font-medium text-foreground">
                      {item.modelLabel}
                    </span>
                    <span
                      className={cn(
                        "inline-flex max-w-full items-center rounded-lg px-2 py-0.5 text-xs font-medium",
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
        </>
      ) : null}
    </section>
  );
}
