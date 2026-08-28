import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * One runner writes migration markers. This test is what keeps that true.
 *
 * Before `src/migrations/` existed, markers lived in four homes and any file
 * could add a fifth. The list below pins every writer as of 2026-08-28, each
 * with the reason it is not the runner. It can only shrink: a file that starts
 * writing a marker fails this test, and an entry that stops writing one fails it
 * too, so the deletion of a migration has to remove its line rather than leave
 * the list describing a world that has moved on.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const SOURCE_ROOTS = ["easyclaw/src", "plugin/src"];
const RUNNER = "easyclaw/src/migrations/index.ts";

/** Writes to `easy_meta`, the one table the runner keeps its markers in. */
const EASY_META_WRITE =
  /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+easy_meta\b/i;
/**
 * Writes to a bare `meta` table: the orchestration store's marker home, which is
 * the second of the four. `\bmeta` cannot match inside `easy_meta`, so the two
 * checks stay disjoint.
 */
const META_WRITE = /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+meta\s*[({]/i;
/** Builds a path inside the state directory's `migrations` folder: the third. */
const MARKER_FILE = /statePath\(\s*"migrations"|["'`]migrations["'`]\s*,\s*[A-Za-z_"'`]/;

type Check = "easy_meta" | "meta" | "marker-file";

const CHECKS: { id: Check; pattern: RegExp; hint: string }[] = [
  { id: "easy_meta", pattern: EASY_META_WRITE, hint: "easy_meta" },
  { id: "meta", pattern: META_WRITE, hint: "meta" },
  { id: "marker-file", pattern: MARKER_FILE, hint: "migrations" },
];

/**
 * Path -> why this file writes a marker and is not the runner. Adding a line
 * here is a decision someone takes on purpose; that is the whole mechanism.
 */
const ALLOWLIST: Record<string, string> = {
  "easyclaw/src/easy-db/schema.ts":
    "the migrator that owns easy_meta: stamps schema_version and hands the engram schedule reset to the store. Schema-version bookkeeping, not a one-time migration marker.",
  "easyclaw/src/gateway/chat-history-index.ts":
    "orphan-sweep cursor. A resumable position for a recurring sweep, not a one-time marker; losing it repeats one slice.",
  "easyclaw/src/gateway/compaction-reports-store.ts":
    "report-repair sweep cursor, the same recurring shape as the orphan sweep above.",
  "easyclaw/src/context-sources/store.ts":
    "one-time legacy Fold-sources import marker. Pre-dates this runner; R2 section 4 retires it.",
  "easyclaw/src/engram/store.ts":
    "engram_settings_import_v1, a one-time import marker in easy_meta that pre-dates this runner. The engram_schedule_defaults_v25 handoff that used to be named here was deleted on 2026-08-29; the plugin's similarly-named engram_quieter_schedule_v1 lives in db.ts and belongs to chunk 02.",
  "easyclaw/src/memory/manager-sync-ops.ts":
    "the memory-index database, not the orchestration store. Its meta table holds one index-metadata blob under a single key and marks no migration.",
  "easyclaw/src/easy-db/orchestration-store.ts":
    "the orchestration store's store_version stamp (#576): what the store as a whole IS and which build last had it, written on every open. A format gate, not a migration marker.",
  "easyclaw/src/easy-db/orchestration-schema.ts":
    "the orchestration store's one migrator: its flowdown_schema_version stamp, the agent_tags_seeded fresh-install seed, the sync_baselines_authoritative forensic stamp, plus the json_imported, sync_baselines_backfill_v1, title_source_backfill_v1, title_provenance_placeholder_fix and engram_quieter_schedule_v1 markers that chunk 02 deletes in its own commit.",
  "plugin/src/db.ts":
    "the plugin copy of the orchestration migrator, deleted by chunk 02 in the commit that repoints its consumers to easy-db/orchestration-schema.ts.",
  "plugin/src/skills-sync.ts":
    "a custom-skills cache and a skills-synced hash kept under the state directory's migrations folder. Neither is a migration marker: the two that were (migration-of-custom-skills.done, forge-skills-workspace-sweep.done) were deleted on 2026-08-29. The folder is a poor home for a cache and a hash, but moving them is a state-path change, not this runner's business.",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function detect(source: string): Check[] {
  // SQL is written across several lines in this tree, so match on a
  // whitespace-collapsed copy rather than line by line.
  const collapsed = source.replace(/\s+/g, " ");
  return CHECKS.filter((check) => source.includes(check.hint) && check.pattern.test(collapsed)).map(
    (check) => check.id,
  );
}

function scanTree(): Map<string, Check[]> {
  const writers = new Map<string, Check[]>();
  for (const root of SOURCE_ROOTS) {
    for (const file of walk(path.join(repoRoot, root))) {
      const found = detect(fs.readFileSync(file, "utf8"));
      if (found.length > 0) {
        writers.set(path.relative(repoRoot, file).split(path.sep).join("/"), found);
      }
    }
  }
  return writers;
}

describe("the marker-writer detector", () => {
  // A detector that can only return nothing would pass every assertion below
  // while proving nothing, so prove it bites before trusting what it says.
  it("finds each of the three marker homes in a fabricated writer", () => {
    expect(detect('db.prepare("INSERT INTO easy_meta (key, value) VALUES (?, ?)")')).toContain(
      "easy_meta",
    );
    expect(detect('db.prepare("UPDATE easy_meta SET value = ? WHERE key = ?")')).toContain(
      "easy_meta",
    );
    expect(
      detect("db.prepare(`INSERT OR REPLACE INTO meta (key, value)\n  VALUES (?, ?)`)"),
    ).toContain("meta");
    expect(detect('const marker = statePath("migrations", "something-v1.done");')).toContain(
      "marker-file",
    );
  });

  it("does not report a reader, or an easy_meta write as a bare meta write", () => {
    expect(detect('db.prepare("SELECT value FROM easy_meta WHERE key = ?")')).toEqual([]);
    expect(detect('db.prepare("INSERT INTO easy_meta (key, value) VALUES (?, ?)")')).not.toContain(
      "meta",
    );
  });
});

describe("only the migrations runner writes a migration marker", () => {
  const writers = scanTree();

  it("recognizes the runner itself as the one permitted easy_meta writer", () => {
    // If this fails the runner has stopped writing markers, and every other
    // assertion in this file has quietly become vacuous.
    expect(writers.get(RUNNER)).toContain("easy_meta");
  });

  it("finds no marker writer outside the runner and the allowlist", () => {
    const unexpected = [...writers.keys()].filter(
      (file) => file !== RUNNER && !(file in ALLOWLIST),
    );
    expect(
      unexpected,
      `These files write a migration marker outside easyclaw/src/migrations/. A new one-time migration belongs in that directory, registered in registry.ts, with its marker written by the runner in the same transaction as its last step. See easyclaw/src/migrations/README.md.\n${unexpected
        .map((file) => `  ${file} (${writers.get(file)?.join(", ")})`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("carries no stale allowlist entry", () => {
    const stale = Object.keys(ALLOWLIST).filter((file) => !writers.has(file));
    expect(
      stale,
      `These allowlisted files no longer write a marker. Remove their lines: the list has to describe today's tree, or it stops being evidence of anything.\n${stale
        .map((file) => `  ${file}`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("gives every allowlisted writer a reason", () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(reason.length, `${file} needs a real reason, not a placeholder`).toBeGreaterThan(40);
    }
  });
});
