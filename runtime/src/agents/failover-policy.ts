import type { FailoverReason } from "./pi-embedded-helpers.js";

// Canon fact 2: the probe policy is derived from the canon reason table;
// these re-exports keep the existing import surface stable.
export { shouldAllowCooldownProbeForReason } from "../canon/reason-policy.js";
import { shouldUseTransientCooldownProbeSlot } from "../canon/reason-policy.js";

export { shouldUseTransientCooldownProbeSlot };

/**
 * Whether a probe failure LEAVES the provider's one-shot transient probe slot
 * unspent. The exact negation of `shouldUseTransientCooldownProbeSlot`, so it
 * reads from the same canon column (`probeConsumesSlot`) rather than keeping a
 * second list of reasons (#486).
 *
 * It was a literal, on the belief that nothing called it. That was wrong: the
 * fallback walk has consumed it since the fork was vendored
 * (`model-fallback.ts`, the transient-probe bookkeeping), and the two lists had
 * drifted apart while nobody was reading them together. The canon row for
 * `billing` says in its own comment that billing probes deliberately do not
 * consume the slot; the literal said the opposite, and the literal was the one
 * running. Deriving it makes the code do what the table already said.
 *
 * A null/undefined reason does not preserve the slot, unchanged: in practice an
 * unclassified failure arrives as `unknown`, which canon says consumes it.
 */
export function shouldPreserveTransientCooldownProbeSlot(
  reason: FailoverReason | null | undefined,
): boolean {
  return reason != null && !shouldUseTransientCooldownProbeSlot(reason);
}
