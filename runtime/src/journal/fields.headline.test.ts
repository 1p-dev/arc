import { describe, expect, it } from "vitest";
import { HEADLINE_MAX_CHARS } from "../shared/headline.js";
import { JOURNAL_LIMITS, parseJournalWrite } from "./fields.js";

/**
 * A headline and a waiting entry's answer choices are agents' free text, read
 * by other agents and the operator: these pin what the validator keeps,
 * cuts and refuses, as `fields.hostile.test.ts` does for a note, and that no
 * refusal repeats the value it refused.
 */

const MARKER = "value-a-refusal-must-not-echo";

const write = (overrides: Record<string, unknown>) =>
  parseJournalWrite({ kind: "status", scale: "task", urgency: "routine", status: "active", note: "ok", ...overrides });
const waiting = (overrides: Record<string, unknown>) => write({ status: "waiting", ...overrides });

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

describe("a waiting entry's answer choices", () => {
  it("are accepted: options trimmed, a recommendation, a default and its time", () => {
    expect(
      waiting({
        options: [" Merge now ", "Wait for review"],
        recommendation: "Wait for review",
        default: "Merge now",
        defaultBy: "2026-11-23T23:30:00+01:00",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        choices: {
          options: ["Merge now", "Wait for review"],
          recommendation: "Wait for review",
          default: "Merge now",
          defaultBy: "2026-11-23T23:30:00+01:00",
        },
      },
    });
  });

  it("are absent when not given", () => {
    const parsed = waiting({});
    expect(parsed.ok && "choices" in parsed.value).toBe(false);
  });

  it("take one option alone", () => {
    expect(waiting({ options: ["Go"] })).toMatchObject({ ok: true, value: { choices: { options: ["Go"] } } });
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["six options", "options", { options: ["a", "b", "c", "d", "e", "f"] }],
    ["no options", "options", { options: [] }],
    ["options not a list", "options", { options: "a, b" }],
    ["an option of 41 characters", "options[1]", { options: ["a", "x".repeat(41)] }],
    ["an empty option", "options[0]", { options: ["  ", "b"] }],
    ["an option not a string", "options[0]", { options: [7] }],
    ["an option over two lines", "options[0]", { options: [`a\n${MARKER}`] }],
    ["a duplicate option after trim", "options[1]", { options: ["Merge", " Merge "] }],
    ["a recommendation not among the options", "recommendation", { options: ["a", "b"], recommendation: MARKER }],
    ["a recommendation with no options", "recommendation", { recommendation: "a" }],
    ["a default not among the options", "default", { options: ["a", "b"], default: "c" }],
    ["a default with a bad time", "defaultBy", { options: ["a"], default: "a", defaultBy: `tomorrow ${MARKER}` }],
    ["a default time with no offset", "defaultBy", { options: ["a"], default: "a", defaultBy: "2026-11-23T23:30:00" }],
    [
      "a default time that is no date",
      "defaultBy",
      { options: ["a"], default: "a", defaultBy: "2026-13-45T25:00:00Z" },
    ],
    ["defaultBy without a default", "defaultBy", { options: ["a"], defaultBy: "2026-11-23T23:30:00Z" }],
  ])("%s is refused by name", (_, field, overrides) => {
    const parsed = waiting(overrides);
    expect(parsed).toMatchObject({ ok: false, field });
    expect(JSON.stringify(parsed)).not.toContain(MARKER);
  });

  it.each(["active", "blocked", "stopped", "completed", "failed"])(
    "are refused on a %s entry, naming the field",
    (status) => {
      for (const [field, value] of [
        ["options", ["a", "b"]],
        ["recommendation", "a"],
        ["default", "a"],
        ["defaultBy", "2026-11-23T23:30:00Z"],
      ] as const) {
        const parsed = write({ status, [field]: value });
        expect(parsed).toMatchObject({ ok: false, field });
        expect(parsed.ok ? "" : parsed.message).toMatch(/waiting/);
      }
    },
  );
});
