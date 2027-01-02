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
    expect(write({ headline: "  Waits on review:\n\tmerge the fix \r\n" })).toMatchObject({
      ok: true,
      value: { headline: "Waits on review: merge the fix", warning: null },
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

  it("keeps a key it carries as it was written, as a note does", () => {
    // Built at run time so the repository's secret scan has no literal to find.
    const token = ["sk", "journal", "PLANTED0for0the0mask0test"].join("-");
    const parsed = write({ headline: `key ${token}` });
    expect(parsed.ok ? parsed.value.headline : "").toBe(`key ${token}`);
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

describe("ids, hashes, session keys, PR numbers and paths in a journal headline", () => {
  it.each<[string, string, string]>([
    ["a UUID", "Finished task 550e8400-e29b-41d4-a716-446655440000 ready", "Finished task ready"],
    ["a prefixed UUID", "Subagent a2a-550e8400-e29b-41d4-a716-446655440000 done", "Subagent done"],
    ["a 10-char commit hash", "Waiting on runner check 76c4b981e2", "Waiting on runner check"],
    ["a 7-char mixed hex SHA", "Build red on a1b2c3d", "Build red on"],
    ["an 8-char all-letter hex hash", "Rebased onto deadbeef", "Rebased onto"],
    ["a 0x hex value", "Error code 0x1a2b3c4 fixed", "Error code fixed"],
    ["a labeled sha", "Verified sha:76c4b981e2 green", "Verified green"],
    ["a 40-char SHA", "Checked 0123456789abcdef0123456789abcdef01234567 green", "Checked green"],
    ["an agent session key", "Session agent:worker:subagent:a2a-88c5527f blocked", "Session blocked"],
    ["a chat session key", "Waiting on chat:worker/subagent/harness-0123456789abcdef", "Waiting on"],
    ["a division lead id", "Blocked on arc-abcdef012345:lead review", "Blocked on review"],
    ["a webhook run id", "Waiting on whk_0123456789abcdef", "Waiting on"],
    ["a task id", "T-1215: Strip ids from headlines", "Strip ids from headlines"],
    ["a task id slug", "Started T-1215-activity-feed work", "Started work"],
    ["a hex task id", "Done with T-934961ddbbd1 cleanup", "Done with cleanup"],
    ["a hash PR number", "Delete guard fix (#1347)", "Delete guard fix"],
    ["a PR number with label", "Opened draft PR #1347 for review", "Opened draft for review"],
    ["a PR number without hash", "Rebased PR 1347 onto main", "Rebased onto main"],
    ["a repo PR reference", "Merged example/repo#42 cleanly", "Merged cleanly"],
    ["a multi-segment repo path", "Fixed runtime/src/journal/fields.ts validation", "Fixed validation"],
    ["a two-segment file path", "Updated `journal/fields.ts` parser", "Updated parser"],
    ["an absolute Unix path", "Read /home/user/repo/config.json successfully", "Read successfully"],
    ["a home-relative path", "Checked ~/projects/app/index.ts", "Checked"],
    ["a dot-relative path", "Edited ../shared/headline.ts helper", "Edited helper"],
    ["a Windows path", "Built C:\\Users\\dev\\app.ts cleanly", "Built cleanly"],
    ["a URL", "Posted review https://example.com/pull/42 done", "Posted review done"],
    ["an FQDN hostname", "Deploy on box.example.com ready", "Deploy on ready"],
    ["a localhost port", "Tested localhost:3000 login", "Tested login"],
    ["an IPv4 address", "Restarted 10.0.0.42 service", "Restarted service"],
  ])("strips %s and warns without refusing the write", (_label, input, expected) => {
    const parsed = write({ status: "blocked", headline: input });
    expect(parsed).toMatchObject({
      ok: true,
      value: { headline: expected, warning: expect.stringMatching(/stripped/i) },
    });
  });

  it("drops the headline and warns when only ids or hashes were given, while still succeeding", () => {
    for (const headline of [
      "550e8400-e29b-41d4-a716-446655440000",
      "76c4b981e2",
      "PR #1347",
      "(#178).",
      "/home/user/repo/file.ts",
      "agent:other:main",
    ]) {
      const parsed = write({ status: "blocked", headline });
      expect(parsed.ok, headline).toBe(true);
      expect(parsed.ok && "headline" in parsed.value, headline).toBe(false);
      expect(parsed.ok ? parsed.value.warning : "", headline).toMatch(/no headline was written/i);
    }
  });

  it("does not report a length cut when stripping brings the headline under the limit", () => {
    const parsed = write({
      headline: "Finished activity feed runtime work 550e8400-e29b-41d4-a716-446655440000",
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { headline: "Finished activity feed runtime work" },
    });
    const warning = parsed.ok ? (parsed.value.warning ?? "") : "";
    expect(warning).toMatch(/stripped/i);
    expect(warning).not.toMatch(/longer than 60/);
  });

  it("reports both stripping and length cutting when still over 60 characters after stripping", () => {
    const parsed = write({ headline: `T-1215: ${"h".repeat(70)}` });
    expect(parsed).toMatchObject({
      ok: true,
      value: { headline: "h".repeat(HEADLINE_MAX_CHARS) },
    });
    const warning = parsed.ok ? (parsed.value.warning ?? "") : "";
    expect(warning).toMatch(/stripped/i);
    expect(warning).toMatch(/longer than 60/);
  });

  it("keeps plain-word headlines with normal slashes, dates, versions and hex-letter words untouched", () => {
    const plain = [
      "Add light/dark activity feed mockups",
      "Fix read/write lock on 15/12/2026",
      "Refactored decade facade and defaced badge",
      "Shipped v4.0.38 release",
      "Waiting on worker2 check",
      "CI/CD slot check green",
      "Filed the 11.23 decisions",
    ];
    for (const headline of plain) {
      expect(write({ headline }), headline).toMatchObject({
        ok: true,
        value: { headline, warning: null },
      });
    }
  });
});
