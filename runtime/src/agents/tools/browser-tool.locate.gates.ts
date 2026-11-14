/**
 * The two gates the goal loop puts before any press, as the locate path's own retries use them (a covered
 * click's dismissal, a cut-off step run again): no secret field holding what this call did not type, and the
 * commit question. Each answers null when the press may go ahead and otherwise says why not, as a reason
 * that ends "so nothing was pressed" in the caller's line. Where nothing can answer, nothing is pressed.
 */

import { commitStops } from "../../browser/goal/decide.js";
import type { GoalDeps } from "../../browser/goal/loop.js";
import { buildCommitRequest, readCommit } from "../../browser/goal/questions.js";
import { secretFieldsHeld, type SecretProbe } from "../../browser/goal/secret-gate.js";
import { labelOf, refSignatures } from "../../browser/goal/view.js";
import type { LocateCandidate } from "../../browser/locate/candidates.js";

/**
 * Why a press must not go ahead because of a secret field, or null. `typed` is what this call typed, by ref
 * with the line each ref was when typed.
 */
export async function secretGateReason(params: {
  snapshot: string;
  typed: ReadonlyMap<string, string>;
  probe: SecretProbe;
}): Promise<string | null> {
  // A field typed by this call is told by the line it was: a page read again after the extension attached
  // again numbers every ref anew, so the same ref is not the same field, but the same line is.
  const typedLines = new Set([...params.typed.values()].filter((signature) => signature !== ""));
  const typedRefs = new Set(
    [...refSignatures(params.snapshot)].filter(([, signature]) => typedLines.has(signature)).map(([ref]) => ref),
  );
  const held = await secretFieldsHeld({ snapshot: params.snapshot, typedRefs, probe: params.probe });
  if (held.fields.length === 0) {
    return null;
  }
  return held.unchecked
    ? "it could not be checked whether a secret field holds a value that was not typed here"
    : "a secret field holds a value that was not typed here";
}

/**
 * Why pressing `control` must not go ahead because it would commit, or null. A chat model, or no answer, is a stop.
 * A desktop window has a title and no address (`nodes-steps.locate.ts`).
 */
export async function commitGateReason(
  judge: { ask: GoalDeps["ask"] },
  page: { url: string; title?: string },
  control: LocateCandidate,
): Promise<string | null> {
  const gate = await judge.ask(buildCommitRequest(page, control));
  return gate.chat || commitStops(readCommit(gate))
    ? `${labelOf(control)} would commit (pay, subscribe, sign up or start a trial)`
    : null;
}
