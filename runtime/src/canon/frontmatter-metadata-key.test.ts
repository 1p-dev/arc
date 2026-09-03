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
import { parseFrontmatter as parseSkillFrontmatter, resolveEasyMetadata } from "../agents/skills/frontmatter.js";
import {
  resolveEasyMetadata as resolveHookMetadata,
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
  it("emits Easy and accepts the legacy spelling, in that order", () => {
    expect(FRONTMATTER_METADATA_KEY).toBe("easy");
    expect([...LEGACY_FRONTMATTER_METADATA_KEYS]).toEqual(["openclaw"]);
    expect([...FRONTMATTER_METADATA_KEYS]).toEqual(["easy", "openclaw"]);
  });

  it("prefers the Easy block when a file carries both, and answers for neither", () => {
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
      const meta = resolveEasyMetadata(parseSkillFrontmatter(nested(key)));
      expect(`${key}: ${meta?.emoji} ${meta?.always}`).toBe(`${key}: 🔍 true`);
    });

    it(`reads an inline {"${key}": ...} block`, () => {
      const meta = resolveEasyMetadata(parseSkillFrontmatter(inline(key)));
      expect(`${key}: ${meta?.emoji} ${meta?.always}`).toBe(`${key}: ⚖️ true`);
    });
  }

  it("control: a block under some other key is not ours to read", () => {
    expect(resolveEasyMetadata(parseSkillFrontmatter(nested("someoneelse")))).toBeUndefined();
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

describe("the build script's source-pinned copy", () => {
  it("lists the same keys in the same order as the canon", () => {
    // build-skills-index.mjs runs before any TypeScript exists and cannot
    // import this module. Matched loosely enough to survive a reformat, but it
    // still asserts the names and their order.
    const source = fs.readFileSync(
      fileURLToPath(new URL("../../scripts/build-skills-index.mjs", import.meta.url)),
      "utf8",
    );
    const match = source.match(/const\s+FRONTMATTER_METADATA_KEYS\s*=\s*\[([^\]]*)\]/);
    expect(match).not.toBeNull();
    const copied = [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(copied).toEqual([...FRONTMATTER_METADATA_KEYS]);
  });
});
