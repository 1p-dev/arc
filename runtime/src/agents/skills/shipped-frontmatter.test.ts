/**
 * The front matter of every skill we SHIP is front matter the reader can read.
 *
 * `parseFrontmatterBlock` never throws. A block that is not valid YAML falls
 * through to the line reader, which hands every value back as raw text, so a
 * caller asking for a scalar still gets one and nothing anywhere looks wrong --
 * but `metadata:` then arrives as `player-one:\n    emoji: "..."` instead of an
 * object, JSON5 refuses it, and every setting inside it silently does not
 * apply. Ten shipped skills sat like that from the day they were written
 * (#689): `flow-router` and `forge` among them, their emoji never rendered.
 *
 * The defect is invisible to every other check, which is why this guard exists
 * and why it reads through the runtime's own reader rather than a YAML parse of
 * its own: a second parser with its own options would agree with the files and
 * disagree with the loader, which is the failure it is here to catch.
 *
 * It walks the source tree rather than a resolved install directory, for the
 * same reason `shipped-metadata-key.test.ts` does: the subject is what we ship.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { diagnoseFrontmatterBlock } from "../../markdown/frontmatter.js";
import { resolvePlayerOneManifestBlock } from "../../shared/frontmatter.js";
import { parseFrontmatter, resolvePlayerOneMetadata } from "./frontmatter.js";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));

const SHIPPED_TREES = ["skills", "skill-data", "skills-agent", "templates"];

/**
 * Files whose `metadata:` block is not ours at all. Named one by one, with the
 * reason, because an unexplained exception is how a sweep quietly stops
 * covering things. Both are already recorded in `shipped-metadata-key.test.ts`.
 */
const METADATA_BLOCK_NOT_OURS = new Map<string, string>([
  ["skills/jina-reader/SKILL.md", "a pre-fork clawdbot block, inert since it shipped"],
  ["skills/refero-styles/SKILL.md", "`source` and `argument-hint` scalars, not a vendor block"],
]);

/**
 * Keys inside our own block that no reader reads, so writing one does nothing.
 * They shipped that way and removing them is a separate change; the counts are
 * a ratchet, so the list can shrink and cannot grow without a line here.
 */
const INERT_METADATA_KEYS = new Map<string, { reason: string; files: number }>([
  ["category", { reason: "the gws-* family groups itself; nothing reads it", files: 41 }],
  ["cliHelp", { reason: "gws-* help text; no reader anywhere in the repo", files: 40 }],
]);

/**
 * The field names `resolvePlayerOneMetadata` actually reads, taken FROM it rather
 * than listed by hand: it returns one property per field it looks at, so an
 * empty block gives the surface. A field added to the resolver widens this on
 * its own, which a hand-written list would not.
 */
const READ_METADATA_KEYS = new Set(
  Object.keys(
    resolvePlayerOneMetadata(parseFrontmatter('---\nname: probe\nmetadata: {"player-one": {}}\n---\n')) ?? {},
  ),
);

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(full);
    }
  }
  return out;
}

const files = SHIPPED_TREES.flatMap((tree) =>
  walk(path.join(ASSETS, tree)).map((full) => ({
    rel: path.relative(ASSETS, full).split(path.sep).join("/"),
    content: fs.readFileSync(full, "utf8"),
  })),
);

/** The exact shape of #689: a description carrying `": "` with nothing quoting it. */
const DEFECTIVE = `---
name: probe
description: Route requests to the right workflow: author, compile, run.
metadata:
  player-one:
    emoji: "🔀"
    always: true
---

Body.
`;

/** The same file with the one line quoted, which is the whole of the repair. */
const REPAIRED = `---
name: probe
description: "Route requests to the right workflow: author, compile, run."
metadata:
  player-one:
    emoji: "🔀"
    always: true
---

Body.
`;

