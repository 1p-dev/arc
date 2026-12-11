// Process-wide import lifecycle events for event-driven waiting (`wait-job.ts`)
// without polling the disk. Backed by a global singleton so both module graphs
// (runtime + plugin loader) observe the same events.

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ImportPhase, ImportStatusV7 } from "./full-contracts.js";

const log = createSubsystemLogger("backup");

export type ImportJobEvent =
  | { kind: "phaseChanged"; importId: string; status: ImportStatusV7; phase: ImportPhase }
  | { kind: "partReceived"; importId: string; partsReceived: number; partCount: number | null }
  | { kind: "settled"; importId: string; status: ImportStatusV7; phase: ImportPhase }
  | { kind: "discarded"; importId: string };

export type ImportJobListener = (event: ImportJobEvent) => void;

function listeners(): Set<ImportJobListener> {
  return resolveGlobalSingleton(Symbol.for("player-one.backup.import-events.listeners"), () => new Set());
}

/** Subscribe to import lifecycle events in this process. Returns the unsubscribe function. */
export function subscribeImportEvents(listener: ImportJobListener): () => void {
  listeners().add(listener);
  return () => {
    listeners().delete(listener);
  };
}

/** Notify every listener of an import lifecycle transition. Never throws. */
export function emitImportEvent(event: ImportJobEvent): void {
  for (const listener of listeners()) {
    try {
      listener(event);
    } catch (error) {
      log.warn(`import event listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
