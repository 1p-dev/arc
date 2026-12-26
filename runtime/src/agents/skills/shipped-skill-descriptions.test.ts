/**
 * Every skill we ship has one text about itself, its `description:`, and it
 * is short enough for the hydrated `context_search` judge to read whole.
 *
 * There used to be a second text for the judge, `metadata.player-one.summary`.
 * The two drifted, so the summary became the description (2026-11-08) and the
 * key is refused: by `bundledSkillFrontMatterErrors`, which the index build
 * (`runtime/scripts/build-skills-index.mjs`) runs and fails on, and here, so a
 * skill written with one fails the test run before anyone builds. A `summary:`
 * line written anywhere in the front matter is caught too: one level up, or
 * under a block the reader cannot parse, it would be no text at all.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bundledSkillFrontMatterErrors } from "./skill-search-facts.js";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));
const BUILD_SCRIPT = fileURLToPath(new URL("../../../scripts/build-skills-index.mjs", import.meta.url));

/** The roles `build-skills-index.mjs` walks under `skills-agent/`. */
const ROLES = ["main", "worker", "coordinator", "sandbox"];

type Shipped = { rel: string; content: string };

function shippedIn(tree: string): Shipped[] {
  const dir = path.join(ASSETS, tree);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Shipped[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === "skill-catalogue" || entry.name.startsWith("skill-catalogue-")) {
      continue;
    }
    const file = path.join(dir, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) {
      continue;
    }
    out.push({ rel: `${tree}/${entry.name}`, content: fs.readFileSync(file, "utf8") });
  }
  return out;
}

const files = [
  ...shippedIn("skills"),
  ...shippedIn("skill-data"),
  ...ROLES.flatMap((role) => shippedIn(path.join("skills-agent", role))),
];

/** The front-matter text between the fences. */
function frontmatterOf(content: string): string {
  return content.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
}

/** What is wrong with a shipped skill's front matter, one line each. */
function problems(content: string): string[] {
  const found = bundledSkillFrontMatterErrors(content);
  if (found.length === 0 && /^\s*"?summary"?\s*:/m.test(frontmatterOf(content))) {
    found.push("a `summary:` line: the description is the one text");
  }
  return found;
}

describe("the descriptions of the skills we ship", () => {
  it("finds the indexed trees at all", () => {
    // The control: a walk aimed one directory off passes every case below vacuously.
    expect(files.length).toBeGreaterThan(400);
  });

  it("are each the one text, with no summary beside it, and short enough to be read whole", () => {
    const found = files.flatMap((file) => problems(file.content).map((problem) => `${file.rel}: ${problem}`));
    expect(found).toEqual([]);
  });

  it("catches the defects it exists for: a summary at any level, and a description too long", () => {
    const topLevel = ["---", "name: x", "description: d", 'summary: "Written at the top level."', "---", ""];
    expect(problems(topLevel.join("\n"))).toEqual([expect.stringMatching(/one text/)]);
    const underBlock = ["---", "name: x", "description: d", "metadata:", "  player-one:", '    summary: "S."', "---"];
    expect(problems(underBlock.join("\n"))).toEqual([expect.stringMatching(/retired/)]);
    const tooLong = ["---", "name: x", `description: "${"y".repeat(1201)}"`, "---", ""];
    expect(problems(tooLong.join("\n"))).toEqual([expect.stringMatching(/over the 1200 limit/)]);
    expect(problems(["---", "name: x", 'description: "Short."', "---", ""].join("\n"))).toEqual([]);
  });
});

describe("the build script that writes the index rows", () => {
  const source = fs.readFileSync(BUILD_SCRIPT, "utf8");

  it("runs the runtime's front-matter check and fails the build on it", () => {
    expect(source).toMatch(
      /import\s*\{[^}]*\bbundledSkillFrontMatterErrors\b[^}]*\}\s*from\s*"[^"]*agents\/skills\/skill-search-facts\.js"/,
    );
    expect(source).toMatch(/bundledSkillFrontMatterErrors\(content\)/);
    expect(source).toMatch(/process\.exit\(1\)/);
  });

  it("takes the size from the runtime's reader and writes no summary", () => {
    expect(source).toMatch(/sizeBytes:\s*skillFileBytes\(content\)/);
    expect(source).not.toMatch(/\bsummary\s*:/);
    expect(source).not.toMatch(/Buffer\.byteLength/);
  });
});
