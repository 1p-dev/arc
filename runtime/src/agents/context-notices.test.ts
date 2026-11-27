import { describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { resolveCompactionBoundaries, type CompactionBoundaries } from "./compaction-boundaries.js";
import { scanCompactionGeneration } from "./compaction-generation.js";
import { resolveCompactionTriggerTokens } from "./compaction-threshold.js";
import {
  buildContextNoticeText,
  createContextNoticeMonitor,
  resolveContextNoticeMarks,
  turnMayPin,
  type ContextNoticeActions,
} from "./context-notices.js";
import { holdRunTurnOrigin } from "./turn-origin.js";

// The notices at 60/80/90% (private-repo/1p/plans/compaction/sections/
// 03-the-warning.md#context-notices, operator 2026-11-10), and how they sit
// below the pre-compaction warning.

const MODEL = "anthropic/claude-test";
const ALL: ContextNoticeActions = { compact: true, save: true, pin: true, skill: true };
const NONE: ContextNoticeActions = { compact: false, save: false, pin: false, skill: false };

/** A managed session's boundaries: the window, an agent's context cap, an early trigger. */
function boundariesFor(window: number, opts: { cap?: number; trigger?: number } = {}): CompactionBoundaries {
  return resolveCompactionBoundaries({
    cfg: undefined,
    provider: "anthropic",
    model: "claude-test",
    modelContextWindow: window,
    effectiveContextWindowTokens: opts.cap ?? window,
    compactionReserveTokens: 0,
    managedCompaction: true,
    ...(opts.trigger !== undefined ? { compactionTriggerTokens: opts.trigger } : {}), // secret-scan-ok -- token count
  });
}

const entry = (message: unknown) => ({ type: "message", message });

function noticeEntry(mark: 60 | 80 | 90, generation: string) {
  return entry(
    buildSystemEntryMessage({
      type: "context-notice",
      text: "notice",
      data: { mark, model: MODEL, generation },
    }),
  );
}

function statusEntry(operationId: string, state: "requested" | "completed", requestSource?: "agent" | "auto") {
  return entry(
    buildSystemEntryMessage({
      type: "compaction",
      text: "status",
      data: { source: "compaction", event: "status", state, operationId, ...(requestSource ? { requestSource } : {}) },
    }),
  );
}

function monitorFor(
  boundaries: CompactionBoundaries,
  entries: readonly unknown[] = [],
  generation = "none:" + MODEL,
  warningGiven = false,
) {
  return createContextNoticeMonitor({
    getBoundaries: () => boundaries,
    generation,
    scan: scanCompactionGeneration({ entries, model: MODEL, rearmBoundaryTokens: 0 }),
    warningGiven,
  });
}

describe("context notices", () => {
  it("each mark fires once per generation, and a compaction arms every mark again", () => {
    const window = boundariesFor(200_000);
    const first = monitorFor(window);
    expect(first.observe(119_999)).toBeUndefined();
    expect(first.observe(120_000)?.mark).toBe(60);
    expect(first.observe(120_000)).toBeUndefined();
    expect(first.observe(160_500)?.mark).toBe(80);
    expect(first.observe(181_000)?.mark).toBe(90);
    expect(first.observe(184_000)).toBeUndefined();

    // The same generation read back by the next attempt or after a restart.
    const generation = "none:" + MODEL;
    const before = [noticeEntry(60, generation), noticeEntry(80, generation)];
    expect(monitorFor(window, before, generation).observe(175_000)).toBeUndefined();
    // A notice another generation gave does not count in this one.
    expect(monitorFor(window, before, "op-9:" + MODEL).observe(121_000)?.mark).toBe(60);
    // After a compaction the generation is new and every mark is armed again.
    const after = [...before, statusEntry("cmp-1", "requested", "auto"), statusEntry("cmp-1", "completed")];
    expect(monitorFor(window, after, "cmp-1:" + MODEL).observe(121_000)?.mark).toBe(60);
  });

  it("there is no storm around a mark: a session hovering across it hears once", () => {
    const monitor = monitorFor(boundariesFor(200_000));
    const given: number[] = [];
    // Estimate and measurement swing either side of 60%, and tool-result
    // trimming drops the size without a compaction.
    for (let call = 0; call < 50; call++) {
      const notice = monitor.observe(call % 2 === 0 ? 121_000 : 118_500);
      if (notice) {
        given.push(notice.mark);
      }
    }
    expect(given).toEqual([60]);
  });

  it("the percentages are right for two different window sizes", () => {
    const small = boundariesFor(200_000);
    const large = boundariesFor(1_000_000);
    expect(resolveContextNoticeMarks(small).map((mark) => mark.tokens)).toEqual([120_000, 160_000, 180_000]);
    expect(resolveContextNoticeMarks(large).map((mark) => mark.tokens)).toEqual([600_000, 800_000, 900_000]);

    const onSmall = monitorFor(small).observe(122_400)!;
    expect(onSmall).toEqual({
      mark: 60,
      pct: 61.2,
      usedTokens: 122_400,
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 200_000,
      remainingTokens: 77_600,
    });
    expect(buildContextNoticeText(onSmall, NONE)).toBe(
      "[Context notice]\nYour context is 61% full, about 122,400 of 200,000 tokens.",
    );
    // Rounded down: 60.995% reads 60%.
    expect(buildContextNoticeText(monitorFor(small).observe(121_990)!, NONE)).toContain("is 60% full");

    const onLarge = monitorFor(large);
    expect(onLarge.observe(122_400)).toBeUndefined();
    const notice = onLarge.observe(812_345)!;
    expect(notice).toMatchObject({ mark: 80, pct: 81.2, remainingTokens: 187_655 });
    expect(buildContextNoticeText(notice, NONE)).toContain(
      "Your context is 81% full, about 812,345 of 1,000,000 tokens.",
    );
  });

  it("the three notices say different things: housekeeping at 60%, prepare at 80%, due at 90%", () => {
    const window = boundariesFor(200_000);
    const at = (tokens: number) => monitorFor(window).observe(tokens)!;
    expect(buildContextNoticeText(at(122_400), ALL)).toBe(`[Context notice]
Your context is 61% full, about 122,400 of 200,000 tokens.

Save to memory what you would want later. Pin what you must keep in front of you, and unpin what you no longer need. If you have worked out a process worth keeping, make it a skill: if your operator is here to ask, ask them first; otherwise decide yourself.`);
    expect(buildContextNoticeText(at(162_000), ALL)).toBe(`[Context notice]
Your context is 81% full, about 162,000 of 200,000 tokens.

Prepare for compaction, which starts in about 38,000 more. Save to memory what you would want later. Pin what you must keep in front of you, and unpin what you no longer need. If you have worked out a process worth keeping, make it a skill: if your operator is here to ask, ask them first; otherwise decide yourself. At a good pause, compact with \`oc_subagents\` action \`compact\`.`);
    expect(buildContextNoticeText(at(182_000), ALL)).toBe(`[Context notice]
Your context is 91% full, about 182,000 of 200,000 tokens.

Compaction is due: it starts in about 18,000 more. If you have not yet, save to memory what you would want later and pin what you must keep in front of you.`);
    // 90% does not offer to compact: it is coming anyway. It stays shorter than 80%.
    expect(buildContextNoticeText(at(182_000), ALL)).not.toContain("oc_subagents");
    expect(buildContextNoticeText(at(182_000), ALL).length).toBeLessThan(
      buildContextNoticeText(at(162_000), ALL).length,
    );
    // 60% says nothing about compaction.
    expect(buildContextNoticeText(at(122_400), ALL)).not.toContain("ompaction");
  });

  it("lists pre-compaction triggered pins on 80% and 90% notices, never on 60%, and never re-sends full bodies", () => {
    const window = boundariesFor(200_000);
    const at = (tokens: number) => monitorFor(window).observe(tokens)!;
    const longNote = `Before compacting, save every open step cleanly. ${"extra-detail ".repeat(20)}SECRET_TAIL_MARKER`;
    const triggeredPins = [
      {
        id: "file:a1b2c3d4",
        kind: "file" as const,
        value: "arc/checklist.md",
        triggers: ["pre-compaction" as const],
        by: { operator: true as const },
        at: 1,
      },
      {
        id: "text:e5f60718",
        kind: "text" as const,
        value: longNote,
        triggers: ["pre-compaction" as const],
        by: { operator: true as const },
        at: 2,
      },
      {
        id: "skill:arc-operator-chat",
        kind: "skill" as const,
        value: "arc-operator-chat",
        triggers: ["pre-compaction" as const],
        by: { operator: true as const },
        at: 3,
      },
    ];

    const at60 = buildContextNoticeText(at(122_400), ALL, triggeredPins);
    expect(at60).not.toContain("Confirm these pinned directives");
    expect(at60).not.toContain("arc/checklist.md");

    for (const tokens of [162_000, 182_000]) {
      const text = buildContextNoticeText(at(tokens), ALL, triggeredPins);
      expect(text).toContain("Confirm these pinned directives before compaction");
      expect(text).toContain("- file:arc/checklist.md (id file:a1b2c3d4)");
      expect(text).toContain("- skill:arc-operator-chat (id skill:arc-operator-chat)");
      expect(text).toContain('- text:e5f60718: "Before compacting, save every open step cleanly.');
      expect(text).not.toContain("SECRET_TAIL_MARKER");
    }
  });

  it("a session that jumps straight past 60% and 80% to 90% gets one notice, with the housekeeping", () => {
    // A large file read takes a session from 55% to 91% in one step: only the
    // highest mark is given, so the 90% text must carry the saves itself.
    const monitor = monitorFor(boundariesFor(200_000));
    expect(monitor.observe(110_000)).toBeUndefined();
    const notice = monitor.observe(182_000)!;
    expect(notice.mark).toBe(90);
    expect(monitor.observe(185_000)).toBeUndefined();
    const text = buildContextNoticeText(notice, ALL);
    expect(text).toContain("Compaction is due");
    expect(text).toContain("If you have not yet, save to memory what you would want later and pin what you must keep");
  });

  it("names only what the session can do: a jailed or public-link agent hears the truth for its mark alone", () => {
    const window = boundariesFor(200_000);
    const at = (tokens: number) => monitorFor(window).observe(tokens)!;
    expect(buildContextNoticeText(at(122_400), NONE)).toBe(`[Context notice]
Your context is 61% full, about 122,400 of 200,000 tokens.`);
    expect(buildContextNoticeText(at(162_000), NONE)).toBe(`[Context notice]
Your context is 81% full, about 162,000 of 200,000 tokens.

Prepare for compaction, which starts in about 38,000 more.`);
    expect(buildContextNoticeText(at(182_000), NONE)).toBe(`[Context notice]
Your context is 91% full, about 182,000 of 200,000 tokens.

Compaction is due: it starts in about 18,000 more.`);
    expect(buildContextNoticeText(at(182_000), { ...NONE, compact: true, save: true })).toContain(
      "If you have not yet, save to memory what you would want later.",
    );
    const saveOnly = buildContextNoticeText(at(162_000), { ...NONE, save: true });
    expect(saveOnly).toContain("Save to memory");
    for (const absent of ["Pin", "skill", "oc_subagents"]) {
      expect(saveOnly).not.toContain(absent);
    }

    // `pins` acts on a turn whose origin the run holds as the operator's
    // (`agents/turn-origin.ts`), and on no other.
    const releaseOperator = holdRunTurnOrigin("run-operator", { origin: "operator", passedOn: true });
    const releaseContact = holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: true });
    expect(turnMayPin({ runId: "run-operator" })).toBe(true);
    expect(turnMayPin({ runId: "run-contact" })).toBe(false);
    expect(turnMayPin({ runId: "run-nobody-holds" })).toBe(false);
    expect(turnMayPin({})).toBe(false);
    releaseOperator();
    releaseContact();
  });

  it("marks follow the point where compaction starts, so an early trigger or a context cap keeps the ladder", () => {
    const capped = boundariesFor(1_000_000, { cap: 200_000 });
    expect(resolveContextNoticeMarks(capped).map((mark) => mark.tokens)).toEqual([120_000, 160_000, 180_000]);
    expect(buildContextNoticeText(monitorFor(capped).observe(130_000)!, NONE)).toContain(
      "Your context is 65% full, about 130,000 of 200,000 tokens, the point set for automatic compaction (the model's window is 1,000,000).",
    );
    // An early trigger moves the marks with it. At 100,000 the warning is 10,000 before it, so the 90% mark gives way.
    const early = boundariesFor(200_000, { trigger: 100_000 });
    expect(resolveContextNoticeMarks(early).map((mark) => mark.tokens)).toEqual([60_000, 80_000]);
  });

  it.each([
    // The warning comes 10,000 tokens before a 200,000-token point: exactly the 5% gap, so the 90% mark just fits.
    { window: 200_000, warning: 190_000, marks: [120_000, 160_000, 180_000] },
    { window: 1_000_000, warning: 970_000, marks: [600_000, 800_000, 900_000] },
  ])(
    "on a $window-token point with the compaction trigger at the window, the warning comes at $warning and the three marks are used",
    ({ window, warning, marks }) => {
      const resolved = boundariesFor(window);
      expect(resolved.warningBoundaryTokens).toBe(warning);
      expect(resolveContextNoticeMarks(resolved).map((mark) => mark.tokens)).toEqual(marks);
    },
  );

  it("with the warning at least 10,000 tokens before the point, a 200,000-token window gets the 60% and 80% notices, a 1,000,000-token one all three, and a 32,000-token one a lead of a tenth of its point", () => {
    // The default trigger on a 200,000-token window is 191,000 (95% of the room above a 20,000-token base). The warning
    // comes 10,000 before it, at 181,000, and the 5% gap (9,550) leaves the ceiling at 171,450, below the 90% mark at 171,900.
    const defaultTrigger = (window: number) =>
      resolveCompactionTriggerTokens({ trigger: { percent: 95 }, contextWindowTokens: window });
    const medium = boundariesFor(200_000, { trigger: defaultTrigger(200_000) });
    expect(medium.compactionTriggerTokens).toBe(191_000);
    expect(medium.compactionTriggerTokens - medium.warningBoundaryTokens).toBe(10_000);
    expect(resolveContextNoticeMarks(medium).map((mark) => mark.mark)).toEqual([60, 80]);

    // On 1,000,000 tokens the lead is 3% of the point, and every mark has room.
    const large = boundariesFor(1_000_000, { trigger: defaultTrigger(1_000_000) });
    expect(large.compactionTriggerTokens - large.warningBoundaryTokens).toBe(
      Math.ceil(large.compactionTriggerTokens * 0.03),
    );
    expect(resolveContextNoticeMarks(large).map((mark) => mark.mark)).toEqual([60, 80, 90]);

    // On 32,000 tokens 10,000 would be a third of the point: the lead is a tenth of it, and the 90% mark gives way.
    const small = boundariesFor(32_000, { trigger: defaultTrigger(32_000) });
    expect(small.compactionTriggerTokens - small.warningBoundaryTokens).toBe(
      Math.floor(small.compactionTriggerTokens / 10),
    );
    expect(resolveContextNoticeMarks(small).map((mark) => mark.mark)).toEqual([60, 80]);
  });

  it("follow a session's percentage trigger: at 50% of 200,000 tokens they come at 66,000 and 88,000, and the 90% mark gives way to the warning", () => {
    // session-compaction-strategies, section 03, "What follows the trigger".
    const trigger = resolveCompactionTriggerTokens({ trigger: { percent: 50 }, contextWindowTokens: 200_000 });
    const half = boundariesFor(200_000, { trigger });
    expect(half.compactionTriggerTokens).toBe(110_000);
    // The warning comes 10,000 before the point (a tenth of it is 11,000), so the 90% mark, 99,000, is within 5% of it.
    expect(half.warningBoundaryTokens).toBe(100_000);
    expect(resolveContextNoticeMarks(half).map((mark) => mark.tokens)).toEqual([66_000, 88_000]);
    expect(buildContextNoticeText(monitorFor(half).observe(66_000)!, NONE)).toContain(
      "Your context is 60% full, about 66,000 of 110,000 tokens, the point set for automatic compaction (the model's window is 200,000).",
    );
    // The default, 95%, is 191,000 over the default base.
    const byDefault = boundariesFor(200_000, {
      trigger: resolveCompactionTriggerTokens({ trigger: { percent: 95 }, contextWindowTokens: 200_000 }),
    });
    expect(byDefault.compactionTriggerTokens).toBe(191_000);
    expect(resolveContextNoticeMarks(byDefault).map((mark) => mark.tokens)).toEqual([114_600, 152_800]);
  });

  it("the notice and the pre-compaction warning never both say the same thing", () => {
    const window = boundariesFor(200_000);
    expect(window.warningBoundaryTokens).toBe(190_000);
    // One jump past several marks: one notice, for the highest.
    const jumped = monitorFor(window);
    expect(jumped.observe(185_000)?.mark).toBe(90);
    expect(jumped.observe(190_000)).toBeUndefined();
    // At or past the warning's boundary only the warning speaks.
    expect(monitorFor(window).observe(196_000)).toBeUndefined();
    // Once the warning has been given, no notice follows it in the generation.
    const warned = monitorFor(window);
    warned.noteWarningGiven();
    expect(warned.observe(182_000)).toBeUndefined();
    expect(monitorFor(window, [], "none:" + MODEL, true).observe(182_000)).toBeUndefined();
    // A mark within 5% of the compaction point of the warning is left to it (a warning set by hand, 15,000 before the point).
    const crowded = { contextWindowTokens: 200_000, compactionTriggerTokens: 200_000, warningBoundaryTokens: 185_000 };
    expect(resolveContextNoticeMarks(crowded).map((mark) => mark.mark)).toEqual([60, 80]);
    expect(monitorFor({ ...window, ...crowded }).observe(183_000)?.mark).toBe(80);
    // Where the provider compacts on its own server, the runtime does not know when.
    expect(monitorFor({ ...window, suppression: "openai_server" }).observe(170_000)).toBeUndefined();
  });

  it("after the agent's own compaction, a mark it was already given is not given again while the context is still past it", () => {
    const window = boundariesFor(200_000);
    const before = "none:" + MODEL;
    const history = (gave: Array<60 | 80 | 90>, source: "agent" | "auto") => [
      ...gave.map((mark) => noticeEntry(mark, before)),
      statusEntry("cmp-1", "requested", source),
      statusEntry("cmp-1", "completed"),
    ];
    const generation = "cmp-1:" + MODEL;
    // Told 60 and 80, compacted itself; one long turn keeps it at 75%.
    const own = monitorFor(window, history([60, 80], "agent"), generation);
    expect(own.observe(150_000)).toBeUndefined();
    // Growth past a further mark is told as usual.
    expect(own.observe(161_000)?.mark).toBe(80);
    // After an automatic compaction the same size is told.
    expect(monitorFor(window, history([60, 80], "auto"), generation).observe(150_000)?.mark).toBe(60);
    // A mark it was never given, which it is still past, is told.
    expect(monitorFor(window, history([60], "agent"), generation).observe(165_000)?.mark).toBe(80);
  });

  it("a status write that failed never lets a reply from before the compaction stand for the new generation", () => {
    const reply = { role: "assistant", provider: "anthropic", model: "claude-test", usage: { input: 150_000 } };
    const scan = scanCompactionGeneration({
      entries: [entry(reply), { type: "compaction" }],
      model: MODEL,
      rearmBoundaryTokens: 0,
    });
    expect(scan.firstPromptTokens).toBeUndefined();
  });
});
