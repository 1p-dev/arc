import { describe, expect, it } from "vitest";
import { MAX_PINS } from "./pinned-files.js";
import {
  formatOversizedPinsTrimPrompt,
  formatOversizedPinsWarning,
  MAX_PIN_TEXT_BYTES,
  newPinId,
  PIN_FILE_WARNING_BYTES,
  PINS_REFUSE_BYTES,
  pinsSizeVerdict,
  readPinTriggers,
  readSessionPins,
  readTextPin,
  readTriggeredPins,
  type SessionPin,
  withoutPin,
  withoutStaleLoaded,
  withPin,
  withPinTriggers,
} from "./session-pins.js";

const by = { sessionKey: "agent:main:main" };
const text = (id: string, value: string): SessionPin => ({ id, kind: "text", value, by, at: 1 });

describe("stored pins", () => {
  it("a stored row is held to the pin's shape: a malformed entry, or one with no pinner or time, is dropped", () => {
    const stored = [
      text("text:1", "a"),
      { id: 2, kind: "text", value: "b", by, at: 1 },
      { id: "x:1", kind: "other", value: "c", by, at: 1 },
      { id: "text:3", kind: "text", value: "d" },
    ];
    expect(readSessionPins({ pins: stored as SessionPin[] })).toEqual([text("text:1", "a")]);
  });

  it("a pin the operator made through the gateway is kept as the operator's", () => {
    const pin: SessionPin = { id: "text:1", kind: "text", value: "a", by: { operator: true }, at: 1 };
    expect(readSessionPins({ pins: [pin] })).toEqual([pin]);
  });

  it("a row with no pins has none", () => {
    expect(readSessionPins({})).toEqual([]);
    expect(readSessionPins(undefined)).toEqual([]);
  });
});

describe("add and remove leave other pins alone", () => {
  it("a repeat of the same text is the pin already there, and changes nothing", () => {
    const pins = [text("text:1", "a")];
    expect(withPin(pins, text("text:2", "a"))).toEqual({ pins, existing: pins[0] });
    expect(withPin(pins, text("text:3", "b")).pins).toHaveLength(2);
  });

  it("removing one by id keeps every other in order", () => {
    const pins = [text("text:1", "a"), text("text:2", "b"), text("text:3", "c")];
    expect(withoutPin(pins, "text:2")).toEqual({ pins: [pins[0], pins[2]], removed: pins[1] });
    expect(withoutPin(pins, "text:9")).toEqual({ pins, removed: undefined });
  });

  it("a skill or tool record whose name has left its loader's store means nothing and is dropped", () => {
    const pins: SessionPin[] = [
      { id: "skill:a", kind: "skill", value: "a", by, at: 1 },
      { id: "tool:t", kind: "tool", value: "t", by, at: 1 },
      text("text:1", "kept"),
    ];
    expect(withoutStaleLoaded(pins, { skills: [], tools: ["t"] }).map((pin) => pin.id)).toEqual(["tool:t", "text:1"]);
  });

  it("a file's and a text's ids are their kind and eight hex characters", () => {
    expect(newPinId("text", () => "9b1e22aa-0000-4000-8000-000000000000")).toBe("text:9b1e22aa");
  });
});

