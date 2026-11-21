import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { harnessDefinition, type HarnessId } from "../canon/harnesses/index.js";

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

/** The Player One skill's file inside a harness's skills folder. */
const SKILL_FILE = "player-one/SKILL.md";

/**
 * Where each harness keeps a skill. A coding harness Arc runs reads its folders
 * from its one definition (`canon/harnesses`, `skills`), so the two cannot
 * drift; the MCP clients Arc does not run (Cursor, VS Code) and the shared
 * Agent Skills location are named here, from each one's own documentation
 * (2026-09-23): Cursor `cursor.com/docs/skills`, VS Code
 * `code.visualstudio.com/docs/agent-customization/agent-skills`. `.agents/skills`
 * is the shared location that Codex, Cursor and VS Code all read. The page's
 * copy is pinned by `harness.ui-parity.test.ts`.
 */
function harnessSkillLocation(id: HarnessId): { harness: string; user: string; project: string } {
  const definition = harnessDefinition(id);
  const folders = definition.skills;
  if (!folders) {
    throw new Error(`the ${id} harness's definition names no skills folders`);
  }
  return {
    harness: definition.displayName,
    user: `${folders.user}/${SKILL_FILE}`,
    project: `${folders.project}/${SKILL_FILE}`,
  };
}

export const HARNESS_SKILL_LOCATIONS: ReadonlyArray<{ harness: string; user: string; project: string }> = [
  harnessSkillLocation("claude"),
  harnessSkillLocation("codex"),
  { harness: "Cursor", user: `~/.cursor/skills/${SKILL_FILE}`, project: `.cursor/skills/${SKILL_FILE}` },
  { harness: "VS Code", user: `~/.copilot/skills/${SKILL_FILE}`, project: `.github/skills/${SKILL_FILE}` },
  {
    harness: "Any other harness that reads Agent Skills",
    user: `~/.agents/skills/${SKILL_FILE}`,
    project: `.agents/skills/${SKILL_FILE}`,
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