describe("the front matter of the skills we ship", () => {
  it("finds the shipped trees at all", () => {
    // The control. A walk aimed one directory off returns a clean, convincing
    // zero and every case below then passes vacuously.
    expect(files.length).toBeGreaterThan(900);
    for (const tree of SHIPPED_TREES) {
      expect(`${tree}: ${files.some((f) => f.rel.startsWith(`${tree}/`))}`).toBe(`${tree}: true`);
    }
  });

  it("catches the defect it exists for, and passes the repair", () => {
    // The second control: without this, a guard that had stopped reading the
    // files would report the same clean list as one that is working.
    const broken = diagnoseFrontmatterBlock(DEFECTIVE);
    expect(broken.yamlError).toBeTruthy();
    expect(resolvePlayerOneMetadata(parseFrontmatter(DEFECTIVE))).toBeUndefined();

    const fixed = diagnoseFrontmatterBlock(REPAIRED);
    expect(fixed.yamlError).toBeUndefined();
    expect(resolvePlayerOneMetadata(parseFrontmatter(REPAIRED))).toMatchObject({ emoji: "🔀", always: true });
    // The repair changes the quoting and nothing else the reader can see.
    expect(fixed.frontmatter.description).toBe(broken.frontmatter.description);
  });

  it("parses as YAML, so nothing falls back to the line reader", () => {
    const failures = files
      .map((file) => ({ rel: file.rel, error: diagnoseFrontmatterBlock(file.content).yamlError }))
      .filter((entry) => entry.error)
      .map((entry) => `${entry.rel}: ${entry.error}`);
    expect(failures).toEqual([]);
  });

  it("writes no key the reader then drops for want of a value", () => {
    const dropped = files
      .map((file) => ({ rel: file.rel, keys: diagnoseFrontmatterBlock(file.content).droppedKeys }))
      .filter((entry) => entry.keys.length > 0)
      .map((entry) => `${entry.rel} (${entry.keys.join(", ")})`);
    expect(dropped).toEqual([]);
  });

  it("hands every `metadata:` block to the resolver as an object", () => {
    // The case #689 was: the key is there, the reader sees text, the resolver
    // sees nothing. A file with a block that does not resolve is a file whose
    // settings are not applying.
    const unresolved: string[] = [];
    for (const file of files) {
      const frontmatter = parseFrontmatter(file.content);
      if (frontmatter.metadata === undefined) {
        continue;
      }
      if (METADATA_BLOCK_NOT_OURS.has(file.rel)) {
        continue;
      }
      if (!resolvePlayerOneManifestBlock({ frontmatter })) {
        unresolved.push(file.rel);
      }
    }
    expect(unresolved).toEqual([]);
  });

  it("puts nothing in that block the resolver ignores, bar the inert keys recorded above", () => {
    const inertCounts = new Map<string, number>();
    const unread: string[] = [];
    for (const file of files) {
      const block = resolvePlayerOneManifestBlock({ frontmatter: parseFrontmatter(file.content) });
      if (!block) {
        continue;
      }
      for (const key of Object.keys(block)) {
        if (READ_METADATA_KEYS.has(key)) {
          continue;
        }
        if (INERT_METADATA_KEYS.has(key)) {
          inertCounts.set(key, (inertCounts.get(key) ?? 0) + 1);
          continue;
        }
        unread.push(`${file.rel} (${key})`);
      }
    }
    expect(unread).toEqual([]);

    // A ratchet, not a pin: the inert keys may be removed, never spread.
    for (const [key, recorded] of INERT_METADATA_KEYS) {
      expect(`${key}: ${(inertCounts.get(key) ?? 0) <= recorded.files}`).toBe(`${key}: true`);
    }
  });

  it("counts the blocks it read, so a broken read cannot pass quietly", () => {
    const resolved = files.filter((f) => resolvePlayerOneManifestBlock({ frontmatter: parseFrontmatter(f.content) }));
    expect(resolved.length).toBeGreaterThan(900);
    expect(READ_METADATA_KEYS.has("emoji")).toBe(true);
    expect(READ_METADATA_KEYS.has("always")).toBe(true);
  });
});
