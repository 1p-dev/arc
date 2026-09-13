import { describe, expect, it } from "vitest";
import { formatEngramOperatorFaultNotice } from "./operator-notices.js";

describe("Engram operator fault notices", () => {
  it("identifies and explains a permanent target-local fault", () => {
    const notice = formatEngramOperatorFaultNotice({
      kind: "memory_fault",
      slug: "legal-memory",
      reason: "WRITE.md is invalid.",
      faultAt: Date.parse("2026-07-22T12:00:00.000Z"),
      scope: "memory_space",
      permanence: "permanent",
      category: "contract",
      code: "memory_contract_invalid",
      remediation: "Repair WRITE.md and re-enable this Memory Space.",
    });

    expect(notice).toContain("permanent target-local failure");
    expect(notice).toContain("memory_space/permanent; contract/memory_contract_invalid");
    expect(notice).toContain("Remediation: Repair WRITE.md and re-enable this Memory Space.");
  });

  it("says which single Memory Space is parked after an unverified completion (#710)", () => {
    const notice = formatEngramOperatorFaultNotice({
      kind: "memory_cooldown",
      slug: "affiliate-websites",
      reason: "Engram session ended without verified completion",
      cooldownUntil: Date.parse("2026-09-08T12:00:00.000Z"),
      failure: {
        scope: "memory_space",
        permanence: "unknown",
        category: "completion",
        code: "completion_unverified",
        reason: "The run ended without calling memory_system_sleep_complete.",
        remediation: "Check the run's transcript.",
      },
    });

    expect(notice).toContain('[ENGRAM_MEMORY_COOLDOWN] Engram paused Memory Space "affiliate-websites"');
    expect(notice).toContain("memory_space/unknown; completion/completion_unverified");
    expect(notice).toContain(
      "Only this Memory Space is paused, until 2026-09-08T12:00:00.000Z; other Memory Spaces keep running.",
    );
    expect(notice).not.toContain("[ENGRAM_COOLDOWN]");
  });

  it.each([
    {
      name: "permanent system fault",
      failure: {
        scope: "system" as const,
        permanence: "permanent" as const,
        category: "runtime",
        code: "coordinator_contract_invalid",
        reason: "The coordinator contract is inconsistent.",
        remediation: "Repair the coordinator contract before clearing the cooldown.",
      },
    },
    {
      name: "transient target fault",
      failure: {
        scope: "memory_space" as const,
        permanence: "transient" as const,
        category: "target_access",
        code: "memory_target_temporarily_unavailable",
        reason: "The Memory Space mount is temporarily unavailable.",
        remediation: "Restore the mount, then clear the cooldown.",
      },
    },
  ])("keeps $name classification in a global cooldown notice", ({ failure }) => {
    const notice = formatEngramOperatorFaultNotice({
      kind: "global_fault",
      slug: "legal-memory",
      reason: failure.reason,
      cooldownUntil: Date.parse("2026-07-23T12:00:00.000Z"),
      consecutiveFailures: 1,
      globallyDisabled: false,
      failure,
    });

    expect(notice).toContain('Memory Space "legal-memory"');
    expect(notice).toContain(
      `Classification: ${failure.scope}/${failure.permanence}; ${failure.category}/${failure.code}.`,
    );
    expect(notice).toContain(`Remediation: ${failure.remediation}`);
  });
});
