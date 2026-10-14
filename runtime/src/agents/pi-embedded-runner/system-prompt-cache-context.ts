import type { Context } from "@earendil-works/pi-ai";

const FINAL_SYSTEM_CONTEXT = Symbol("player-one.final-system-context");

type ContextWithFinalSystemContext = Context & {
  [FINAL_SYSTEM_CONTEXT]?: string;
};

/** Carry the hook-owned final suffix to provider payload wrappers without serialising it. */
export function withFinalSystemContextForCache(context: Context, finalSystemContext: string): Context {
  const trimmed = finalSystemContext.trim();
  if (!trimmed) {
    return context;
  }

  const next = { ...context } as ContextWithFinalSystemContext;
  Object.defineProperty(next, FINAL_SYSTEM_CONTEXT, {
    configurable: false,
    // Provider wrappers may clone Context with object spread while sanitising
    // messages. Enumerable symbols survive that clone but are still omitted
    // from JSON/provider payload serialisation.
    enumerable: true,
    value: trimmed,
    writable: false,
  });
  return next;
}

export function getFinalSystemContextForCache(context: Context): string | undefined {
  return (context as ContextWithFinalSystemContext)[FINAL_SYSTEM_CONTEXT];
}
