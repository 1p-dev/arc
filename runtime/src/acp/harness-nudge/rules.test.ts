import { describe, expect, it } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { HarnessNudgeView } from "./observer.js";
import {
  compactionPoint,
  dueNudge,
  freshLedger,
  harnessNudgeText,
  R1_COOLDOWN_CALLS,
  R1_MAX_PER_JOB,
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
