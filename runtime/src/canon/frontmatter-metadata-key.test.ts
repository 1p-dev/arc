/**
 * The key our own settings sit under in a shipped file's `metadata:` block.
 *
 * `skills_load` hands the model the whole SKILL.md, front matter included, so
 * this key is read by the model on every skill load. It says `easy:` in the
 * files we ship, and readers accept `openclaw:` for good: a skill authored on
 * an install, imported from the upstream project or written against an older
 * build must not go dark because we renamed our own half.
 *
 * The cases below drive the REAL readers over both front-matter shapes the
 * shipped tree actually uses (a nested YAML block and an inline JSON one),
 * because the two take different routes through the parser.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseFrontmatter as parseSkillFrontmatter, resolvePlayerOneMetadata } from "../agents/skills/frontmatter.js";
import {
  resolvePlayerOneMetadata as resolveHookMetadata,
  parseFrontmatter as parseHookFrontmatter,
} from "../hooks/frontmatter.js";
import {
  FRONTMATTER_METADATA_KEY,
  FRONTMATTER_METADATA_KEYS,
  LEGACY_FRONTMATTER_METADATA_KEYS,
  readFrontmatterMetadataBlock,
} from "./frontmatter-metadata-key.js";

const nested = (key: string) =>
  [
    "---",
    "name: probe",
    "description: A probe skill.",
    "metadata:",
    `  ${key}:`,
    '    emoji: "🔍"',
    "    always: true",
    "---",
    "",
    "# Probe",
    "",
  ].join("\n");

const inline = (key: string) =>
  [
    "---",
    "name: probe",
    "description: A probe skill.",
    "metadata:",
    `  {"${key}": {"emoji": "⚖️", "always": true}}`,
    "---",
    "",
    "# Probe",
    "",
  ].join("\n");

describe("the metadata key the canon owns", () => {
  it("emits Player One and accepts the legacy spelling, in that order", () => {
    expect(FRONTMATTER_METADATA_KEY).toBe("easy");
    expect([...LEGACY_FRONTMATTER_METADATA_KEYS]).toEqual(["openclaw"]);
    expect([...FRONTMATTER_METADATA_KEYS]).toEqual(["easy", "openclaw"]);
  });

  it("prefers the Player One block when a file carries both, and answers for neither", () => {
    expect(readFrontmatterMetadataBlock({ easy: { emoji: "A" }, openclaw: { emoji: "B" } })?.emoji).toBe("A");
    expect(readFrontmatterMetadataBlock({ openclaw: { emoji: "B" } })?.emoji).toBe("B");
    // The controls: nothing to read, and a value that is not a block.
    expect(readFrontmatterMetadataBlock({ something: { emoji: "C" } })).toBeUndefined();
    expect(readFrontmatterMetadataBlock({ easy: true })).toBeUndefined();
    expect(readFrontmatterMetadataBlock(undefined)).toBeUndefined();
  });
});

describe("the skill reader, over both shapes the shipped tree uses", () => {
  // Spelled out rather than derived from the canon: a loop over the canon list
  // would iterate one name twice if a reader lost the other, and pass.
  for (const key of ["easy", "openclaw"]) {
    it(`reads a nested \`${key}:\` block`, () => {
      const meta = resolvePlayerOneMetadata(parseSkillFrontmatter(nested(key)));
      expect(`${key}: ${meta?.emoji} ${meta?.always}`).toBe(`${key}: 🔍 true`);
    });

    it(`reads an inline {"${key}": ...} block`, () => {
      const meta = resolvePlayerOneMetadata(parseSkillFrontmatter(inline(key)));
      expect(`${key}: ${meta?.emoji} ${meta?.always}`).toBe(`${key}: ⚖️ true`);
    });
  }

  it("control: a block under some other key is not ours to read", () => {
    expect(resolvePlayerOneMetadata(parseSkillFrontmatter(nested("someoneelse")))).toBeUndefined();
  });
});

describe("the hook reader shares the pair", () => {
  const hook = (key: string) =>
    [
      "---",
      "name: probe-hook",
      "description: A probe hook.",
      "metadata:",
      `  {"${key}": {"emoji": "💾", "events": ["command:new"]}}`,
      "---",
      "",
      "# Probe",
      "",
    ].join("\n");

  for (const key of ["easy", "openclaw"]) {
    it(`reads a hook's \`${key}\` block`, () => {
      const meta = resolveHookMetadata(parseHookFrontmatter(hook(key)));
      expect(`${key}: ${meta?.emoji} ${meta?.events?.join(",")}`).toBe(`${key}: 💾 command:new`);
    });
  }
});

describe("the build script that writes the bundled index", () => {
  const source = fs.readFileSync(
    fileURLToPath(new URL("../../scripts/build-skills-index.mjs", import.meta.url)),
    "utf8",
  );

  it("reads the key through this module rather than copying the list", () => {
    // It carried its own `["easy", "openclaw"]` while it ran under plain node.
    // It runs under tsx now and imports the reader, so the canon reaches it
    // with no copy to keep in step -- which is what #697 was about.
    expect(source).toMatch(/from\s+"\.\.\/src\/agents\/skills\/frontmatter\.js"/);
    expect(source).not.toMatch(/const\s+FRONTMATTER_METADATA_KEYS\s*=/);
  });

  it("is invoked with the loader that import needs", () => {
    // A plain `node scripts/build-skills-index.mjs` cannot resolve TypeScript,
    // so an invocation that lost `--import tsx` fails the build outright. The
    // two chains that run it, and the worktree wiring that runs it by hand.
    const packageJson = fs.readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8");
    const scripts = JSON.parse(packageJson).scripts as Record<string, string>;
    for (const chain of ["build", "build:docker"]) {
      expect(`${chain}: ${scripts[chain]?.includes("node --import tsx scripts/build-skills-index.mjs")}`).toBe(
        `${chain}: true`,
      );
    }
    // The control: nothing still runs it bare.
    for (const chain of ["build", "build:docker"]) {
      expect(`${chain}: ${/[^ ]node scripts\/build-skills-index\.mjs/.test(scripts[chain] ?? "")}`).toBe(
        `${chain}: false`,
      );
    }

    // The CI artefact step is the third invocation, and the one whose failure
    // is quietest: it exists so a lane cannot run against a missing index and
    // report false numbers. It runs from the repository root, which has no
    // node_modules, so `--import tsx` only resolves after a `cd` into runtime.
    const artefacts = fs.readFileSync(
      fileURLToPath(new URL("../../../scripts/ci/battery-artefacts.sh", import.meta.url)),
      "utf8",
    );
    expect(artefacts).toMatch(/cd "\$ROOT\/runtime" && node --import tsx scripts\/build-skills-index\.mjs/);
  });

  it("keeps the same keys in view for the canon list itself", () => {
    expect([...FRONTMATTER_METADATA_KEYS]).toEqual(["easy", "openclaw"]);
  });
});
