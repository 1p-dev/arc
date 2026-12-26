/**
 * Every shipped skill's INDEX emoji is its RUNTIME emoji.
 *
 * There were two readers. `runtime/scripts/build-skills-index.mjs` wrote the
 * `skills-index.json` rows the boot fast path serves for every bundled skill,
 * and `agents/skills/sync.ts` parsed the same files again for the skills that
 * are not bundled; both went through a regex that understood one spelling of
 * `metadata:` and, failing that, matched a QUOTED `"emoji"` key. 107 of 407
 * shipped skills had an emoji in the index; 387 have one in the file (#697).
 *
 * The repair is that there is one reader, `resolveSkillEmoji`. This guard is
 * what keeps it one: the index side calls it, the runtime side is spelled out
 * from the primitives an ordinary skill entry goes through
 * (`agents/skills/workspace.ts` -> `resolvePlayerOneMetadata` ->
 * `resolveEmojiAndHomepage`), so a change to the shared function's precedence
 * or its key handling shows up here, and a second reader re-appearing in the
 * build script shows up in the source case below.
 *
 * It walks the source tree the way the build script enumerates it -- immediate
 * subdirectories of the three indexed trees -- rather than a resolved install
 * or the gitignored `skills-index.json`, because the subject is what we ship.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveEmojiAndHomepage } from "../../shared/entry-metadata.js";
import { parseFrontmatter, resolvePlayerOneMetadata, resolveSkillEmoji } from "./frontmatter.js";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));
const BUILD_SCRIPT = fileURLToPath(new URL("../../../scripts/build-skills-index.mjs", import.meta.url));

/** The roles `build-skills-index.mjs` walks under `skills-agent/`. */
const ROLES = ["main", "worker", "coordinator", "sandbox"];

type Shipped = { rel: string; content: string };

/** Immediate subdirectories holding a SKILL.md, which is what the index carries a row for. */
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
    // The catalogue is generated at sync time and never indexed.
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

/** The emoji an ordinary skill entry resolves to, written out rather than delegated. */
function runtimeEmoji(content: string): string | undefined {
  const frontmatter = parseFrontmatter(content);
  return resolveEmojiAndHomepage({ metadata: resolvePlayerOneMetadata(frontmatter), frontmatter }).emoji;
}

/**
 * The reader as it stood before #697, kept so this guard can prove it catches
 * the thing it exists for. A census that finds nothing needs a deliberate
 * positive it must catch, or a walk aimed one directory off passes it clean.
 */
function readerBefore697(content: string): string | undefined {
  const normalised = content.replace(/\r\n/g, "\n");
  const block = normalised.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!block) {
    return undefined;
  }
  const scalar = (name: string): string | undefined =>
    block.match(new RegExp(`^${name}:\\s*"([^"\\n]*)"`, "m"))?.[1]?.trim() ??
    block.match(new RegExp(`^${name}:\\s*'([^'\\n]*)'`, "m"))?.[1]?.trim() ??
    block.match(new RegExp(`^${name}:\\s*(.+)`, "m"))?.[1]?.trim();
  const top = scalar("emoji");
  if (top) {
    return top;
  }
  const raw = scalar("metadata");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, { emoji?: string } | undefined>;
      const found = parsed?.["player-one"]?.emoji;
      if (found) {
        return found;
      }
    } catch {
      /* multi-line or JSON5 metadata -- the fallback below is what it fell to */
    }
  }
  return block.match(/"emoji"\s*:\s*"([^"]+)"/)?.[1];
}

describe("the emoji of every skill we ship", () => {
  it("finds the indexed trees at all", () => {
    // The control. A walk aimed one directory off returns a clean, convincing
    // zero and every case below then passes vacuously.
    expect(files.length).toBeGreaterThan(400);
    for (const tree of ["skills/", "skill-data/", "skills-agent/main/"]) {
      expect(`${tree}: ${files.some((f) => f.rel.startsWith(tree))}`).toBe(`${tree}: true`);
    }
  });

  it("reaches the index exactly as the runtime reads it", () => {
    const drift = files
      .map((file) => ({ rel: file.rel, index: resolveSkillEmoji(file.content), runtime: runtimeEmoji(file.content) }))
      .filter((entry) => entry.index !== entry.runtime)
      .map((entry) => `${entry.rel}: index ${entry.index} vs runtime ${entry.runtime}`);
    expect(drift).toEqual([]);
  });

  it("catches the defect it exists for: the reader before #697 disagrees, in bulk and by name", () => {
    // The second control. Without it, a guard that had stopped reading the
    // files would report the same clean list as one that is working.
    const missed = files.filter((file) => readerBefore697(file.content) !== runtimeEmoji(file.content));
    expect(missed.length).toBeGreaterThan(250);

    // Named, so the count alone is never the whole claim: a nested block in a
    // universal skill, one in a role skill, and a top-level YAML escape the old
    // reader handed on as its backslashes.
    const named = ["skills/academic-deep-research", "skills-agent/main/forge", "skill-data/skill-learning"];
    for (const rel of named) {
      const file = files.find((f) => f.rel === rel);
      expect(`${rel} present: ${Boolean(file)}`).toBe(`${rel} present: true`);
      expect(`${rel}: ${readerBefore697(file!.content) === runtimeEmoji(file!.content)}`).toBe(`${rel}: false`);
    }

    // The control the other way. Both JSON spellings carry a QUOTED `"emoji"`
    // key, which is what the old reader's last-resort regex matched on, so
    // these were never the broken ones and must still agree.
    for (const rel of ["skills/context7", "skills/1password"]) {
      const file = files.find((f) => f.rel === rel);
      expect(`${rel}: ${readerBefore697(file!.content)}`).toBe(`${rel}: ${runtimeEmoji(file!.content)}`);
    }
  });

  it("counts what it read, so an empty answer everywhere cannot pass quietly", () => {
    const withEmoji = files.filter((file) => resolveSkillEmoji(file.content));
    expect(withEmoji.length).toBeGreaterThan(380);
    // A file whose block is not ours at all: `skills/jina-reader` carries a
    // pre-fork `clawdbot:` key that no reader has ever accepted, recorded in
    // `shipped-metadata-key.test.ts` along with why renaming it is a behaviour
    // change. Neither side reads it, which is the agreement this guard wants.
    const jina = files.find((f) => f.rel === "skills/jina-reader");
    expect(`jina-reader: ${resolveSkillEmoji(jina!.content)} / ${runtimeEmoji(jina!.content)}`).toBe(
      "jina-reader: undefined / undefined",
    );
  });
});

describe("the build script that writes the index rows", () => {
  const source = fs.readFileSync(BUILD_SCRIPT, "utf8");

  it("takes the reader from the runtime instead of carrying one", () => {
    expect(source).toMatch(
      /import\s*\{[^}]*\bresolveSkillEmoji\b[^}]*\}\s*from\s*"[^"]*agents\/skills\/frontmatter\.js"/,
    );
  });

  it("holds no emoji reader of its own", () => {
    // The two shapes the old one was built from. Either coming back means a
    // second reader is live again, whatever the census above says today.
    expect(source).not.toMatch(/"emoji"\s*\\s\*:/);
    expect(source).not.toMatch(/\?\.\[key\]\?\.emoji/);
    expect(source.match(/\bemoji\b/g)?.length ?? 0).toBeLessThan(4);
  });
});
