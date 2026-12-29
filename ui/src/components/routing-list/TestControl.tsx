import { Check, Loader2, X, Zap } from "lucide-react";
import type { TestButtonProps, TestResultProps, TestState } from "./types";

/**
 * The Test control of a routing row (Frank, 2026-11-14: "move the test button
 * somewhere sensible, think design"). The button is a quiet compact control in
 * the row's right-hand controls, the size of the minus and the menu beside it,
 * so a row stays one line. Its answer goes on the row's status line under the
 * name, where a row's fix sits: a tick with the model and the time, or a cross
 * with what went wrong. A row that cannot be tested shows no button at all.
 * The page owns the call and passes the state; this names no model and calls
 * nothing.
 */

/** What a screen reader hears when a test answers. */
function announcement(state: TestState | undefined): string {
  if (state?.status === "testing") return "Testing";
  if (state?.status === "ok") return `Test passed: ${state.model}, ${state.latencyMs} ms`;
  if (state?.status === "fail") return `Test failed: ${state.title}${state.message ? `: ${state.message}` : ""}`;
  return "";
}

export function TestButton({ label, state, onTest }: TestButtonProps) {
  const testing = state?.status === "testing";
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-busy={testing || undefined}
        disabled={testing}
        onClick={onTest}
        title="Send one real request and check it answers"
        data-model-test={state?.status ?? "idle"}
        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-progress [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:justify-center"
      >
        {/* The icon turns while it runs; the word stays, so the button never changes width. */}
        {testing ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Zap className="size-3.5" aria-hidden="true" />}
        Test
      </button>
      {/* Mounted before any answer so a screen reader announces the first one; it takes no room. */}
      <span aria-live="polite" className="sr-only">
        {announcement(state)}
      </span>
    </>
  );
}

export function TestResult({ state }: TestResultProps) {
  const ok = state.status === "ok";
  const detail = ok
    ? `${state.model} · ${state.latencyMs}ms${state.answer ? ` · ${state.answer}` : ""}`
    : `${state.title}${state.message ? `: ${state.message}` : ""}${state.kind ? ` (${state.kind})` : ""}`;
  return (
    <p
      data-model-test-result={state.status}
      title={detail}
      className="flex min-w-0 items-start gap-1.5 leading-5 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
    >
      {ok ? (
        <>
          <Check className="mt-1 size-3 shrink-0 text-[hsl(var(--tone-success-fg))]" aria-hidden="true" />
          <span className="min-w-0 truncate text-[hsl(var(--tone-success-fg))]">
            {state.model} &middot; {state.latencyMs}ms
            {state.answer ? <> &middot; {state.answer}</> : null}
          </span>
        </>
      ) : (
        <>
          <X className="mt-1 size-3 shrink-0 text-destructive" aria-hidden="true" />
          {/* A failure's message is the point, so it wraps instead of being cut off. */}
          <span className="min-w-0 break-words">
            <span className="font-medium text-foreground">{state.title}</span>
            {state.message ? `: ${state.message}` : ""}
          </span>
        </>
      )}
    </p>
  );
}
