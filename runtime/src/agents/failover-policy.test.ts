import { describe, expect, it } from "vitest";
import {
  shouldAllowCooldownProbeForReason,
  shouldPreserveTransientCooldownProbeSlot,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";

type ReasonCase = {
  reason: FailoverReason | null | undefined;
  allowCooldownProbe: boolean;
  useTransientProbeSlot: boolean;
};

const CASES: ReasonCase[] = [
  {
    reason: "rate_limit",
    allowCooldownProbe: true,
    useTransientProbeSlot: true,
  },
  {
    reason: "overloaded",
    allowCooldownProbe: true,
    useTransientProbeSlot: true,
  },
  {
    reason: "billing",
    allowCooldownProbe: true,
    useTransientProbeSlot: false,
  },
  {
    reason: "unknown",
    allowCooldownProbe: true,
    useTransientProbeSlot: true,
  },
  {
    reason: "model_not_found",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: "format",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: "auth",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: "auth_permanent",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: "session_expired",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: "timeout",
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: null,
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
  {
    reason: undefined,
    allowCooldownProbe: false,
    useTransientProbeSlot: false,
  },
];

describe("failover-policy", () => {
  it("maps failover reasons to cooldown-probe decisions", () => {
    for (const testCase of CASES) {
      expect(shouldAllowCooldownProbeForReason(testCase.reason)).toBe(testCase.allowCooldownProbe);
      expect(shouldUseTransientCooldownProbeSlot(testCase.reason)).toBe(
        testCase.useTransientProbeSlot,
      );
      // Preserve is the exact negation of consume for any known reason, so it
      // is asserted as that RELATIONSHIP rather than as a second list of
      // values: a policy edit to the canon column must not need two edits here
      // to stay consistent (#486, where the two lists had silently drifted).
      expect(shouldPreserveTransientCooldownProbeSlot(testCase.reason)).toBe(
        testCase.reason != null && !shouldUseTransientCooldownProbeSlot(testCase.reason),
      );
    }
  });
});
