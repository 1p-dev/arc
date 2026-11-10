import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { resolveCompactionBoundaries, type CompactionBoundaries } from "./compaction-boundaries.js";
import { scanCompactionGeneration } from "./compaction-generation.js";
import {
  buildContextNoticeEntry,
  buildContextNoticeText,
  createContextNoticeMonitor,
  measureContextNow,
  resolveContextNoticeMarks,
  turnMayPin,
  type ContextNotice,
  type ContextNoticeActions,
} from "./context-notices.js";

// The notices at 60/80/90% (private-repo/1p/plans/compaction/sections/
// 03-the-warning.md#context-notices, operator 2026-11-10), and how they sit
// below the pre-compaction warning.

const MODEL = "anthropic/claude-test";
const ALL: ContextNoticeActions = { compact: true, save: true, pin: true };
const NONE: ContextNoticeActions = { compact: false, save: false, pin: false };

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

/** A reply whose own text costs no tokens, so the figure is the provider's count exactly. */
function reply(promptTokens: number, timestamp = 100, model = "claude-test"): AgentMessage {
  return {
    role: "assistant",
    provider: "anthropic",
    model,
    content: [],
    usage: { input: promptTokens, output: 1 },
    timestamp,
  } as unknown as AgentMessage;
}

const summary = (timestamp: number) =>
  ({ role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000, timestamp }) as unknown as AgentMessage;

const entry = (message: unknown) => ({ type: "message", message });

function noticeEntry(mark: 60 | 80 | 90, generation: string) {
  const notice: ContextNotice = {
    mark,
    pct: mark,
    usedTokens: 2_000 * mark,
    contextWindowTokens: 200_000,
    compactionTriggerTokens: 200_000,
    remainingTokens: 200_000 - 2_000 * mark,
  };
  return entry(buildContextNoticeEntry(notice, { generation, model: MODEL, actions: NONE }));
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
    model: MODEL,
    generation,
    scan: scanCompactionGeneration({ entries, model: MODEL, rearmBoundaryTokens: 0 }),
    warningGiven,
  });
}