describe("the size check when a pin is added", () => {
  // Operator, 2026-11-10: files, texts and skills count towards the 20 pins and the 150 KB.
  it(`refuses more than ${MAX_PINS} files, texts and skills together, whatever their size`, () => {
    const one = { label: "skill tiny", bytes: 1 };
    expect(pinsSizeVerdict(Array.from({ length: MAX_PINS }, () => one)).ok).toBe(true);
    const refused = pinsSizeVerdict(Array.from({ length: MAX_PINS + 1 }, () => one));
    expect(!refused.ok && refused.message).toBe(
      `A session holds at most ${MAX_PINS} pinned files, texts and skills together. Remove one first (pins action=remove with its id from action=list).`,
    );
    const atStart = pinsSizeVerdict(
      Array.from({ length: MAX_PINS + 1 }, () => one),
      "start",
    );
    expect(!atStart.ok && atStart.message).toContain("Pin fewer.");
  });

  it("is quiet at 64 KB total and 16 KB per file and below", () => {
    expect(
      pinsSizeVerdict([
        { label: "a.md", bytes: 16 * 1024 },
        { label: "b.md", bytes: 16 * 1024 },
        { label: "c.md", bytes: 16 * 1024 },
        { label: "d.md", bytes: 16 * 1024 },
      ]),
    ).toEqual({ ok: true, total: 64 * 1024 });
  });

  it("warns when any single pinned file or note passes 16 KB even while total is under 64 KB", () => {
    const verdict = pinsSizeVerdict([
      { label: "arc/working-note.md", bytes: 18 * 1024 },
      { label: "arc/small.md", bytes: 4 * 1024 },
    ]);
    expect(verdict).toEqual({
      ok: true,
      total: 22 * 1024,
      warning: "Pinned over 16 KB: arc/working-note.md (18 KB). Trim it, or unpin it and search for it instead.",
    });

    // Just past 16 KB rounds up so it never reads as the limit itself.
    const justOver = pinsSizeVerdict([{ label: "arc/note.md", bytes: PIN_FILE_WARNING_BYTES + 1 }]);
    expect(justOver.ok && justOver.warning).toContain("arc/note.md (16.1 KB)");

    // Multiple oversized files are listed largest-first.
    const two = pinsSizeVerdict([
      { label: "arc/b.md", bytes: 17 * 1024 },
      { label: "arc/a.md", bytes: 20 * 1024 },
    ]);
    expect(two.ok && two.warning).toBe(
      "Pinned over 16 KB: arc/a.md (20 KB), arc/b.md (17 KB). Trim them, or unpin them and search for them instead.",
    );

    // A bundled skill over 16 KB is not warned by the per-file note budget.
    expect(pinsSizeVerdict([{ id: "skill:handbook", label: "skill handbook", bytes: 24 * 1024 }])).toEqual({
      ok: true,
      total: 24 * 1024,
    });

    // Operator advice avoids the bare word "pin".
    const forOperator = pinsSizeVerdict([{ label: "arc/working-note.md", bytes: 18 * 1024 }], "operator");
    expect(forOperator.ok && forOperator.warning).toBe(
      "Over 16 KB: arc/working-note.md (18 KB). Trim it, or remove it and let the agent search for it instead.",
    );
    expect(forOperator.ok && forOperator.warning).not.toMatch(/\b(un)?pins?\b/i);

    expect(formatOversizedPinsWarning([])).toBeUndefined();
  });

  it("formats a one-line trim prompt for oversized files and notes without changing add-time warnings", () => {
    expect(formatOversizedPinsTrimPrompt([])).toBeUndefined();
    expect(
      formatOversizedPinsTrimPrompt([
        { label: "arc/at-limit.md", bytes: PIN_FILE_WARNING_BYTES },
        { id: "skill:handbook", label: "skill handbook", bytes: 24 * 1024 },
      ]),
    ).toBeUndefined();

    expect(formatOversizedPinsTrimPrompt([{ label: "arc/working-note.md", bytes: 20 * 1024 }])).toBe(
      "Pinned over 16 KB: arc/working-note.md (20 KB). If it is yours, trim it in this turn: keep live state, move older material to an archive file beside it, or unpin it and search for it instead. If someone else owns it, tell them.",
    );

    expect(
      formatOversizedPinsTrimPrompt([
        { label: "arc/working-note.md", bytes: 36 * 1024 },
        { label: "arc/rules.md", bytes: 37 * 1024 },
        { label: "arc/small.md", bytes: 4 * 1024 },
      ]),
    ).toBe(
      "Pinned over 16 KB: arc/rules.md (37 KB), arc/working-note.md (36 KB). If they are yours, trim them in this turn: keep live state, move older material to an archive file beside each, or unpin them and search for them instead. If someone else owns them, tell their owners.",
    );
  });

  it("past 64 KB, warns with the total and the largest three, and advises reorganizing", () => {
    const verdict = pinsSizeVerdict([
      { label: "arc/README.md", bytes: 12 * 1024 },
      { label: "arc/notes/plan.md", bytes: 40.1 * 1024 },
      { label: 'text "My scope"', bytes: 20.3 * 1024 },
      { label: "small.md", bytes: 9 * 1024 },
    ]);
    expect(verdict).toMatchObject({ ok: true });
    expect(verdict.ok && verdict.warning).toBe(
      "The pinned files, texts and skills come to 81.4 KB, past 64 KB. Every pin is given again in full after each compaction, so this much is taken from every context window. " +
        'The largest: arc/notes/plan.md (40.1 KB), text "My scope" (20.3 KB), arc/README.md (12 KB). ' +
        "Reorganize them if you can: shorten or merge them, or pin one short index file that names the others to read when needed. A session holds at most 150 KB.",
    );
  });

  // Operator, 2026-11-10: "a limit of say 150k".
  it(`refuses past ${PINS_REFUSE_BYTES / 1024} KB, naming the total and the largest, and takes exactly ${PINS_REFUSE_BYTES / 1024} KB`, () => {
    expect(pinsSizeVerdict([{ label: "a.md", bytes: PINS_REFUSE_BYTES }]).ok).toBe(true);
    const refused = pinsSizeVerdict([
      { label: "a.md", bytes: 100 * 1024 },
      { label: "b.md", bytes: 51 * 1024 },
    ]);
    expect(refused).toEqual({
      ok: false,
      message:
        "This would take the pinned files, texts and skills to 151 KB, past the 150 KB a session may hold. The largest: a.md (100 KB), b.md (51 KB). Shorten or remove one first, or pin one short index file that names the others to read when needed.",
    });
  });

  // Review of pins, re-check should-fix 2.
  it("a total just past the limit never reads as the limit itself", () => {
    const refused = pinsSizeVerdict([{ label: "a.md", bytes: PINS_REFUSE_BYTES + 1 }]);
    expect(!refused.ok && refused.message).toContain("to 150.1 KB, past the 150 KB");
  });

  it("at a start, where there is no session yet, it says to pin fewer or shorter files", () => {
    const refused = pinsSizeVerdict([{ label: "a.md", bytes: 151 * 1024 }], "start");
    expect(!refused.ok && refused.message).toContain(
      "Pin fewer or shorter files, texts and skills, or pin one short index file",
    );
    expect(!refused.ok && refused.message).not.toContain("remove one");
  });
});

