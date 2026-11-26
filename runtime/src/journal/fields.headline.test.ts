import { describe, expect, it } from "vitest";
import { HEADLINE_MAX_CHARS } from "../shared/headline.js";
import { JOURNAL_LIMITS, parseJournalWrite } from "./fields.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * A headline is an agent's free text, read by other agents and the operator:
 * these pin what the validator keeps,
 * cuts and refuses, as `fields.hostile.test.ts` does for a note, and that no
 * refusal repeats the value it refused.
 */

const MARKER = "value-a-refusal-must-not-echo";

const write = (overrides: Record<string, unknown>) =>
  parseJournalWrite({
    kind: "status",
    scale: "task",
    urgency: "routine",
    taskId: fixtureTask(),
    status: "active",
    note: "ok",
    ...overrides,
  });

describe("a journal write's headline", () => {
  it("is kept trimmed, with line breaks and tabs folded to single spaces", () => {
    expect(write({ headline: "  Waits on Frank:\n\tmerge #178 \r\n" })).toMatchObject({
      ok: true,
      value: { headline: "Waits on Frank: merge #178", warning: null },
    });
  });

  it("is absent when not given, empty or whitespace", () => {
    for (const headline of [undefined, null, "", "  \n\t "]) {
      const parsed = write({ headline });
      expect(parsed.ok).toBe(true);
      expect(parsed.ok && "headline" in parsed.value).toBe(false);
    }
  });

  it("past the limit is cut to fit and the writer told", () => {
    const parsed = write({ headline: "h".repeat(HEADLINE_MAX_CHARS + 10) });
    expect(parsed).toMatchObject({ ok: true, value: { headline: "h".repeat(HEADLINE_MAX_CHARS) } });
    expect(parsed.ok ? parsed.value.warning : "").toMatch(/headline .*60 characters/);
  });

  it("a cut headline and a cut note are both said", () => {
    const parsed = write({ headline: "h".repeat(80), note: "n".repeat(JOURNAL_LIMITS.noteChars + 5) });
    expect(parsed.ok ? parsed.value.warning : "").toMatch(/note.*headline|headline.*note/s);
  });

  it("is masked of a secret it carries, as a note is", () => {
    // Built at run time so the repository's secret scan has no literal to find.
    const token = ["sk", "journal", "PLANTED0for0the0mask0test"].join("-");
    const parsed = write({ headline: `key ${token}` });
    expect(parsed.ok ? parsed.value.headline : "").not.toContain(token);
  });

  it.each<[string, Record<string, unknown>]>([
    ["headline", { headline: 42 }],
    ["headline", { headline: ["a"] }],
    ["headline", { headline: { text: MARKER } }],
    ["headline", { headline: `ok\u0000${MARKER}` }],
    ["headline", { headline: `ok\u001b[31m${MARKER}` }],
    ["headline", { headline: `ok\u009b${MARKER}` }],
    ["headline", { headline: `${MARKER}${"x".repeat(JOURNAL_LIMITS.noteInputChars)}` }],
    // Past the cut: refused all the same, not cut away.
    ["headline", { headline: `${"a".repeat(65)}\u0007${MARKER}` }],
  ])("a hostile %s is refused by name without repeating the value", (field, overrides) => {
    const parsed = write(overrides);
    expect(parsed).toMatchObject({ ok: false, field });
    expect(JSON.stringify(parsed)).not.toContain(MARKER);
  });
});

/**
 * Text that draws differently from what it says (#188 review, P2): a headline
 * reaches the UI and every agent that reads the journal, so it is refused as
 * a name is (`shared/text/control-characters.ts`).
 */
describe("a headline that draws differently from what it says", () => {
  const RLO = "\u202E";
  const ZWSP = "\u200B";
  // Tag characters spelling `rm -rf`: invisible, but a model reads them as ASCII.
  const TAGS = Array.from("rm -rf", (c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");
  const hidden = [
    ["a bidi override", `Merge ${RLO}dlo`],
    ["a bidi isolate", "Merge \u2066x\u2069"],
    ["a zero-width space", `Merge${ZWSP}`],
    ["a word joiner", "Mer\u2060ge"],
    // Inside the text: a leading one is trimmed away with the whitespace, so nothing hidden is stored.
    ["a byte-order mark", "Mer\uFEFFge"],
    ["tag characters", `Ready for review${TAGS}`],
  ] as const;

  it.each(hidden)("refuses a headline with %s", (_, headline) => {
    const parsed = write({ headline });
    expect(parsed.ok, JSON.stringify(parsed)).toBe(false);
    expect(parsed.ok ? "" : parsed.field).toBe("headline");
  });

  it("keeps what names keep: a joiner in an emoji, a region's flag, a directional mark", () => {
    const kept = [
      "Family 👨\u200D👩\u200D👧 trip",
      "Go 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
      "שלום\u200F ok",
    ];
    for (const text of kept) {
      expect(write({ headline: text }), text).toMatchObject({ ok: true, value: { headline: text } });
    }
  });

  it("refuses a made-up flag that carries tag letters", () => {
    const fake = `\u{1F3F4}${Array.from("pushprd", (c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("")}\u{E007F}`;
    expect(write({ headline: `Hold ${fake}` }).ok).toBe(false);
  });

  it("refuses a real flag's tags cut from it by whitespace, which would be stored on their own", () => {
    const tags = "\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
    expect(write({ headline: `Go \u{1F3F4}\t${tags}` }).ok).toBe(false);
  });

  it("keeps the England, Scotland and Wales flags", () => {
    for (const code of ["gbeng", "gbsct", "gbwls"]) {
      const flag = `\u{1F3F4}${Array.from(code, (c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("")}\u{E007F}`;
      expect(write({ headline: `Go ${flag}` }), code).toMatchObject({ ok: true, value: { headline: `Go ${flag}` } });
    }
  });

  it("does not repeat the refused value", () => {
    const parsed = write({ headline: `${MARKER}${RLO}` });
    expect(JSON.stringify(parsed)).not.toContain(MARKER);
  });
});

describe("a headline whose first character alone is over the limit", () => {
  it("is written as no headline, and the writer is told none was written, not that it was cut", () => {
    const parsed = write({ headline: `a${"́".repeat(HEADLINE_MAX_CHARS + 5)}` });
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && "headline" in parsed.value).toBe(false);
    const warning = parsed.ok ? parsed.value.warning : "";
    expect(warning).toMatch(/no headline was written/i);
    expect(warning).not.toMatch(/written cut/);
  });
});
