/**
 * The ten skills of #689, read through the loader that reads them in
 * production: their settings apply.
 *
 * Each one's front matter was not valid YAML (one unquoted scalar carrying
 * `": "`), so `parseFrontmatterBlock` fell back to the line reader, `metadata:`
 * came back as raw text, and `resolvePlayerOneMetadata` -- which JSON5-parses that
 * text -- answered `undefined` for every one of them. The repair quotes the one
 * scalar; nothing else in any of the ten changed.
 *
 * The chain pinned here is the one the `skills.status` RPC and `skills list`
 * walk: file bytes -> `parseFrontmatter` -> `resolvePlayerOneMetadata` ->
 * `resolveEmojiAndHomepage`, which is what puts the glyph on the wire
 * (`shared/entry-status.ts`). `resolveSkillEntryParts` in `skills/workspace.ts`
 * composes the first two exactly as written here.
 *
 * Seven of the ten carry no top-level `emoji:` at all, so the block was their
 * only source and they rendered as the CLI's `📦` default. Those are the cases
 * where the repair is visible; the other three had a top-level emoji the
 * resolver fell back to, so their glyph never moved.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveEmojiAndHomepage } from "../../shared/entry-metadata.js";
import { parseFrontmatter, resolvePlayerOneMetadata } from "./frontmatter.js";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));

type Expected = {
  /** `metadata.player-one.emoji`, the value the block has always declared. */
  emoji: string;
  /** `metadata.player-one.always`, or absent where the file declares none. */
  always?: boolean;
  /** Whether a top-level `emoji:` was standing in while the block was unread. */
  topLevelEmoji?: string;
};

// Written as codepoints, not glyphs: six of these blocks spell their emoji as a
// YAML `\U....` escape, and one of the ten carries a variation selector. A
// pasted glyph that differs by an invisible U+FE0F reads as identical in a diff
// and fails as a mystery.
const REPAIRED = new Map<string, Expected>([
  ["skills/admin-ui-pages/SKILL.md", { emoji: "\u{1F5C2}" }], // card index dividers
  ["skills/flow-router/SKILL.md", { emoji: "\u{1F500}", always: false, topLevelEmoji: "\u{1F500}" }], // shuffle
  ["skills/flowdown-invoke/SKILL.md", { emoji: "\u{25B6}\u{FE0F}", topLevelEmoji: "\u{25B6}\u{FE0F}" }], // play
  ["skill-data/heal-hosting/SKILL.md", { emoji: "\u{1F310}", always: false, topLevelEmoji: "\u{1F310}" }], // globe
  ["skill-data/heal-troubleshooting/SKILL.md", { emoji: "\u{1F527}", always: false }], // spanner
  ["skill-data/migrate-memory-systems/SKILL.md", { emoji: "\u{1F4E6}" }], // package
  ["skill-data/nano-tool-naming/SKILL.md", { emoji: "\u{1F516}", always: false }], // bookmark
  ["skill-data/reforge-agent/SKILL.md", { emoji: "\u{1F501}" }], // repeat
  ["skills-agent/main/forge/SKILL.md", { emoji: "\u{1F528}", always: false }], // hammer
  [
    "templates/packs/growth-hacker/skills/analytics-tracking-setup-pro/SKILL.md",
    { emoji: "\u{1F517}", always: false }, // link
  ],
]);

function read(rel: string): string {
  return fs.readFileSync(path.join(ASSETS, rel), "utf8");
}

describe("the ten repaired skills (#689)", () => {
  it("are all still where the issue said they were", () => {
    // The control: a path that has moved reads as a missing file, not as a
    // silently skipped case.
    for (const rel of REPAIRED.keys()) {
      expect(`${rel}: ${fs.existsSync(path.join(ASSETS, rel))}`).toBe(`${rel}: true`);
    }
    expect(REPAIRED.size).toBe(10);
  });

  it("resolve their Player One block through the real loader", () => {
    const unresolved = [...REPAIRED.keys()].filter((rel) => !resolvePlayerOneMetadata(parseFrontmatter(read(rel))));
    expect(unresolved).toEqual([]);
  });

  it("declare the emoji and always-load values they always meant to", () => {
    const actual: Record<string, string> = {};
    const wanted: Record<string, string> = {};
    for (const [rel, expected] of REPAIRED) {
      const metadata = resolvePlayerOneMetadata(parseFrontmatter(read(rel)));
      actual[rel] = `${metadata?.emoji} / always=${metadata?.always}`;
      wanted[rel] = `${expected.emoji} / always=${expected.always}`;
    }
    expect(actual).toEqual(wanted);
  });

  it("put that emoji on the wire, and for seven of them nothing else could have", () => {
    for (const [rel, expected] of REPAIRED) {
      const frontmatter = parseFrontmatter(read(rel));
      const metadata = resolvePlayerOneMetadata(frontmatter);
      // The status path's own call, verbatim (shared/entry-status.ts).
      const resolved = resolveEmojiAndHomepage({ metadata, frontmatter });
      expect(`${rel}: ${resolved.emoji}`).toBe(`${rel}: ${expected.emoji}`);

      // With the block unread, the fallback is the top-level `emoji:` -- absent
      // for seven of the ten, which is where the operator saw the difference.
      expect(`${rel}: ${frontmatter.emoji}`).toBe(`${rel}: ${expected.topLevelEmoji}`);
    }
    expect([...REPAIRED.values()].filter((e) => !e.topLevelEmoji)).toHaveLength(7);
  });
});
