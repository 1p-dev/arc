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

  it.each([
    ["name", "Legal\nreview"],
    ["role", "man\rager"],
    ["title", "Reviewer\u0000"],
    ["summary", "one\u001bline"],
    ["description", "bell\u0007"],
    ["description", "del\u007f"],
  ] as Array<[TeamTextField, string]>)("a control character in the %s is refused (%j)", (field, value) => {
    expect(checkTeamText(field, value)).toMatchObject({ ok: false, code: "team_text_invalid", field });
  });

  it("a description keeps its line breaks and tabs", () => {
    expect(checkTeamText("description", "First line\n\tSecond line\r\nThird")).toEqual({
      ok: true,
      value: "First line\n\tSecond line\r\nThird",
    });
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
