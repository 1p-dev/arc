/**
 * The line for an allowed model held for the operator's OK (canon `resolveRowRoutability`, `needsOk`): its model
 * switch says use it automatically, but its account bills and was never allowed for the kind, so every automatic
 * choice passes it over. Logged once per boot for each kind and model, the first time any chooser or the startup
 * check meets it, so a log sweep finds every held row without a line on every turn.
 */

import { describeNeedsOk } from "../../canon/model-routability.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("model-router");

/** The event name, for a log sweep and the test that asserts it. */
export const NEEDS_OK_SKIPPED_EVENT = "needs_ok_skipped";

const noted = new Set<string>();

/** Log that `modelKey` is held for the operator's OK for `kind`, once per boot. */
export function noteNeedsOk(kind: RoutingKind, modelKey: string): void {
  const key = `${kind}\u0000${modelKey}`;
  if (noted.has(key)) {
    return;
  }
  noted.add(key);
  log.info(`evt=${NEEDS_OK_SKIPPED_EVENT} kind=${kind} model=${modelKey} reason="${describeNeedsOk(kind)}"`);
}

export const __testing = {
  reset(): void {
    noted.clear();
  },
};
