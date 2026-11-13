import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { COMPACTION_TOOL_NAME, createCompactionTool } from "../tools/compaction-tool.js";
import { recordPluginTool, searchTools } from "../tools/registry/catalog.js";
import { isDiscoveryTool } from "../tools/registry/discovery-tools.js";
import { TOOL_SUMMARIES } from "../tools/registry/tool-summaries.js";
import { SkillCatalog, sourceKey } from "./catalog/service.js";
import { GUIDE_CALL_BUDGET_BYTES, GUIDE_MAX_BYTES, linkErrors, readSkillLinks } from "./pairings/links.js";
import { bundledSkillFrontMatterErrors, skillFileBytes } from "./skill-search-facts.js";
import { clearWorkspaceSkillScanCache, searchSkills } from "./sync.js";

/**
 * The `compaction` tool brings its skill (Frank, 2026-11-13: the agent "needs
 * [a tool to manage the settings] and a skill that loads with it"). The skill
 * declares itself the tool's guide (`metadata.player-one.guides`), so a load
 * of the tool by name, or the search judge's pick of it, sends the skill whole
 * beside it (agents/skills/pairings/). And a plain question about the
 * settings finds both, the tool through the tool search and the skill through
 * the skill search, against every shipped skill and the built-in tools.
 */

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));
const SKILL_NAME = "compaction-settings";
const SKILL_FILE = path.join(ASSETS, "skills", SKILL_NAME, "SKILL.md");

/** Every shipped SKILL.md, as the index build walks them. */
function shippedSkillFiles(): string[] {
  const roots = [
    path.join(ASSETS, "skills"),
    path.join(ASSETS, "skill-data"),
    ...["main", "worker", "coordinator", "sandbox"].map((role) => path.join(ASSETS, "skills-agent", role)),
  ];
  return roots.flatMap((root) =>
    fs.existsSync(root)
      ? fs
          .readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(root, entry.name, "SKILL.md"))
          .filter((file) => fs.existsSync(file))
      : [],
  );
}

afterEach(() => {
  clearWorkspaceSkillScanCache();
});

describe("the compaction tool's guide", () => {
  const content = fs.readFileSync(SKILL_FILE, "utf8");

  it("is the compaction-settings skill, declared as the tool's guide, with links the index build accepts", () => {
    const links = readSkillLinks(content);
    expect(links.guides).toEqual([COMPACTION_TOOL_NAME]);
    expect(
      linkErrors({
        links,
        sizeBytes: skillFileBytes(content),
        isKnownTool: (name) => Object.hasOwn(TOOL_SUMMARIES, name),
        isDiscoveryTool,
      }),
    ).toEqual([]);
    expect(bundledSkillFrontMatterErrors(content)).toEqual([]);
  });

  it("is the only shipped guide for the tool, as the index build requires", () => {
    const guides = shippedSkillFiles().filter((file) =>
      readSkillLinks(fs.readFileSync(file, "utf8")).guides.includes(COMPACTION_TOOL_NAME),
    );
    expect(guides.map((file) => path.relative(ASSETS, file))).toEqual([`skills/${SKILL_NAME}/SKILL.md`]);
  });

  it("is short enough to be sent whole beside the tool", () => {
    expect(skillFileBytes(content)).toBeLessThanOrEqual(Math.min(GUIDE_MAX_BYTES, GUIDE_CALL_BUDGET_BYTES));
  });

  it("is what the skill catalogue gives a load of the tool, from the shipped skills", async () => {
    const catalog = new SkillCatalog();
    catalog.registerSource({
      key: sourceKey({ kind: "bundled" }),
      ref: { kind: "bundled" },
      rootDir: path.join(ASSETS, "skills"),
    });
    catalog.registerSource({
      key: sourceKey({ kind: "child" }),
      ref: { kind: "child" },
      rootDir: path.join(ASSETS, "skill-data"),
    });
    await catalog.buildAll();

    expect(catalog.guideFor(COMPACTION_TOOL_NAME)?.name).toBe(SKILL_NAME);
  });

  it("is named by the tool's description, with the flat fields it shows how to call", () => {
    const tool = createCompactionTool({ sessionKey: "agent:main:main" });
    expect(tool.description).toContain(SKILL_NAME);
    for (const call of [
      "triggerPercent: 80",
      'trigger: "full"',
      "summaryTokens: 20000",
      "summaryPercent: 10",
      "idleEnabled: true",
      'action: "clear"',
    ]) {
      expect(content).toContain(call);
    }
  });
});

describe("a plain question about the compaction settings finds the tool and its skill", () => {
  const questions = [
    "what do you know about our compaction settings?",
    "raise the compaction trigger for this session",
  ];

  it.each([...questions, "turn on idle compaction for a long-lived worker"])(
    "the skill search ranks compaction-settings first among every shipped skill: %s",
    async (question) => {
      const found = await searchSkills(question, 3, path.join(ASSETS, "skills"));
      expect(found[0]?.name).toBe(SKILL_NAME);
    },
  );

  it.each(questions)("the tool search ranks the compaction tool first among the built-in tools: %s", (question) => {
    const tool = createCompactionTool({ sessionKey: "agent:main:main" });
    recordPluginTool({ name: tool.name, label: tool.label, description: tool.description });
    expect(searchTools(question, 5)[0]?.name).toBe(COMPACTION_TOOL_NAME);
  });
});
