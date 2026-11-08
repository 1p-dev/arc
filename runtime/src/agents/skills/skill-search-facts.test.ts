/**
 * What a SKILL.md tells the search about itself: the description a full-text
 * row carries, the file's size in bytes, the tools it drives, and the
 * front-matter check the index build runs on every bundled skill (one text,
 * the description, within the judge's limit; the retired summary refused).
 */
import { describe, expect, it } from "vitest";
import { CANDIDATE_TEXT_LIMITS } from "../../search/context-search-candidates.js";
import { SKILL_DESCRIPTION_MAX_CHARS } from "./skill-description-limit.js";
import {
  bundledSkillFrontMatterErrors,
  resolveSkillTools,
  skillFileBytes,
  skillSearchFacts,
} from "./skill-search-facts.js";

const DESCRIPTION = "Wiring a Telegram bot to this instance; for a brief about Telegram setup.";

function skill(...frontmatter: string[]): string {
  return ["---", "name: demo", `description: "${DESCRIPTION}"`, ...frontmatter, "---", "", "# demo", ""].join("\n");
}

describe("what a full-text row takes from the body it would load", () => {
  it("is the description, whitespace collapsed, and the file's size in bytes", () => {
    const content = skill();
    expect(skillSearchFacts(content)).toEqual({ description: DESCRIPTION, sizeBytes: Buffer.byteLength(content) });
    const folded = ["---", "name: demo", "description: >-", "  Wiring a Telegram", "  bot.", "---", ""].join("\n");
    expect(skillSearchFacts(folded).description).toBe("Wiring a Telegram bot.");
  });

  it("carries no description when the file has none, and no summary ever", () => {
    const bare = "---\nname: demo\n---\nbody";
    expect(skillSearchFacts(bare)).toEqual({ sizeBytes: Buffer.byteLength(bare) });
    const withRetired = skill("metadata:", "  player-one:", '    summary: "A second text."');
    expect(skillSearchFacts(withRetired)).not.toHaveProperty("summary");
    expect(skillSearchFacts(withRetired).description).toBe(DESCRIPTION);
  });

  it("counts bytes, not characters: a multi-byte letter weighs what it costs to send", () => {
    const content = skill() + "é🔨";
    expect(skillFileBytes(content)).toBe(content.length + 3); // é is 1 character and 2 bytes, 🔨 2 and 4
    expect(skillSearchFacts(content).sizeBytes).toBe(Buffer.byteLength(content, "utf8"));
  });
});

describe("the bundled-skill front-matter check", () => {
  it("passes a skill whose one text is a description within the judge's limit", () => {
    expect(bundledSkillFrontMatterErrors(skill("metadata:", "  player-one:", '    emoji: "🔨"'))).toEqual([]);
    const atLimit = ["---", "name: x", `description: "${"y".repeat(SKILL_DESCRIPTION_MAX_CHARS)}"`, "---", ""];
    expect(bundledSkillFrontMatterErrors(atLimit.join("\n"))).toEqual([]);
  });

  it("refuses the retired summary under our block, in the YAML and the JSON spellings", () => {
    const yaml = skill("metadata:", "  player-one:", '    summary: "A second text."');
    const json = skill('metadata: {"player-one": {"emoji": "📚", "summary": "A second text."}}');
    for (const content of [yaml, json]) {
      expect(bundledSkillFrontMatterErrors(content)).toEqual([expect.stringMatching(/summary is retired/)]);
    }
  });

  it("refuses a description past the judge's limit", () => {
    const tooLong = ["---", "name: x", `description: "${"y".repeat(SKILL_DESCRIPTION_MAX_CHARS + 1)}"`, "---", ""];
    expect(bundledSkillFrontMatterErrors(tooLong.join("\n"))).toEqual([expect.stringMatching(/over the 1200 limit/)]);
  });

  it("uses the judge's limit: the description is clipped nowhere before the judge reads it", () => {
    expect(CANDIDATE_TEXT_LIMITS.skillDescription).toBe(SKILL_DESCRIPTION_MAX_CHARS);
  });
});

describe("resolveSkillTools", () => {
  it("reads the declared tools from the player-one block, in either spelling", () => {
    const yaml = '---\nname: a\nmetadata:\n  player-one:\n    tools: [ui_show, " ui_update ", ui_show]\n---\nbody';
    expect(resolveSkillTools(yaml)).toEqual(["ui_show", "ui_update"]);
    const json = '---\nname: a\nmetadata: {"player-one": {"tools": ["oc_cron"]}}\n---\nbody';
    expect(resolveSkillTools(json)).toEqual(["oc_cron"]);
  });

  it("is empty without the field or with something that is not a list", () => {
    expect(resolveSkillTools("---\nname: a\n---\nbody")).toEqual([]);
    expect(resolveSkillTools("---\nname: a\nmetadata:\n  player-one:\n    tools: ui_show\n---\nb")).toEqual([]);
  });
});