describe("a text pin at the boundary", () => {
  it("keeps the text as written", () => {
    expect(readTextPin("  Keep notes.\n")).toEqual({ ok: true, value: "  Keep notes.\n" });
  });

  // Review of pins, should-fix 3: a text is stored on the session's row.
  it(`takes ${MAX_PIN_TEXT_BYTES / 1024} KB and refuses a byte more, pointing at a file`, () => {
    expect(readTextPin("x".repeat(MAX_PIN_TEXT_BYTES)).ok).toBe(true);
    expect(readTextPin("x".repeat(MAX_PIN_TEXT_BYTES + 1))).toEqual({
      ok: false,
      message: "A text pin is at most 64 KB: pin a file for anything longer.",
    });
  });

  it.each([
    ["empty", "   "],
    ["a NUL", "a\u0000b"],
    ["not text", 42],
  ])("refuses %s", (_case, value) => {
    expect(readTextPin(value).ok).toBe(false);
  });
});

// The chat settings modal's Pinned items tab shows a refusal to the operator in the runtime's words: no tool syntax,
// and never the bare word that pins a chat to the sidebar (session-compaction-strategies section 08).
describe("the size check's advice to the operator", () => {
  it("says what to do without the pins tool's syntax or the bare word pin", () => {
    const one = { label: "skill tiny", bytes: 1 };
    const tooMany = pinsSizeVerdict(
      Array.from({ length: MAX_PINS + 1 }, () => one),
      "operator",
    );
    expect(!tooMany.ok && tooMany.message).toBe(
      `A session holds at most ${MAX_PINS} pinned files, texts and skills together. Remove one first.`,
    );
    const tooBig = pinsSizeVerdict([{ label: "a.md", bytes: 151 * 1024 }], "operator");
    expect(!tooBig.ok && tooBig.message).toBe(
      "This would take the pinned files, texts and skills to 151 KB, past the 150 KB a session may hold. The largest: a.md (151 KB). Shorten or remove one first, or add one short index file that names the others for the agent to read when needed.",
    );
    for (const verdict of [tooMany, tooBig]) {
      expect(!verdict.ok && verdict.message).not.toMatch(/\bpins?\b|action=/i);
    }
  });
});

