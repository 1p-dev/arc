/**
 * The Player One skill a coding harness saves, as the MCP page offers it for saving
 * by hand. The owner is runtime/assets/docs/mcp-harness/SKILL.md, which the
 * `setup` tool serves; this build cannot reach the runtime's files, so
 * `player-one-harness-skill.md` beside this module is a byte-for-byte copy, and
 * runtime/src/mcp-server/harness.ui-parity.test.ts fails when they differ.
 *
 * The version is the file's own `metadata.version`, read here rather than
 * restated, so the page and `setup` always name the same one.
 */
import text from "./player-one-harness-skill.md?raw";

export const HARNESS_SKILL_TEXT: string = text;

/** The file name a harness keeps the skill under. */
export const HARNESS_SKILL_FILE_NAME = "SKILL.md";

/** `metadata.version` from a skill's front matter, or null when there is none. */
export function readHarnessSkillVersion(skill: string): string | null {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skill)?.[1];
  if (!frontMatter) return null;
  const metadata = /^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(frontMatter)?.[1] ?? "";
  return /^[ \t]+version:[ \t]*["']?(\d+\.\d+\.\d+)["']?[ \t]*$/m.exec(metadata)?.[1] ?? null;
}

export const HARNESS_SKILL_VERSION: string | null = readHarnessSkillVersion(HARNESS_SKILL_TEXT);
