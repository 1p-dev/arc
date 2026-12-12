import { describe, expect, it } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { HarnessNudgeView } from "./observer.js";
import {
  compactionPoint,
  dueNudge,
  formatR2bNudgeText,
  formatR2NudgeText,
  freshLedger,
  HARNESS_NUDGE_RULES,
  harnessNudgeText,
  R1_COOLDOWN_CALLS,
  R1_MAX_PER_JOB,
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
  const makeRepo = (n: number) => ({ display: `1p-dev/repo-${n}`, full: `1p-dev/repo-${n}`, bare: `repo-${n}` });

  it("nudges once per repo per generation, naming it under Arc's tag, and re-arms after compaction", () => {
    const now = view({ calls: 10, unsearchedRepos: [repoA] });
    const rule = dueNudge(now, freshLedger(), claude)!;
    expect(rule.id).toBe("R2");
    expect(rule.text(now, freshLedger())).toBe(formatR2NudgeText(repoA.display));
    expect(harnessNudgeText(rule, now, freshLedger())).toBe(
      `[System notice from Arc (repo-memory-nudge). Not the operator, and not your manager.] ${formatR2NudgeText(repoA.display)}`,
    );

    const ledger = rule.sent(now, freshLedger());
    // Same repo never nudges a second time in the same generation, even later or in a new job.
    expect(dueNudge(view({ calls: 200, unsearchedRepos: [repoA] }), ledger, claude)).toBeUndefined();
    expect(dueNudge(view({ calls: 200, unsearchedRepos: [repoA] }), freshLedger(ledger), claude)).toBeUndefined();

    // Compaction (generation bump) re-arms R2 for the same repo right away.
    const afterCompact = view({ calls: 15, generation: 1, unsearchedRepos: [repoA] });
    expect(dueNudge(afterCompact, ledger, claude)?.id).toBe("R2");
  });

  it("nudges each distinct unsearched repo in quick succession with no call gap, stops at the 8-per-job cap (9th blocked), and resets the cap on a new job", () => {
    expect(R2_MAX_PER_JOB).toBe(8);
    let ledger: HarnessNudgeLedger = freshLedger();
    const nineRepos = Array.from({ length: 9 }, (_, i) => makeRepo(i + 1));

    // Back-to-back calls (1 call apart, no cool-down): repos 1..8 each get their own nudge immediately.
    for (let i = 0; i < R2_MAX_PER_JOB; i += 1) {
      const now = view({ calls: 10 + i, unsearchedRepos: nineRepos.slice(0, i + 1) });
      const rule = dueNudge(now, ledger, claude);
      expect(rule?.id).toBe("R2");
      expect(rule?.text(now, ledger)).toContain(nineRepos[i].display);
      ledger = rule!.sent(now, ledger);
    }

    // 9th distinct unsearched repo in the same job is capped.
    const ninthView = view({ calls: 18, unsearchedRepos: nineRepos });
    expect(dueNudge(ninthView, ledger, claude)).toBeUndefined();

    // A new job resets r2Sent while keeping r2NudgedRepos (so the 9th repo fires, not repo 1).
    const nextJob = freshLedger(ledger);
    const rule = dueNudge(ninthView, nextJob, claude)!;
    expect(rule.id).toBe("R2");
    expect(rule.text(ninthView, nextJob)).toContain(nineRepos[8].display);
  });

  it("sits in [R4, R2, R1] order: R4 beats R2, R2 beats R1 without losing R1 on a later seam", () => {
    expect(HARNESS_NUDGE_RULES.map((rule) => rule.id)).toEqual(["R4", "R2", "R1"]);
    const bothR4AndR2 = view({ used: 900_000, size: 1_000_000, unsearchedRepos: [repoA], hunting: true });
    expect(dueNudge(bothR4AndR2, freshLedger(), claude)?.id).toBe("R4");

    const bothR2AndR1 = view({ calls: 70, unsearchedRepos: [repoA], hunting: true });
    const r2 = dueNudge(bothR2AndR1, freshLedger(), claude)!;
    expect(r2.id).toBe("R2");
    // Once R2 has nudged repoA, R1 fires at the next seam without starvation.
    const afterR2 = r2.sent(bothR2AndR1, freshLedger());
    expect(dueNudge(bothR2AndR1, afterR2, claude)?.id).toBe("R1");
  });

  it("never applies to a harness whose memory search Arc cannot see", () => {
    const blind = { ...claude, acp: { ...claude.acp, memorySearchCall: undefined } };
    expect(dueNudge(view({ unsearchedRepos: [repoA] }), freshLedger(), blind)).toBeUndefined();
  });

  it("does not let an ambiguous bare nudge suppress a later explicit owner/repo nudge", () => {
    const bareFold = { display: "fold", bare: "fold" };
    const fullFold = { display: "1p-dev/fold", full: "1p-dev/fold", bare: "fold" };
    const firstView = view({ unsearchedRepos: [bareFold], ambiguousBareRepos: ["fold"] });
    const rule1 = dueNudge(firstView, freshLedger(), claude)!;
    expect(rule1.id).toBe("R2");
    expect(rule1.text(firstView, freshLedger())).toBe(formatR2NudgeText("fold"));
    const afterBare = rule1.sent(firstView, freshLedger());

    // Repeating bare fold does not re-nudge.
    expect(dueNudge(firstView, afterBare, claude)).toBeUndefined();

    // Explicit 1p-dev/fold still nudges because bare fold was ambiguous.
    const explicitView = view({ unsearchedRepos: [bareFold, fullFold], ambiguousBareRepos: ["fold"] });
    const rule2 = dueNudge(explicitView, afterBare, claude)!;
    expect(rule2.id).toBe("R2");
    expect(rule2.text(explicitView, afterBare)).toBe(formatR2NudgeText("1p-dev/fold"));
  });

  it("sends R2b when connectedRepos is loaded and omits the touched repo, and R2 for connected repos or when connectedRepos is absent", () => {
    const telemetryFull = {
      display: "Acme-Org/metrics-stack",
      full: "acme-org/metrics-stack",
      bare: "metrics-stack",
    };
    const telemetryBare = { display: "metrics-stack", bare: "metrics-stack" };
    const radiate = {
      display: "Acme-Org/Acme.Signals",
      full: "acme-org/acme.signals",
      bare: "acme.signals",
    };
    const connected = [{ full: "acme-org/acme.signals", bare: "acme.signals" }];

    // Repo with no connected memory space gets R2b under the same repo-memory-nudge prefix and cadence.
    const noSpaceView = view({ unsearchedRepos: [telemetryFull], connectedRepos: connected });
    const rule = dueNudge(noSpaceView, freshLedger(), claude)!;
    expect(rule.id).toBe("R2");
    expect(rule.text(noSpaceView, freshLedger())).toBe(
      "Acme-Org/metrics-stack has no memory space. Don't change code here: tell your lead and move on.",
    );
    expect(harnessNudgeText(rule, noSpaceView, freshLedger())).toBe(
      "[System notice from Arc (repo-memory-nudge). Not the operator, and not your manager.] Acme-Org/metrics-stack has no memory space. Don't change code here: tell your lead and move on.",
    );

    // Same repo does not re-fire in the same generation.
    const afterR2b = rule.sent(noSpaceView, freshLedger());
    expect(dueNudge(noSpaceView, afterR2b, claude)).toBeUndefined();

    // Bare repo with no space also gets R2b; connected Acme.Signals gets standard R2.
    const bareNoSpaceView = view({ unsearchedRepos: [telemetryBare], connectedRepos: connected });
    expect(rule.text(bareNoSpaceView, freshLedger())).toBe(formatR2bNudgeText("metrics-stack"));

    const connectedView = view({ unsearchedRepos: [radiate], connectedRepos: connected });
    expect(rule.text(connectedView, freshLedger())).toBe(formatR2NudgeText("Acme-Org/Acme.Signals"));

    // Without connectedRepos (read unavailable/failed), falls back to standard R2 search-first text.
    const fallbackView = view({ unsearchedRepos: [telemetryFull] });
    expect(rule.text(fallbackView, freshLedger())).toBe(formatR2NudgeText("Acme-Org/metrics-stack"));
  });
});
