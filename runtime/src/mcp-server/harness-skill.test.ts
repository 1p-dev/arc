import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { harnessDefinition } from "../canon/harnesses/index.js";
import {
  buildHarnessSkill,
  HARNESS_SKILL_LOCATIONS,
  HARNESS_SKILL_NAME,
  harnessSkillPath,
  harnessSkillSha256,
  readHarnessSkill,
  readHarnessSkillVersion,
} from "./harness-skill.js";
import { mcpServerInstructions } from "./instructions.js";
import { MCP_TOOLS } from "./tools/index.js";

/**
 * The Player One skill a harness saves (runtime/assets/docs/mcp-harness/SKILL.md).
 * Its version is `metadata.version` in its own front matter; the instructions,
 * `setup` and the MCP page all read it from there.
 */

/**
 * THE PIN. The shipped text and its version move together: a change to the
 * skill without a new version would leave every harness believing its old copy
 * is current. When you change the skill, bump `metadata.version` in the file
 * and set both values here.
 */
const PINNED = { version: "2.3.0", sha256: "e9b7b9eebfcb" } as const;

const here = path.dirname(fileURLToPath(import.meta.url));
const shippedFile = path.resolve(here, "..", "..", "assets", "docs", "mcp-harness", "SKILL.md");

describe("the shipped Player One skill", () => {
  it("is where the runtime looks for it, in the bundled docs content", () => {
    expect(path.resolve(harnessSkillPath())).toBe(shippedFile);
    expect(readHarnessSkill().text).toBe(fs.readFileSync(shippedFile, "utf8"));
  });

  it("changes only with a new version", () => {
    const skill = readHarnessSkill();
    const changedWithoutBump = skill.sha256 !== PINNED.sha256 && skill.version === PINNED.version;
    expect(
      changedWithoutBump,
      `The Player One skill's text changed (sha-256 ${skill.sha256}) but metadata.version is still ${PINNED.version}. ` +
        "Bump metadata.version in runtime/assets/docs/mcp-harness/SKILL.md, copy the file to " +
        "ui/src/lib/player-one-harness-skill.md, and update PINNED in this test.",
    ).toBe(false);
    expect(
      { version: skill.version, sha256: skill.sha256 },
      "The Player One skill has a new version: update PINNED in this test to match it.",
    ).toEqual(PINNED);
  });

  it("is a valid Agent Skill: name and description, the version under metadata, and no key the Skills API refuses", () => {
    const text = readHarnessSkill().text;
    const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    const topLevelKeys = [...frontMatter.matchAll(/^([a-z][\w-]*):/gm)].map((match) => match[1]);
    expect(topLevelKeys).toEqual(["name", "description", "metadata"]);
    for (const key of topLevelKeys) {
      expect(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]).toContain(key);
    }
    expect(frontMatter).toMatch(new RegExp(`^name: ${HARNESS_SKILL_NAME}$`, "m"));
    expect(readHarnessSkill().version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("names every tool a harness can be given", () => {
    const text = readHarnessSkill().text;
    for (const tool of MCP_TOOLS) {
      expect(text, tool.name).toContain(`\`${tool.name}\``);
    }
  });
});

describe("reading the version", () => {
  it("takes metadata.version from the front matter and nothing else", () => {
    expect(readHarnessSkillVersion('---\nname: player-one\nmetadata:\n  version: "2.3.4"\n---\n# PlayerOne\n')).toBe(
      "2.3.4",
    );
    expect(readHarnessSkillVersion("---\nname: player-one\nmetadata:\n  version: 2.3.4\n---\n")).toBe("2.3.4");
    // A top-level version is not where the version lives.
    expect(readHarnessSkillVersion("---\nname: player-one\nversion: 2.3.4\n---\n")).toBeNull();
    // Nor is a version in the body.
    expect(readHarnessSkillVersion("---\nname: player-one\n---\nmetadata:\n  version: 9.9.9\n")).toBeNull();
    expect(readHarnessSkillVersion("# no front matter\n")).toBeNull();
  });

  it("refuses a skill with no version rather than serving one", () => {
    expect(() => buildHarnessSkill("---\nname: player-one\n---\n# PlayerOne\n")).toThrow(/metadata\.version/);
  });

  it("hashes the text into a short content check", () => {
    expect(harnessSkillSha256("abc")).toBe("ba7816bf8f01");
  });
});

describe("the version on connect", () => {
  it("is in the server instructions, with setup named as how to get it", () => {
    const { version } = readHarnessSkill();
    const instructions = mcpServerInstructions(version);
    expect(instructions).toContain(`The Player One skill is at version ${version}.`);
    expect(instructions).toContain("call setup and follow it");
    expect(instructions).toContain("Checking is optional.");
  });

  it("is never demanded: no tool takes a version, so none can refuse an older copy", () => {
    for (const tool of MCP_TOOLS) {
      for (const argument of Object.keys(tool.inputSchema)) {
        expect(argument, `${tool.name} takes ${argument}`).not.toMatch(/version|sha/i);
      }
    }
  });
});

describe("where a harness saves the skill", () => {
  it("is read from each coding harness's own definition, so the two cannot drift", () => {
    for (const id of ["claude", "codex"] as const) {
      const { displayName, skills } = harnessDefinition(id);
      expect(HARNESS_SKILL_LOCATIONS).toContainEqual({
        harness: displayName,
        user: `${skills?.user}/player-one/SKILL.md`,
        project: `${skills?.project}/player-one/SKILL.md`,
      });
    }
  });
});