describe("context notices", () => {
  it("each mark fires once per generation, and a compaction arms every mark again", () => {
    const window = boundariesFor(200_000);
    const first = monitorFor(window);
    expect(first.take([reply(119_999)])).toBeUndefined();
    expect(first.take([reply(120_000)])?.mark).toBe(60);
    expect(first.take([reply(120_000)])).toBeUndefined();
    expect(first.take([reply(160_500)])?.mark).toBe(80);
    expect(first.take([reply(181_000)])?.mark).toBe(90);
    expect(first.take([reply(184_000)])).toBeUndefined();

    // The same generation read back by the next attempt or after a restart:
    // nothing is given twice.
    const generation = "none:" + MODEL;
    const before = [entry(reply(100_000)), noticeEntry(60, generation), noticeEntry(80, generation)];
    expect(monitorFor(window, before, generation).take([reply(175_000)])).toBeUndefined();
    // A notice another generation gave does not count in this one.
    expect(monitorFor(window, before, "op-9:" + MODEL).take([reply(121_000)])?.mark).toBe(60);

    // After a compaction the generation is new and every mark is armed again.
    const after = [...before, statusEntry("cmp-1", "requested", "auto"), statusEntry("cmp-1", "completed")];
    const rearmed = monitorFor(window, after, "cmp-1:" + MODEL);
    expect(rearmed.take([summary(10), reply(121_000, 20)])?.mark).toBe(60);
  });

  it("there is no storm around a mark: a session hovering across it hears once", () => {
    const monitor = monitorFor(boundariesFor(200_000));
    const given: number[] = [];
    // Measurements swing either side of 60%, and tool-result trimming drops
    // the size without a compaction.
    for (let call = 0; call < 50; call++) {
      const notice = monitor.take([reply(call % 2 === 0 ? 121_000 : 118_500)]);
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

    const onSmall = monitorFor(small).take([reply(122_400)])!;
    expect(onSmall).toEqual({
      mark: 60,
      pct: 61.2,
      usedTokens: 122_400,
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 200_000,
      remainingTokens: 77_600,
    });
    expect(buildContextNoticeText(onSmall, NONE)).toContain(
      "Your context is 61% full, about 122,400 of 200,000 tokens. Automatic compaction starts in about 77,600 more.",
    );
    // Rounded down: 60.995% reads 60%, not 61%.
    expect(buildContextNoticeText(monitorFor(small).take([reply(121_990)])!, NONE)).toContain("is 60% full");

    // The same size is 12% of a 1M window: nothing yet.
    const onLarge = monitorFor(large);
    expect(onLarge.take([reply(122_400)])).toBeUndefined();
    const notice = onLarge.take([reply(812_345)])!;
    expect(notice).toMatchObject({ mark: 80, pct: 81.2, remainingTokens: 187_655 });
    expect(buildContextNoticeText(notice, NONE)).toContain(
      "Your context is 81% full, about 812,345 of 1,000,000 tokens.",
    );
  });

  it("marks follow the point where compaction starts, so an early trigger or a context cap keeps the ladder", () => {
    // A 1M model capped at 200k compacts at 200k: the ladder is of 200k.
    const capped = boundariesFor(1_000_000, { cap: 200_000 });
    expect(resolveContextNoticeMarks(capped).map((mark) => mark.tokens)).toEqual([120_000, 160_000, 180_000]);
    const text = buildContextNoticeText(monitorFor(capped).take([reply(130_000)])!, NONE);
    expect(text).toContain("Your context is 65% full, about 130,000 of 200,000 tokens, the point set for automatic");
    expect(text).toContain("(the model's window is 1,000,000)");
    // A 200k model with an early trigger at 100k.
    const early = boundariesFor(200_000, { trigger: 100_000 });
    expect(resolveContextNoticeMarks(early).map((mark) => mark.tokens)).toEqual([60_000, 80_000, 90_000]);
  });

  it("the figures are measured when the notice is delivered, not when its mark was passed", () => {
    // The mark was passed by the last reply of a turn; the notice goes at the
    // next turn's first call, after a long report woke the session.
    const report = { role: "user", content: "x".repeat(40_000), timestamp: 200 } as unknown as AgentMessage;
    const used = measureContextNow([reply(121_000), report], MODEL)!;
    expect(used).toBeGreaterThanOrEqual(121_000 + 10_000);
    expect(monitorFor(boundariesFor(200_000)).take([reply(121_000), report])?.usedTokens).toBe(used);
    // A reply kept from before the latest compaction measured another context.
    expect(measureContextNow([reply(150_000, 5), summary(10)], MODEL)).toBeUndefined();
    // Nor does one on another model.
    expect(measureContextNow([reply(150_000, 100, "claude-other")], MODEL)).toBeUndefined();
  });

  it("the notice and the pre-compaction warning never both say the same thing", () => {
    const window = boundariesFor(200_000);
    expect(window.warningBoundaryTokens).toBe(195_000);
    // One jump past several marks: one notice, for the highest.
    const jumped = monitorFor(window);
    expect(jumped.take([reply(185_000)])?.mark).toBe(90);
    expect(jumped.take([reply(190_000)])).toBeUndefined();
    // At or past the warning's boundary only the warning speaks.
    expect(monitorFor(window).take([reply(196_000)])).toBeUndefined();
    // Once the warning has been given, no notice follows it in the generation,
    // even if trimming takes the size back below its boundary.
    const warned = monitorFor(window);
    warned.noteWarningGiven();
    expect(warned.take([reply(182_000)])).toBeUndefined();
    expect(monitorFor(window, [], "none:" + MODEL, true).take([reply(182_000)])).toBeUndefined();
    // A mark within 5% of the compaction point of the warning is left to it:
    // on 32k the warning is at 27k, so 80% (25.6k) and 90% are not used.
    const tight = boundariesFor(32_000);
    expect(resolveContextNoticeMarks(tight).map((mark) => mark.mark)).toEqual([60]);
    expect(monitorFor(tight).take([reply(26_000)])?.mark).toBe(60);
    // Where the provider compacts on its own server, the runtime does not know when.
    expect(monitorFor({ ...window, suppression: "openai_server" }).take([reply(170_000)])).toBeUndefined();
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
    expect(own.take([summary(10), reply(150_000, 20)])).toBeUndefined();
    // Growth past a further mark is told as usual.
    expect(own.take([summary(10), reply(161_000, 30)])?.mark).toBe(80);
    // After an automatic compaction the same size is told.
    expect(
      monitorFor(window, history([60, 80], "auto"), generation).take([summary(10), reply(150_000, 20)])?.mark,
    ).toBe(60);
    // A mark it was never given, which it is still past, is told.
    expect(monitorFor(window, history([60], "agent"), generation).take([summary(10), reply(165_000, 20)])?.mark).toBe(
      80,
    );
  });

  it("a status write that failed never lets a reply from before the compaction measure the new generation", () => {
    // pi's own compaction entry ends the generation's measurements even with
    // no completed status after it (review finding 7).
    const scan = scanCompactionGeneration({
      entries: [entry(reply(150_000)), { type: "compaction" }],
      model: MODEL,
      rearmBoundaryTokens: 0,
    });
    expect(scan.firstPromptTokens).toBeUndefined();
  });

  it("names only what the session can do: a jailed or public-link agent hears the figures alone", () => {
    const notice = monitorFor(boundariesFor(200_000)).take([reply(165_000)])!;
    const bare = buildContextNoticeText(notice, NONE);
    expect(bare).toContain("Your context is 82% full");
    expect(bare).toContain("This needs no reply and is not work");
    for (const named of ["oc_subagents", "pins", "save to memory"]) {
      expect(bare).not.toContain(named);
    }
    const full = buildContextNoticeText(notice, ALL);
    expect(full).toContain("call `oc_subagents` with action `compact`");
    expect(full).toContain("save to memory or a file");
    expect(full).toContain("pinned with `pins`, as a file or a short text");

    // `pins` acts on a turn from inside: a teammate, the system, the operator.
    expect(turnMayPin({ inputProvenance: { kind: "inter_session" } })).toBe(true);
    expect(turnMayPin({ inputProvenance: { kind: "internal_system" } })).toBe(true);
    expect(turnMayPin({ senderIsOwner: true, ownerAuthoritySource: "connection" })).toBe(true);
    expect(turnMayPin({ senderIsOwner: false })).toBe(false);
    expect(turnMayPin({ senderIsOwner: true, ownerAuthoritySource: "none" })).toBe(false);
  });

  it("the notice is a hidden typed entry carrying its figures", () => {
    const notice = monitorFor(boundariesFor(200_000)).take([reply(165_000)])!;
    const message = buildContextNoticeEntry(notice, {
      generation: "none:" + MODEL,
      model: MODEL,
      actions: NONE,
    }) as unknown as { role: string; playerOneSystem: { type: string; data: Record<string, unknown> } };
    expect(message.role).toBe("user");
    expect(message.playerOneSystem.type).toBe("context-notice");
    expect(message.playerOneSystem.data).toMatchObject({
      mark: 80,
      usedTokens: 165_000,
      contextWindowTokens: 200_000,
      model: MODEL,
      generation: "none:" + MODEL,
    });
  });
});
