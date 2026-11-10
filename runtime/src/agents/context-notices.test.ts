import { describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { resolveCompactionBoundaries, type CompactionBoundaries } from "./compaction-boundaries.js";
import {
  buildContextNoticeEntry,
  buildContextNoticeText,
  createContextNoticeMonitor,
  readContextNoticeHistory,
  resolveContextNoticeMarks,
  type ContextNotice,
  type ContextNoticeHistory,
} from "./context-notices.js";

// The notices at 60/80/90% of the window (private-repo/1p/plans/compaction/
// sections/03-the-warning.md#context-notices, operator 2026-11-10), and how
// they sit below the pre-compaction warning.

const MODEL = "anthropic/claude-test";

/** The boundaries a managed session on a model of this window resolves, with no early trigger. */
function boundariesFor(window: number): CompactionBoundaries {
  return resolveCompactionBoundaries({
    cfg: undefined,
    provider: "anthropic",
    model: "claude-test",
    modelContextWindow: window,
    effectiveContextWindowTokens: window,
    compactionReserveTokens: 0,
    managedCompaction: true,
  });
}

function monitorFor(
  boundaries: CompactionBoundaries,
  history: ContextNoticeHistory = { highestGiven: 0 },
  warningGiven = false,
) {
  return createContextNoticeMonitor({ getBoundaries: () => boundaries, history, warningGiven });
}

/** Observe, then take what is due, as a poll before the next model call does. */
function step(monitor: ReturnType<typeof monitorFor>, tokens: number): ContextNotice | undefined {
  monitor.observe(tokens);
  return monitor.take();
}

function reply(promptTokens: number, model = "claude-test") {
  return {
    type: "message",
    message: { role: "assistant", provider: "anthropic", model, usage: { input: promptTokens, output: 10 } },
  };
}

function noticeEntry(mark: 60 | 80 | 90, generation: string) {
  const boundaries = boundariesFor(200_000);
  const notice: ContextNotice = {
    mark,
    pct: mark,
    usedTokens: (200_000 * mark) / 100,
    contextWindowTokens: 200_000,
    compactionTriggerTokens: boundaries.compactionTriggerTokens, // secret-scan-ok -- token count
    remainingTokens: 200_000 - (200_000 * mark) / 100,
  };
  return { type: "message", message: buildContextNoticeEntry(notice, { generation, model: MODEL }) };
}

function completedCompaction(operationId: string) {
  return {
    type: "message",
    message: buildSystemEntryMessage({
      type: "compaction",
      text: "The conversation was compacted; continue where you left off.",
      data: { source: "compaction", event: "status", state: "completed", operationId },
    }),
  };
}

describe("context notices", () => {
  it("each mark fires once per generation, and a compaction arms every mark again", () => {
    const window = boundariesFor(200_000);
    const first = monitorFor(window);
    expect(step(first, 119_999)).toBeUndefined();
    expect(step(first, 120_000)?.mark).toBe(60);
    expect(first.take()).toBeUndefined();
    expect(step(first, 150_000)).toBeUndefined();
    expect(step(first, 160_500)?.mark).toBe(80);
    expect(step(first, 181_000)?.mark).toBe(90);
    expect(step(first, 184_000)).toBeUndefined();

    // The same generation, read back by the next attempt or after a restart:
    // nothing is given twice.
    const generation = "none:" + MODEL;
    const before = [reply(100_000), noticeEntry(60, generation), noticeEntry(80, generation), reply(170_000)];
    const sameGeneration = monitorFor(window, readContextNoticeHistory({ entries: before, generation, model: MODEL }));
    expect(sameGeneration.take()).toBeUndefined();
    expect(step(sameGeneration, 175_000)).toBeUndefined();
    // A notice another generation gave does not count as given in this one.
    const otherGeneration = readContextNoticeHistory({ entries: before, generation: "op-9:" + MODEL, model: MODEL });
    expect(otherGeneration.highestGiven).toBe(0);

    // After a compaction the generation is new: every mark is armed again,
    // from the size measured after it.
    const next = "cmp-1:" + MODEL;
    const after = [...before, noticeEntry(90, generation), completedCompaction("cmp-1"), reply(40_000)];
    const history = readContextNoticeHistory({ entries: after, generation: next, model: MODEL });
    expect(history).toEqual({ highestGiven: 0, lastPromptTokens: 40_000 });
    const rearmed = monitorFor(window, history);
    expect(rearmed.take()).toBeUndefined();
    expect(step(rearmed, 121_000)?.mark).toBe(60);
  });

  it("there is no storm around a mark: a session hovering across it hears once", () => {
    const window = boundariesFor(200_000);
    const monitor = monitorFor(window);
    const given: ContextNotice[] = [];
    // Estimate and measurement swing either side of 60%, and tool-result
    // trimming drops the size without a compaction.
    for (let call = 0; call < 50; call++) {
      const notice = step(monitor, call % 2 === 0 ? 121_000 : 118_500);
      if (notice) {
        given.push(notice);
      }
    }
    expect(given.map((notice) => notice.mark)).toEqual([60]);
  });

  it("the percentages are right for two different window sizes", () => {
    const small = boundariesFor(200_000);
    const large = boundariesFor(1_000_000);
    expect(resolveContextNoticeMarks(small).map((entry) => entry.tokens)).toEqual([120_000, 160_000, 180_000]);
    expect(resolveContextNoticeMarks(large).map((entry) => entry.tokens)).toEqual([600_000, 800_000, 900_000]);

    const onSmall = step(monitorFor(small), 122_400);
    expect(onSmall).toEqual({
      mark: 60,
      pct: 61.2,
      usedTokens: 122_400,
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 200_000,
      remainingTokens: 77_600,
    });
    expect(buildContextNoticeText(onSmall!)).toContain(
      "Your context is 61% full: about 122,400 of 200,000 tokens. Automatic compaction starts in about 77,600 more.",
    );

    // The same size is 12% of a 1M window: nothing yet.
    const onLarge = monitorFor(large);
    expect(step(onLarge, 122_400)).toBeUndefined();
    const notice = step(onLarge, 812_345);
    expect(notice).toMatchObject({ mark: 80, pct: 81.2, contextWindowTokens: 1_000_000, remainingTokens: 187_655 });
    expect(buildContextNoticeText(notice!)).toContain(
      "Your context is 81% full: about 812,345 of 1,000,000 tokens. Automatic compaction starts in about 187,655 more.",
    );
  });

  it("a model with another window is its own generation, and a reply on another model never seeds it", () => {
    const generation = "none:anthropic/claude-small";
    // 150k on the 1M model is 15%; the session then switched to a 200k model.
    const entries = [reply(150_000, "claude-large")];
    const history = readContextNoticeHistory({ entries, generation, model: "anthropic/claude-small" });
    expect(history).toEqual({ highestGiven: 0 });
    // The first measurement on the 200k model decides: 75% passes 60%.
    expect(step(monitorFor(boundariesFor(200_000), history), 150_000)?.mark).toBe(60);
  });

  it("the notice and the pre-compaction warning never both say the same thing", () => {
    const window = boundariesFor(200_000);
    expect(window.warningBoundaryTokens).toBe(195_000);

    // One jump past several marks: one notice, for the highest.
    const jumped = monitorFor(window);
    expect(step(jumped, 185_000)?.mark).toBe(90);
    expect(step(jumped, 190_000)).toBeUndefined();

    // At or past the warning's boundary only the warning speaks.
    expect(step(monitorFor(window), 196_000)).toBeUndefined();

    // Once the warning has been given, no notice follows it in the
    // generation, even if trimming takes the size back below the boundary.
    const warned = monitorFor(window, { highestGiven: 60 });
    warned.observe(196_000);
    warned.noteWarningGiven();
    expect(step(warned, 182_000)).toBeUndefined();
    expect(step(monitorFor(window, { highestGiven: 0 }, true), 182_000)).toBeUndefined();

    // A mark that would land within 5% of the window of the warning is left to
    // it: on 32k the warning is at 27k, so 80% (25.6k) and 90% are not used.
    const tight = boundariesFor(32_000);
    expect(resolveContextNoticeMarks(tight).map((entry) => entry.mark)).toEqual([60]);
    const onTight = monitorFor(tight);
    expect(step(onTight, 26_000)?.mark).toBe(60);
    expect(step(onTight, 26_900)).toBeUndefined();

    // Where the provider compacts on its own server, the runtime does not
    // know when, so neither speaks.
    const suppressed = { ...window, suppression: "openai_server" as const };
    expect(step(monitorFor(suppressed), 170_000)).toBeUndefined();
  });

  it("the notice is a hidden typed entry with the figures, naming the action and asking for no reply", () => {
    const notice = step(monitorFor(boundariesFor(200_000)), 165_000)!;
    const entry = buildContextNoticeEntry(notice, { generation: "none:" + MODEL, model: MODEL }) as unknown as {
      role: string;
      playerOneSystem: { type: string; data: Record<string, unknown> };
      content: string;
    };
    expect(entry.role).toBe("user");
    expect(entry.playerOneSystem.type).toBe("context-notice");
    expect(entry.playerOneSystem.data).toMatchObject({
      mark: 80,
      usedTokens: 165_000,
      contextWindowTokens: 200_000,
      model: MODEL,
      generation: "none:" + MODEL,
    });
    const text = buildContextNoticeText(notice);
    expect(text).toContain("`oc_subagents` action `compact`");
    expect(text).toContain("This needs no reply.");
  });
});
