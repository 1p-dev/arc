import { describe, expect, it } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { HarnessNudgeView } from "./observer.js";
import {
  compactionPoint,
  dueNudge,
  formatR2NudgeText,
  freshLedger,
  HARNESS_NUDGE_RULES,
  harnessNudgeText,
  R1_COOLDOWN_CALLS,
  R1_MAX_PER_JOB,
  R2_COOLDOWN_CALLS,
  R2_MAX_PER_JOB,
  type HarnessNudgeLedger,
} from "./rules.js";

/**
 * The rule table (`rules.ts`): R1 for a hunting call after many calls with no memory search, with its cool-down and
 * per-job cap; R4 near the point where the harness compacts on its own, once per generation; each only where the
 * harness's definition gives what it needs.
 */

const view = (over: Partial<HarnessNudgeView> = {}): HarnessNudgeView => ({
  callsSinceSearch: 45,
  calls: 100,
  steps: 100,
  hunting: false,
  generation: 0,
  ...over,
});

describe("R1, a hunt with no memory search", () => {
  const claude = HARNESSES.claude;

  it("is due on a hunt, then waits out its cool-down, and stops at its cap for the job", () => {
    let ledger: HarnessNudgeLedger = freshLedger();
    let calls = 100;
    for (let sent = 0; sent < R1_MAX_PER_JOB; sent++) {
      const now = view({ hunting: true, calls });
      const rule = dueNudge(now, ledger, claude);
      expect(rule?.id).toBe("R1");
      ledger = rule!.sent(now, ledger);
      expect(dueNudge(view({ hunting: true, calls: calls + R1_COOLDOWN_CALLS - 1 }), ledger, claude)).toBeUndefined();
      calls += R1_COOLDOWN_CALLS;
    }
    expect(dueNudge(view({ hunting: true, calls }), ledger, claude)).toBeUndefined();

    // A new job starts the count again.
    expect(dueNudge(view({ hunting: true, calls }), freshLedger(ledger), claude)?.id).toBe("R1");
  });

  it("is not due without a hunt", () => {
    expect(dueNudge(view(), freshLedger(), claude)).toBeUndefined();
  });

  it("never applies to a harness whose memory search Arc cannot see", () => {
    const blind = { ...claude, acp: { ...claude.acp, memorySearchCall: undefined } };
    expect(dueNudge(view({ hunting: true }), freshLedger(), blind)).toBeUndefined();
  });

  it("names the count, under Arc's notice tag", () => {
    const rule = dueNudge(view({ hunting: true, callsSinceSearch: 52 }), freshLedger(), claude)!;
    const text = harnessNudgeText(rule, view({ callsSinceSearch: 52 }));
    expect(text).toMatch(/^\[System notice from Arc \(memory-nudge\)\. Not the operator, and not your manager\.\] /);
    expect(text).toContain("52 tool calls without searching memory");
  });
});

describe("R4, close to the harness's own compaction", () => {
  it("finds Claude Code's point 33k short of its window, and Codex's at 90% of it", () => {
    expect(compactionPoint(HARNESSES.claude, 1_000_000)).toBe(967_000);
    expect(compactionPoint(HARNESSES.codex, 272_000)).toBe(244_800);
    expect(compactionPoint(HARNESSES.claude, undefined)).toBeUndefined();
    expect(compactionPoint(HARNESSES.claude, 20_000)).toBeUndefined();
  });

  it("is due at 90% of the point, once per generation, and first among the rules", () => {
    const claude = HARNESSES.claude;
    const below = view({ used: 870_000, size: 1_000_000, hunting: true });
    expect(dueNudge(below, freshLedger(), claude)?.id).toBe("R1");

    const near = view({ used: 871_000, size: 1_000_000, hunting: true });
    const rule = dueNudge(near, freshLedger(), claude)!;
    expect(rule.id).toBe("R4");
    const ledger = rule.sent(near, freshLedger());
    expect(dueNudge({ ...near, hunting: false }, ledger, claude)).toBeUndefined();
    // A new job keeps the generation's notice; a compaction starts a new generation.
    expect(dueNudge({ ...near, hunting: false }, freshLedger(ledger), claude)).toBeUndefined();
    expect(dueNudge({ ...near, hunting: false, generation: 1 }, ledger, claude)?.id).toBe("R4");
  });

  it("never applies to Antigravity, which declares no point it compacts at", () => {
    expect(dueNudge(view({ used: 1_040_000, size: 1_048_576 }), freshLedger(), HARNESSES.antigravity)).toBeUndefined();
  });
});

