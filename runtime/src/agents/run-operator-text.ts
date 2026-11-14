/**
 * The operator's own words that started a run, held for the run so a tool can
 * check an agent's claim that it was told to choose a model
 * (`agents/agent-model-choice.ts`, canon/agent-model-choice.ts).
 *
 * Only words the operator wrote count: an owner's turn (the operator, or a
 * harness with `mcp.owner`) whose message entered from the operator's side. A
 * message from another session (another agent's words, even on an operator
 * turn), the runtime's own entries, a channel stranger and a harness without
 * `mcp.owner` hold nothing.
 */

import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const heldTexts = resolveGlobalSingleton(Symbol.for("player-one.runOperatorTexts"), () => ({
  byRunId: new Map<string, string>(),
})).byRunId;

/** Pure. The run's prompt when the operator wrote it, else undefined. */
export function operatorTextOfRun(run: {
  prompt?: string;
  senderIsOwner?: boolean;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
}): string | undefined {
  if (run.senderIsOwner !== true) {
    return undefined;
  }
  const kind = run.inputProvenance?.kind;
  if (kind === "inter_session" || kind === "internal_system") {
    return undefined;
  }
  if (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0) {
    return undefined;
  }
  const text = run.prompt?.trim();
  return text ? text : undefined;
}

/** Hold a run's operator text for as long as the run lasts; the returned function lets it go. */
export function holdRunOperatorText(runId: string | undefined, text: string | undefined): () => void {
  const id = runId?.trim();
  if (!id || !text) {
    return () => {};
  }
  heldTexts.set(id, text);
  return () => {
    if (heldTexts.get(id) === text) {
      heldTexts.delete(id);
    }
  };
}

/** The operator's words that started this run, or undefined when it has none (or is not held here). */
export function readRunOperatorText(runId: string | undefined): string | undefined {
  const id = runId?.trim();
  return id ? heldTexts.get(id) : undefined;
}