describe("pin triggers (pre-compaction)", () => {
  it("validates triggers at the boundary and refuses unknown triggers or triggers on tools", () => {
    expect(readPinTriggers(undefined, "file")).toEqual({ ok: true, specified: false });
    expect(readPinTriggers(["pre-compaction", "pre-compaction"], "file")).toEqual({
      ok: true,
      specified: true,
      triggers: ["pre-compaction"],
    });
    expect(readPinTriggers([], "file")).toEqual({ ok: true, specified: true, triggers: [] });
    expect(readPinTriggers(["pre-compaction"], "tool")).toMatchObject({
      ok: false,
      message: expect.stringContaining("Tools cannot carry triggers"),
    });
    expect(readPinTriggers(["unknown-event"], "file")).toMatchObject({
      ok: false,
      message: expect.stringContaining("Unknown pin trigger"),
    });
  });

  it("updates triggers in place without changing pin id or first pinner, and reads active triggered pins in order", () => {
    const filePin: SessionPin = { id: "file:11111111", kind: "file", value: "arc/check.md", by, at: 1 };
    const skillPin: SessionPin = {
      id: "skill:arc-worker",
      kind: "skill",
      value: "arc-worker",
      triggers: ["pre-compaction"],
      by,
      at: 2,
    };
    const unloadedSkillPin: SessionPin = {
      id: "skill:old-skill",
      kind: "skill",
      value: "old-skill",
      triggers: ["pre-compaction"],
      by,
      at: 3,
    };
    const added = withPin(
      [filePin, skillPin, unloadedSkillPin],
      {
        id: "file:22222222",
        kind: "file",
        value: "arc/check.md",
        triggers: ["pre-compaction"],
        by: { operator: true },
        at: 9,
      },
      { updateTriggers: true },
    );
    expect(added.updated).toBe(true);
    expect(added.existing).toEqual({ ...filePin, triggers: ["pre-compaction"] });

    expect(
      readTriggeredPins({ pins: added.pins, loadedSkills: ["arc-worker"] }, "pre-compaction").map((pin) => pin.id),
    ).toEqual(["file:11111111", "skill:arc-worker"]);

    const cleared = withPinTriggers(added.pins, "file:11111111", []);
    expect(cleared.changed).toBe(true);
    expect(cleared.target?.triggers).toBeUndefined();
    expect(
      readTriggeredPins({ pins: cleared.pins, loadedSkills: ["arc-worker"] }, "pre-compaction").map((pin) => pin.id),
    ).toEqual(["skill:arc-worker"]);
  });

  it("accepts post-compaction triggers on file, text, and skill pins (never tools) and reads them separately", () => {
    expect(readPinTriggers(["post-compaction", "pre-compaction", "post-compaction"], "file")).toEqual({
      ok: true,
      specified: true,
      triggers: ["post-compaction", "pre-compaction"],
    });
    expect(readPinTriggers(["post-compaction"], "tool")).toMatchObject({
      ok: false,
      message: expect.stringContaining("Tools cannot carry triggers"),
    });
    const postPin: SessionPin = {
      id: "text:33333333",
      kind: "text",
      value: "After compaction check.",
      triggers: ["post-compaction"],
      by,
      at: 4,
    };
    const bothPin: SessionPin = {
      id: "skill:arc-operator-chat",
      kind: "skill",
      value: "arc-operator-chat",
      triggers: ["pre-compaction", "post-compaction"],
      by,
      at: 5,
    };
    expect(
      readTriggeredPins({ pins: [postPin, bothPin], loadedSkills: ["arc-operator-chat"] }, "post-compaction").map(
        (pin) => pin.id,
      ),
    ).toEqual(["text:33333333", "skill:arc-operator-chat"]);
    expect(
      readTriggeredPins({ pins: [postPin, bothPin], loadedSkills: ["arc-operator-chat"] }, "pre-compaction").map(
        (pin) => pin.id,
      ),
    ).toEqual(["skill:arc-operator-chat"]);
  });
});