describe("R2, working in an unsearched repository", () => {
  const claude = HARNESSES.claude;
  const repoA = { display: "Acme-Org/Acme.Orders.Coop", full: "acme-org/acme.orders.coop", bare: "acme.orders.coop" };
  const repoB = { display: "Acme.Shops.Coop", bare: "acme.shops.coop" };
  const repoC = { display: "Acme.Kit.Libraries", bare: "acme.kit.libraries" };
  const repoD = { display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" };

  it("nudges once per repo per generation, naming it under Arc's tag, and re-arms after compaction", () => {
    const now = view({ calls: 10, unsearchedRepos: [repoA] });
    const rule = dueNudge(now, freshLedger(), claude)!;
    expect(rule.id).toBe("R2");
    expect(rule.text(now, freshLedger())).toBe(formatR2NudgeText(repoA.display));
    expect(harnessNudgeText(rule, now, freshLedger())).toBe(
      `[System notice from Arc (repo-memory-nudge). Not the operator, and not your manager.] ${formatR2NudgeText(repoA.display)}`,
    );

    const ledger = rule.sent(now, freshLedger());
    // Same repo never nudges a second time in the same generation, even past cool-down or in a new job.
    expect(dueNudge(view({ calls: 10 + R2_COOLDOWN_CALLS, unsearchedRepos: [repoA] }), ledger, claude)).toBeUndefined();
    expect(
      dueNudge(view({ calls: 10 + R2_COOLDOWN_CALLS, unsearchedRepos: [repoA] }), freshLedger(ledger), claude),
    ).toBeUndefined();

    // Compaction (generation bump) re-arms R2 for the same repo right away.
    const afterCompact = view({ calls: 15, generation: 1, unsearchedRepos: [repoA] });
    expect(dueNudge(afterCompact, ledger, claude)?.id).toBe("R2");
  });

  it("enforces cool-down and per-job cap across distinct unsearched repos, and resets the cap on a new job", () => {
    let ledger: HarnessNudgeLedger = freshLedger();
    let calls = 10;
    const repos = [repoA, repoB, repoC];
    for (let i = 0; i < R2_MAX_PER_JOB; i += 1) {
      const now = view({ calls, unsearchedRepos: repos.slice(0, i + 1) });
      const rule = dueNudge(now, ledger, claude);
      expect(rule?.id).toBe("R2");
      expect(rule?.text(now, ledger)).toContain(repos[i]!.display);
      ledger = rule!.sent(now, ledger);
      // Cool-down blocks a second distinct unsearched repo until R2_COOLDOWN_CALLS have passed.
      if (i + 1 < repos.length) {
        expect(
          dueNudge(view({ calls: calls + R2_COOLDOWN_CALLS - 1, unsearchedRepos: repos }), ledger, claude),
        ).toBeUndefined();
      }
      calls += R2_COOLDOWN_CALLS;
    }
    // Cap reached for this job even for a fourth unsearched repo past cool-down.
    expect(dueNudge(view({ calls, unsearchedRepos: [...repos, repoD] }), ledger, claude)).toBeUndefined();
    // A new job resets r2Sent while keeping r2NudgedRepos (so repoD fires, not repoA).
    const nextJob = freshLedger(ledger);
    const nextView = view({ calls, unsearchedRepos: [...repos, repoD] });
    const rule = dueNudge(nextView, nextJob, claude)!;
    expect(rule.id).toBe("R2");
    expect(rule.text(nextView, nextJob)).toContain(repoD.display);
  });

  it("sits in [R4, R2, R1] order: R4 beats R2, R2 beats R1 without starving R1", () => {
    expect(HARNESS_NUDGE_RULES.map((rule) => rule.id)).toEqual(["R4", "R2", "R1"]);
    const bothR4AndR2 = view({ used: 900_000, size: 1_000_000, unsearchedRepos: [repoA], hunting: true });
    expect(dueNudge(bothR4AndR2, freshLedger(), claude)?.id).toBe("R4");

    const bothR2AndR1 = view({ calls: 70, unsearchedRepos: [repoA], hunting: true });
    const r2 = dueNudge(bothR2AndR1, freshLedger(), claude)!;
    expect(r2.id).toBe("R2");
    // Once R2 is sent, R1 fires at the next seam without starvation.
    const afterR2 = r2.sent(bothR2AndR1, freshLedger());
    expect(dueNudge(bothR2AndR1, afterR2, claude)?.id).toBe("R1");
  });

  it("never applies to a harness whose memory search Arc cannot see", () => {
    const blind = { ...claude, acp: { ...claude.acp, memorySearchCall: undefined } };
    expect(dueNudge(view({ unsearchedRepos: [repoA] }), freshLedger(), blind)).toBeUndefined();
  });
});
