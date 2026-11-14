import { Check, Loader2, X, Zap } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TestControlProps } from "./types";

/**
 * The Test control every row that can be tested wears (Frank, 2026-11-14: "all
 * the test buttons are ugly"). A quiet pill, the muted tone with no outline,
 * and one result line beside it that wraps under it on a phone: a tick with the
 * model and the time, or a cross with what went wrong. The page owns the call
 * and passes the state; this names no model and calls nothing.
 */
export function TestControl({ label, state, disabledReason, onTest, className }: TestControlProps) {
  const testing = state?.status === "testing";
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", className)} data-model-test={state?.status ?? "idle"}>
      {/* A disabled button takes no pointer events, so its tooltip sits on a wrapper. */}
      <span className="inline-flex" title={disabledReason ?? "Send one real request and check it answers"}>
        <button
          type="button"
          aria-label={label}
          disabled={testing || disabledReason !== undefined}
          onClick={onTest}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-4"
        >
          {testing ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Zap className="size-3" aria-hidden="true" />}
          {testing ? "Testing" : "Test"}
        </button>
      </span>
      {/* Mounted while idle so a screen reader announces the first result; it takes no room until it has content. */}
      <div aria-live="polite" className="flex min-w-0 flex-1 basis-40 items-start gap-1.5 text-xs leading-5">
        {state?.status === "ok" ? (
          <>
            <Check className="mt-1 size-3 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
            <span
              className="min-w-0 truncate text-[hsl(var(--status-done))]"
              title={`${state.model}, ${state.latencyMs}ms${state.answer ? `, ${state.answer}` : ""}`}
            >
              <span className="sr-only">Test passed: </span>
              {state.model} &middot; {state.latencyMs}ms
              {state.answer ? <> &middot; {state.answer}</> : null}
            </span>
          </>
        ) : null}
        {state?.status === "fail" ? (
          <>
            <X className="mt-1 size-3 shrink-0 text-destructive" aria-hidden="true" />
            {/* A failure's message is the point, so it wraps instead of being cut off. */}
            <span
              className="min-w-0 break-words text-muted-foreground"
              title={`${state.title}${state.message ? `: ${state.message}` : ""}${state.kind ? ` (${state.kind})` : ""}`}
            >
              <span className="font-medium text-foreground">{state.title}</span>
              {state.message ? `: ${state.message}` : ""}
            </span>
          </>
        ) : null}
      </div>
    </div>
  );
}
