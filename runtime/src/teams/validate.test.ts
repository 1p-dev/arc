import { describe, expect, it } from "vitest";
import { TEAM_LIMITS } from "./types.js";
import { checkTeamText, checkTeamTexts, teamAgentKey, type TeamTextField } from "./validate.js";

describe("team text is checked once where it comes in", () => {
  it.each([
    ["name", TEAM_LIMITS.name],
    ["role", TEAM_LIMITS.role],
    ["title", TEAM_LIMITS.title],
    ["summary", TEAM_LIMITS.summary],
    ["description", TEAM_LIMITS.description],
  ] as Array<[TeamTextField, number]>)(
    "a %s of %i characters is taken and one more is refused by name",
    (field, limit) => {
      expect(checkTeamText(field, "a".repeat(limit))).toEqual({ ok: true, value: "a".repeat(limit) });
      const over = checkTeamText(field, "a".repeat(limit + 1));
      expect(over).toMatchObject({ ok: false, code: "team_text_invalid", field });
      expect(over.ok ? "" : over.message).toContain(String(limit));
    },
  );

  it("counts characters, not UTF-16 units, so a name in any script gets the same allowance", () => {
    const eighty = "😀".repeat(TEAM_LIMITS.name);
    expect(checkTeamText("name", eighty)).toEqual({ ok: true, value: eighty });
    expect(checkTeamText("name", `${eighty}😀`)).toMatchObject({ ok: false, field: "name" });
  });

  it("a team needs a name: empty or blank is refused, and the rest are trimmed", () => {
    expect(checkTeamText("name", "")).toMatchObject({ ok: false, code: "team_text_invalid", field: "name" });
    expect(checkTeamText("name", "   \t ")).toMatchObject({ ok: false, field: "name" });
    expect(checkTeamText("name", "  Legal  ")).toEqual({ ok: true, value: "Legal" });
    expect(checkTeamText("summary", "")).toEqual({ ok: true, value: "" });
  });

  const ALL_FIELDS: TeamTextField[] = ["name", "role", "title", "summary", "description"];

  /** One character of each class no field may hold, placed inside the text, where trimming cannot take it away. */
  const NEVER_ALLOWED: Array<[string, string]> = [
    ["a C0 control", "\u0000"],
    ["a C0 control", "\u001b"],
    ["DEL", "\u007f"],
    ["a C1 control", "\u0080"],
    ["a C1 control", "\u009f"],
    ["NEL (U+0085)", "\u0085"],
    ["the line separator (U+2028)", "\u2028"],
    ["the paragraph separator (U+2029)", "\u2029"],
    ["a bidi embedding (U+202A)", "\u202a"],
    ["a bidi override (U+202E)", "\u202e"],
    ["a bidi isolate (U+2066)", "\u2066"],
    ["a bidi isolate's end (U+2069)", "\u2069"],
  ];

  it.each(ALL_FIELDS.flatMap((field) => NEVER_ALLOWED.map(([label, char]) => [field, label, char] as const)))(
    "the %s refuses %s",
    (field, _label, char) => {
      expect(checkTeamText(field, `Le${char}gal`)).toMatchObject({ ok: false, code: "team_text_invalid", field });
    },
  );

  it.each(ALL_FIELDS.filter((field) => field !== "description"))(
    "the %s is one line: a newline, a carriage return or a tab inside it is refused",
    (field) => {
      for (const char of ["\n", "\r", "\t"]) {
        expect(checkTeamText(field, `Le${char}gal`)).toMatchObject({ ok: false, field });
      }
    },
  );

  it("a description keeps its line breaks and tabs", () => {
    expect(checkTeamText("description", "First line\n\tSecond line\r\nThird")).toEqual({
      ok: true,
      value: "First line\n\tSecond line\r\nThird",
    });
  });

  it("text in any script, right-to-left included, and the joiners an emoji needs are taken", () => {
    for (const value of ["فريق قانوني", "צוות", "Équipe légale", "👩\u200d⚖️ Legal", "法务团队"]) {
      expect(checkTeamText("name", value)).toEqual({ ok: true, value });
    }
  });

  it("checks only the fields given, in order, and stops at the first refusal", () => {
    expect(checkTeamTexts({ name: " A ", description: undefined }, ["name", "summary", "description"])).toEqual({
      ok: true,
      values: { name: "A" },
    });
    expect(
      checkTeamTexts({ name: "", summary: "x".repeat(TEAM_LIMITS.summary + 1) }, ["name", "summary"]),
    ).toMatchObject({ ok: false, field: "name" });
  });
});

describe("a member's agent id is the row key agent_profiles uses", () => {
  it.each([
    ["Scout", "scout"],
    ["  legal-reviewer ", "legal-reviewer"],
    ["main", "main"],
  ])("%j keys as %j", (raw, key) => {
    expect(teamAgentKey(raw)).toBe(key);
  });

  it.each(["", "   ", "../etc", "a/b", "with space", "x".repeat(65), "agent\u0000"])(
    "%j is not an agent id at all, and is never collapsed into another",
    (raw) => {
      expect(teamAgentKey(raw)).toBeNull();
    },
  );
});
