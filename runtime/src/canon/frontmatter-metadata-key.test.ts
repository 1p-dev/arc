/**
 * The key our own settings sit under in a shipped file's `metadata:` block.
 *
 * `skills_load` hands the model the whole SKILL.md, front matter included, so
 * this key is read by the model on every skill load.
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
import { FRONTMATTER_METADATA_KEY, readFrontmatterMetadataBlock } from "./frontmatter-metadata-key.js";
import { LEGACY_FRONTMATTER_METADATA_KEYS } from "./legacy-names.js";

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
  it("is player-one", () => {
    expect(FRONTMATTER_METADATA_KEY).toBe("player-one");
  });

  it("reads our block and nothing else", () => {
    expect(readFrontmatterMetadataBlock({ "player-one": { emoji: "A" } })?.emoji).toBe("A");
    // The controls: a block under another key, a value that is not a block,
    // and nothing to read.
    expect(readFrontmatterMetadataBlock({ something: { emoji: "C" } })).toBeUndefined();
    expect(readFrontmatterMetadataBlock({ "player-one": true })).toBeUndefined();
    expect(readFrontmatterMetadataBlock(undefined)).toBeUndefined();
  });
});

describe("the skill reader, over both shapes the shipped tree uses", () => {
  it("reads a nested block", () => {
    const meta = resolvePlayerOneMetadata(parseSkillFrontmatter(nested(FRONTMATTER_METADATA_KEY)));
    expect(`${meta?.emoji} ${meta?.always}`).toBe("🔍 true");
  });

  it("reads an inline block", () => {
    const meta = resolvePlayerOneMetadata(parseSkillFrontmatter(inline(FRONTMATTER_METADATA_KEY)));
    expect(`${meta?.emoji} ${meta?.always}`).toBe("⚖️ true");
  });

  it("control: a block under some other key is not ours to read", () => {
    expect(resolvePlayerOneMetadata(parseSkillFrontmatter(nested("someoneelse")))).toBeUndefined();
  });

  it("reads an older skill's block under its old key, ours first (ruling 45)", () => {
    for (const key of LEGACY_FRONTMATTER_METADATA_KEYS) {
      const meta = resolvePlayerOneMetadata(parseSkillFrontmatter(nested(key)));
      expect(`${meta?.emoji} ${meta?.always}`, key).toBe("🔍 true");
    }
    // Literal on purpose: the old keys a skill on disk carries, in the old precedence.
    expect(readFrontmatterMetadataBlock({ openclaw: { emoji: "O" }, easy: { emoji: "E" } })?.emoji).toBe("E");
    expect(readFrontmatterMetadataBlock({ easy: { emoji: "E" }, "player-one": { emoji: "P" } })?.emoji).toBe("P");
    expect(readFrontmatterMetadataBlock({ clawdbot: { emoji: "C" } })).toBeUndefined();
  });
});

describe("the hook reader shares the key", () => {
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

  it("reads a hook's block", () => {
    const meta = resolveHookMetadata(parseHookFrontmatter(hook(FRONTMATTER_METADATA_KEY)));
    expect(`${meta?.emoji} ${meta?.events?.join(",")}`).toBe("💾 command:new");
  });
});

describe("the build script that writes the bundled index", () => {
  const source = fs.readFileSync(
    fileURLToPath(new URL("../../scripts/build-skills-index.mjs", import.meta.url)),
    "utf8",
  );

  it("reads the key through this module rather than copying it", () => {
    // It runs under tsx and imports the reader, so the canon reaches it with no
    // copy to keep in step -- which is what #697 was about.
    expect(source).toMatch(/from\s+"\.\.\/src\/agents\/skills\/frontmatter\.js"/);
    expect(source).not.toMatch(/const\s+FRONTMATTER_METADATA_KEY\s*=/);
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
});
