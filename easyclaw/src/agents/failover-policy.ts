import type { FailoverReason } from "./pi-embedded-helpers.js";

// Canon fact 2: the probe policy is derived from the canon reason table;
// these re-exports keep the existing import surface stable.
export {
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "../canon/reason-policy.js";

/**
 * Not derived from the canon table: the selection/rotation sweep found no
 * production call site (planning/single-source-of-truth/sections/
 * selection-rotation.md, "Unverified / flagged"), so this stays a literal
 * pending a delete-or-revive decision rather than earning a policy column.
 */
export function shouldPreserveTransientCooldownProbeSlot(
  reason: FailoverReason | null | undefined,
): boolean {
  return (
    reason === "model_not_found" ||
    reason === "format" ||
    reason === "auth" ||
    reason === "auth_permanent" ||
    reason === "session_expired"
  );
}
