import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";

/**
 * The skill a coding harness saves so it knows how to work with Player One: one
 * file, shipped with the runtime under its bundled `docs` content, served by
 * the `setup` tool and offered on the MCP page (private-repo/1p/plans/easy-mcp/details/build-log.md,
 * lane 6).
 *
 * Its version is `metadata.version` in the file's own front matter and
 * nowhere else, so a saved copy carries its version and a harness can read it
 * without calling anything. The server instructions, `setup` and the page all
 * read it from the file; `harness-skill.test.ts` pins the pair (version,
 * sha-256), so the text cannot change without the version moving.
 *
 * The UI keeps a byte-identical copy (`ui/src/lib/player-one-harness-skill.md`),
 * because the UI build cannot reach this file; `harness.ui-parity.test.ts`
 * fails when the two differ.
 */

/** The name the skill is saved under, which is also its front-matter `name`. */
export const HARNESS_SKILL_NAME = "player-one";

/** Where the skill ships, inside the runtime's bundled `docs` directory. */
const HARNESS_SKILL_DOCS_PATH = ["mcp-harness", "SKILL.md"] as const;

export function harnessSkillPath(): string {
  return path.join(resolvePlayerOneBundledContentDir("docs"), ...HARNESS_SKILL_DOCS_PATH);
}

export type HarnessSkill = {
  name: string;
  /** The file, byte for byte. */
  text: string;
  /** `metadata.version` from the front matter, e.g. `1.0.0`. */
  version: string;
  /** The first 12 hex characters of the text's sha-256: a content check beside the version. */
  sha256: string;
};

/**
 * Where each harness keeps a skill, from each one's own documentation
 * (2026-09-23): Claude Code `code.claude.com/docs/en/skills`, Codex
 * `learn.chatgpt.com/docs/build-skills`, Cursor `cursor.com/docs/skills`,
 * VS Code `code.visualstudio.com/docs/agent-customization/agent-skills`.
 * `.agents/skills` is the shared Agent Skills location that Codex, Cursor and
 * VS Code all read. The page's copy is pinned by `harness.ui-parity.test.ts`.
 */
export const HARNESS_SKILL_LOCATIONS: ReadonlyArray<{ harness: string; user: string; project: string }> = [
  {
    harness: "Claude Code",
    user: "~/.claude/skills/player-one/SKILL.md",
    project: ".claude/skills/player-one/SKILL.md",
  },
  { harness: "Codex", user: "~/.agents/skills/player-one/SKILL.md", project: ".agents/skills/player-one/SKILL.md" },
  { harness: "Cursor", user: "~/.cursor/skills/player-one/SKILL.md", project: ".cursor/skills/player-one/SKILL.md" },
  { harness: "VS Code", user: "~/.copilot/skills/player-one/SKILL.md", project: ".github/skills/player-one/SKILL.md" },
  {
    harness: "Any other harness that reads Agent Skills",
    user: "~/.agents/skills/player-one/SKILL.md",
    project: ".agents/skills/player-one/SKILL.md",
  },
];

/** For a harness with no skills at all. */
export const HARNESS_SKILL_FALLBACK =
  "A harness without skills keeps the text in its standing instructions instead, such as AGENTS.md or its rules.";

/**
 * `metadata.version` from a skill's front matter, or null when there is none.
 * Reads only the front matter block, and only a `version` indented under
 * `metadata:`, so a version mentioned in the body is never taken for it.
 */
export function readHarnessSkillVersion(text: string): string | null {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!frontMatter) {
    return null;
  }
  const metadata = /^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(frontMatter)?.[1] ?? "";
  const version = /^[ \t]+version:[ \t]*["']?(\d+\.\d+\.\d+)["']?[ \t]*$/m.exec(metadata)?.[1];
  return version ?? null;
}

export function harnessSkillSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

export function buildHarnessSkill(text: string): HarnessSkill {
  const version = readHarnessSkillVersion(text);
  if (!version) {
    throw new Error("the harness skill has no metadata.version in its front matter");
  }
  return { name: HARNESS_SKILL_NAME, text, version, sha256: harnessSkillSha256(text) };
}

// The file changes only with a deploy, which restarts the process.
let cached: HarnessSkill | null = null;

/** The shipped skill, read once per process. */
export function readHarnessSkill(): HarnessSkill {
  cached ??= buildHarnessSkill(fs.readFileSync(harnessSkillPath(), "utf8"));
  return cached;
}
