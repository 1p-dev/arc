/**
 * Every skill we SHIP carries the Easy metadata key.
 *
 * `skills_load` returns the whole SKILL.md, front matter included, so this key
 * is in the model's view of itself on every load. The readers accept the legacy
 * `openclaw:` for good, which is what keeps a custom or imported skill working;
 * this guard is about the files that are ours, where the alias is a fallback we
 * never want to be using.
 *
 * It walks the source tree rather than a resolved install directory on purpose:
 * the subject is what we commit.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FRONTMATTER_METADATA_KEY, LEGACY_FRONTMATTER_METADATA_KEYS } from "../../canon/frontmatter-metadata-key.js";
import { parseFrontmatter } from "./frontmatter.js";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));

const SHIPPED_TREES = ["skills", "skill-data", "skills-agent", "templates"];

/**
 * Files allowed to still carry a legacy key. Named one by one, with the reason,
 * because an unexplained exception is how a sweep quietly stops covering things.
 * Shrinking this list keeps the suite green; growing it needs a line here.
 */
const ALLOWED_LEGACY = new Map<string, string>([
  ["skills/phone-lines/SKILL.md", "owned by the telephony session; left out of this sweep by agreement"],
]);

/**
 * Keys older than the fork that NO reader has ever accepted, so the block they
 * head has always been inert. Renaming one is a behaviour change (jina-reader
 * would newly gate itself on `curl` and `jq`), not a rename, so it is recorded
 * rather than swept.
 */
const INERT_PRE_FORK_KEYS = new Map<string, string>([
  ["skills/jina-reader/SKILL.md", "clawdbot: emoji and a requires.bins gate, inert since it shipped"],
]);

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name === "SKILL.md") out.push(full);
  }
  return out;
}

/**
 * The block keys in a file's `metadata:` value, read off the RAW text.
 *
 * Not through a parse: ten shipped files have front matter that is not valid
 * YAML (an unquoted `description` containing `": "`), so their metadata value
 * comes back as raw text and every structured read of it answers nothing. A
 * guard that parsed would silently stop covering exactly the files where a
 * stale key is hardest to notice.
 */
function metadataKeys(content: string): string[] {
  const raw = parseFrontmatter(content).metadata;
  if (!raw) return [];
  return [...raw.matchAll(/(?:^|[\s{,])(["']?)([A-Za-z][\w-]*)\1\s*:/g)].map((match) => match[2]);
}

const files = SHIPPED_TREES.flatMap((tree) =>
  walk(path.join(ASSETS, tree)).map((full) => ({
    rel: path.relative(ASSETS, full).split(path.sep).join("/"),
    content: fs.readFileSync(full, "utf8"),
  })),
);

describe("the metadata key in the skills we ship", () => {
  it("finds the shipped trees at all", () => {
    // The control. A walk aimed one directory off returns a clean, convincing
    // zero and every case below then passes vacuously.
    expect(files.length).toBeGreaterThan(900);
    for (const tree of SHIPPED_TREES) {
      expect(`${tree}: ${files.some((f) => f.rel.startsWith(`${tree}/`))}`).toBe(`${tree}: true`);
    }
  });

  it("uses the Easy key everywhere, bar the exceptions named above", () => {
    const legacy: string[] = [];
    for (const file of files) {
      const keys = metadataKeys(file.content);
      for (const key of LEGACY_FRONTMATTER_METADATA_KEYS) {
        if (keys.includes(key) && !ALLOWED_LEGACY.has(file.rel)) legacy.push(`${file.rel} (${key})`);
      }
    }
    expect(legacy).toEqual([]);
  });

  it("does not carry a pre-fork key beyond the ones recorded", () => {
    const known = new Set([FRONTMATTER_METADATA_KEY, ...LEGACY_FRONTMATTER_METADATA_KEYS]);
    const unread: string[] = [];
    for (const file of files) {
      const keys = metadataKeys(file.content);
      // A block key nobody reads, in a file we ship: the block is dead weight
      // the model still sees. Fields that are plainly not a vendor block
      // (refero-styles' `source` / `argument-hint`) are scalars, not objects.
      const vendorish = keys.filter((k) => !known.has(k) && /claw|easy|openclaw/i.test(k));
      if (vendorish.length > 0 && !INERT_PRE_FORK_KEYS.has(file.rel)) {
        unread.push(`${file.rel} (${vendorish.join(", ")})`);
      }
    }
    expect(unread).toEqual([]);
  });

  it("counts what actually carries a block, so a broken parse cannot pass", () => {
    const withEasy = files.filter((f) => metadataKeys(f.content).includes(FRONTMATTER_METADATA_KEY));
    expect(withEasy.length).toBeGreaterThan(900);
  });
});
