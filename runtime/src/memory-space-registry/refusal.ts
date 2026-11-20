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
