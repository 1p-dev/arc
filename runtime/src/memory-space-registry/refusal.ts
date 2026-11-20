/**
 * A memory space refusal: a code an agent or a log reads, and a sentence a
 * person reads, with what it is about. The attach path and the registry throw
 * it; the runtime methods and the tools hand it back as their own refusal.
 */

export class MemorySpaceRefusal extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "MemorySpaceRefusal";
    this.code = code;
    this.details = details;
  }
}

/**
 * A caller's input as a refusal quotes it: a string in quotes, cut to a length
 * a sentence can carry, and anything else by its type, so raw input is never
 * echoed bare into a sentence a model or a person reads.
 */
export function quotedInput(value: unknown): string {
  if (typeof value !== "string") {
    return value === undefined || value === null ? "(none)" : `(a ${typeof value})`;
  }
  const cut = value.length > 80 ? `${value.slice(0, 80)}...` : value;
  return JSON.stringify(cut);
}
