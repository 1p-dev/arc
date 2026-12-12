/**
 * The loop's stop before a click when a password, one-time-code or card field
 * holds something it did not type itself (Frank's ruling, 2026-11-13).
 *
 * Which fields are secret comes from the page, not from labels
 * (../secret-fields.ts): the managed browser is asked per ref
 * (`POST /secret-fields`), and in the person's browser the extension has
 * already printed a filled secret field as `[masked]`, which is the structural
 * signal there. A field the loop typed from the call's own `inputs` does not
 * count, so a login where the loop types the password it was given goes ahead.
 * A field whose element cannot be asked about counts as held: it cannot be
 * shown to be safe.
 */

import { findSnapshotValueLines, MASKED_VALUE, type SecretFieldProbeAnswer } from "../secret-fields.js";

/** Asks which refs are secret fields; answers `null` where the browser masks its own snapshot. */
export type SecretProbe = (refs: string[]) => Promise<Record<string, SecretFieldProbeAnswer> | null>;

const isSafeAnswer = (answer: SecretFieldProbeAnswer | undefined): boolean =>
  answer === false || (typeof answer === "object" && answer !== null && answer.secret === false);

export type SecretHeld = {
  /** Names of the fields (their labels, never their values). */
  fields: string[];
  /** The probe itself failed, so every filled field the loop did not type counted. */
  unchecked: boolean;
};

const nameOf = (key: string): string => /"((?:[^"\\]|\\.)*)"/.exec(key)?.[1] ?? "a field";

export async function secretFieldsHeld(params: {
  snapshot: string;
  /** Refs the loop typed on this page. */
  typedRefs: ReadonlySet<string>;
  probe: SecretProbe;
}): Promise<SecretHeld> {
  const filled = findSnapshotValueLines(params.snapshot).filter(
    (line) => line.value !== null && line.value.trim() !== "" && !params.typedRefs.has(line.ref),
  );
  const held = filled.filter((line) => line.value === MASKED_VALUE);
  const toAsk = filled.filter((line) => line.value !== MASKED_VALUE);
  let unchecked = false;
  if (toAsk.length > 0) {
    try {
      const answers = await params.probe([...new Set(toAsk.map((line) => line.ref))]);
      if (answers !== null) {
        held.push(...toAsk.filter((line) => !isSafeAnswer(answers[line.ref])));
      }
    } catch {
      unchecked = true;
      held.push(...toAsk);
    }
  }
  return { fields: held.map((line) => nameOf(line.key)), unchecked };
}
