import { describe, expect, it } from "vitest";
import { engramOperatorBellNotice, formatEngramOperatorFaultNotice } from "./operator-notices.js";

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
      consecutiveParks: 1,
      sameFailureSpaces: 1,
      systemicLimit: 4,
      parkedSpaces: 1,
      anyFailureLimit: 6,
      windowMs: 48 * 60 * 60_000,
    });

    expect(notice).toContain('[ENGRAM_MEMORY_COOLDOWN] Engram paused Memory Space "affiliate-websites"');
    expect(notice).toContain("memory_space/unknown; completion/completion_unverified");
    expect(notice).toContain(
      "Only this Memory Space is paused, until 2026-09-08T12:00:00.000Z; other Memory Spaces keep running.",
    );
    expect(notice).toContain(
      "Within 48 hours, 1 Memory Space has failed this way and 1 has been paused for any reason. Engram pauses every Memory Space at 4 failing the same way or 6 in all.",
    );
    expect(notice).not.toContain("in a row");
    expect(notice).not.toContain("[ENGRAM_COOLDOWN]");
  });

  it("says when a parked Space has failed several times in a row (#775)", () => {
    const notice = formatEngramOperatorFaultNotice({
      kind: "memory_cooldown",
      slug: "legal-memory",
      reason: "The workspace guard rejected memory/library/inbox.",
      cooldownUntil: Date.parse("2026-09-28T12:00:00.000Z"),
      failure: {
        scope: "memory_space",
        permanence: "transient",
        category: "target_access",
        code: "library_deposit_route_rejected",
        reason: "The workspace guard rejected memory/library/inbox.",
        remediation: "Check the Memory Space's zone policy.",
      },
      consecutiveParks: 3,
      sameFailureSpaces: 2,
      systemicLimit: 4,
      parkedSpaces: 5,
      anyFailureLimit: 6,
      windowMs: 48 * 60 * 60_000,
    });

    expect(notice).toContain("This is its 3rd pause in a row without a successful run, so it waits longer each time.");
    expect(notice).toContain(
      "Within 48 hours, 2 Memory Spaces have failed this way and 5 have been paused for any reason.",
    );
  });

  it("names the shared signature and every Space when sleep pauses everywhere (#775)", () => {
    const failure = {
      scope: "memory_space" as const,
      permanence: "transient" as const,
      category: "target_access",
      code: "library_deposit_route_rejected",
      reason: "The workspace guard rejected memory/library/inbox.",
      remediation: "Check the Memory Space's zone policy.",
    };
    const notice = formatEngramOperatorFaultNotice({
      kind: "systemic_fault",
      basis: "same_failure",
      slug: "d",
      reason: "4 Memory Spaces failed the same way.",
      signature: "target_access/library_deposit_route_rejected",
      spaces: ["a", "b", "c", "d"].map((slug) => ({ slug, signature: "target_access/library_deposit_route_rejected" })),
      windowMs: 48 * 60 * 60_000,
      cooldownUntil: Date.parse("2026-09-25T12:00:00.000Z"),
      consecutiveFailures: 1,
      globallyDisabled: false,
      failure,
    });

    expect(notice).toContain(
      "[ENGRAM_SYSTEMIC_PAUSE] Engram paused sleep for every Memory Space: 4 Memory Spaces failed the same way (target_access/library_deposit_route_rejected) within 48 hours.",
    );
    expect(notice).toContain('Memory Spaces: "a", "b", "c", "d".');
    expect(notice).toContain('Latest, in "d": The workspace guard rejected memory/library/inbox.');
    expect(notice).toContain("New runs are paused until 2026-09-25T12:00:00.000Z. Consecutive failures: 1.");

    const locked = formatEngramOperatorFaultNotice({
      kind: "systemic_fault",
      basis: "same_failure",
      slug: "d",
      reason: "4 Memory Spaces failed the same way.",
      signature: "target_access/library_deposit_route_rejected",
      spaces: ["a", "b", "c", "d"].map((slug) => ({ slug, signature: "target_access/library_deposit_route_rejected" })),
      windowMs: 48 * 60 * 60_000,
      cooldownUntil: Date.parse("2026-09-25T12:00:00.000Z"),
      consecutiveFailures: 7,
      globallyDisabled: true,
      failure,
    });
    expect(locked).toContain(
      "The circuit is disabled after 7 consecutive failures and requires operator re-enablement.",
    );
    expect(locked).not.toContain("New runs are paused until");
  });

  it("says Spaces that failed in different ways may share a cause, and names each with its signature (#775)", () => {
    const notice = formatEngramOperatorFaultNotice({
      kind: "systemic_fault",
      basis: "mixed_failures",
      slug: "f",
      reason: "6 Memory Spaces failed within 48 hours in different ways.",
      signature: null,
      spaces: ["a", "b", "c", "d", "e", "f"].map((slug) => ({ slug, signature: `target_access/rejected_${slug}` })),
      windowMs: 48 * 60 * 60_000,
      cooldownUntil: Date.parse("2026-09-25T12:00:00.000Z"),
      consecutiveFailures: 1,
      globallyDisabled: false,
      failure: {
        scope: "memory_space",
        permanence: "unknown",
        category: "target_access",
        code: "rejected_f",
        reason: "The workspace guard rejected the write.",
        remediation: "Check the zone policy.",
      },
    });

    expect(notice).toContain(
      "[ENGRAM_SYSTEMIC_PAUSE] Engram paused sleep for every Memory Space: 6 Memory Spaces failed within 48 hours in different ways, so the cause may be shared.",
    );
    expect(notice).toContain('"a" (target_access/rejected_a), "b" (target_access/rejected_b)');
    expect(notice).toContain('"f" (target_access/rejected_f).');
    expect(notice).not.toContain("failed the same way");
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

  it("sends a Memory Space turned off for good to the operator directly, with the remediation (#901)", () => {
    const bell = engramOperatorBellNotice({
      kind: "memory_fault",
      slug: "customer-notes",
      reason:
        'Memory Space customer-notes is not inside a registered workspace, and its owner agent "lena" no longer exists.',
      faultAt: Date.parse("2026-09-26T08:00:00.000Z"),
      scope: "memory_space",
      permanence: "permanent",
      category: "target_access",
      code: "memory_workspace_not_registered",
      remediation: "Delete the Memory Space if it is no longer needed.",
    });

    expect(bell?.urgency).toBe("normal");
    expect(bell?.message).toContain('Engram turned Sleep off for Memory Space "customer-notes"');
    expect(bell?.message).toContain("not inside a registered workspace");
    expect(bell?.message).toContain("To fix it: Delete the Memory Space if it is no longer needed.");
  });

  it("sends an advisory to the operator too, and says the Space keeps sleeping (#900)", () => {
    const notice = {
      kind: "memory_advisory" as const,
      slug: "lena-mem",
      code: "memory_space_legacy_inbox_unadmitted",
      reason: '1 file(s) in an old inbox folder beside Memory Space "lena-mem" are not in its inbox.',
    };

    expect(formatEngramOperatorFaultNotice(notice)).toContain("[ENGRAM_MEMORY_ADVISORY]");
    expect(formatEngramOperatorFaultNotice(notice)).toContain("It keeps sleeping meanwhile.");
    expect(engramOperatorBellNotice(notice)?.message).toContain("are not in its inbox");
  });

  it("sends a Space deferred on every scan to the operator too, and says it has not slept", () => {
    const notice = {
      kind: "memory_scan_deferred" as const,
      slug: "large-inbox-memory",
      deferredScans: 10,
      timeoutMs: 15_000,
    };

    const chat = formatEngramOperatorFaultNotice(notice);
    expect(chat).toContain("[ENGRAM_MEMORY_SCAN_DEFERRED]");
    expect(chat).toContain('"large-inbox-memory" has not slept for 10 scans in a row');
    expect(chat).toContain("longer than 15s");
    expect(chat).toContain("no other Memory Space is affected");
    expect(engramOperatorBellNotice(notice)?.message).toContain("To fix it: reduce its inbox");
  });

  it("keeps the self-resolving notices in the chat only", () => {
    expect(
      engramOperatorBellNotice({ kind: "coordinator_fault", reason: "inventory unavailable", retryAt: 0 }),
    ).toBeNull();
    expect(
      engramOperatorBellNotice({
        kind: "global_fault",
        slug: "legal-memory",
        reason: "timed out",
        cooldownUntil: 0,
        consecutiveFailures: 1,
        globallyDisabled: false,
      }),
    ).toBeNull();
  });
});
