import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

/**
 * A LIVE root must be there. If `runtime/src` ever moved, a scan that quietly
 * found nothing would leave every assertion in this file vacuous, so a missing
 * live root throws rather than reading as a clean tree.
 */
const LIVE_ROOTS = ["runtime/src"];
/**
 * A RETIRED root is one the migration emptied. `plugin/src` is the only one:
 * the plugin ships content now, `git ls-files plugin/src` returns nothing, and
 * a clean checkout has no such directory at all. For a root that no longer
 * exists, absence is the strongest pass this guard can get -- there is nowhere
 * left for an offender to hide -- so absent and present-but-empty are the same
 * answer, zero writers, and neither is an error. It stays on the list because
 * the answer has to keep being zero: a file written back into `plugin/src`
 * would be scanned like any other.
 */
const RETIRED_ROOTS = ["plugin/src"];
const RUNNER = "runtime/src/migrations/index.ts";

/** Writes to `player_one_meta`, the one table the runner keeps its markers in. */
const PLAYER_ONE_META_WRITE = /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+player_one_meta\b/i;
/**
 * Writes to a bare `meta` table: the orchestration store's marker home, which is
 * the second of the four. `\bmeta` cannot match inside `player_one_meta`, so the two
 * checks stay disjoint.
 */
const META_WRITE = /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+meta\s*[({]/i;
/** Builds a path inside the state directory's `migrations` folder: the third. */
const MARKER_FILE = /statePath\(\s*"migrations"|["'`]migrations["'`]\s*,\s*[A-Za-z_"'`]/;

type Check = "player_one_meta" | "meta" | "marker-file";

const CHECKS: { id: Check; pattern: RegExp; hint: string }[] = [
  { id: "player_one_meta", pattern: PLAYER_ONE_META_WRITE, hint: "player_one_meta" },
  { id: "meta", pattern: META_WRITE, hint: "meta" },
  { id: "marker-file", pattern: MARKER_FILE, hint: "migrations" },
];

/**
 * Path -> why this file writes a marker and is not the runner. Adding a line
 * here is a decision someone takes on purpose; that is the whole mechanism.
 */
const ALLOWLIST: Record<string, string> = {
  "runtime/src/sessions/session-lineage-backfill.ts":
    "helper-chat lineage sweep: a resumable cursor plus a done marker for a projection refill that a reindex re-arms. Rebuildable, not a one-time migration.",
  "runtime/src/sidebar/operator-participation-backfill.ts":
    "sidebar My chats participation sweep (T-1212): a resumable cursor plus a done marker for a rebuildable projection refill of session_operator_last, same shape as session-lineage-backfill.ts, not a one-time migration.",
  "runtime/src/sidebar/last-reply-fill.ts":
    "chat list last-reply fill: a resumable cursor plus a done marker for a projection of the transcripts that can be rebuilt, same shape as operator-participation-backfill.ts, not a one-time migration.",
  "runtime/src/sidebar/operator-participation.ts":
    "live primary-owner identity binding (session_operator_last_primary_owner_id) recorded once when the seed user or sole admin claims __owner__ fallback rows; runtime identity state, not a one-time migration marker.",
  "runtime/src/player-one-db/schema.ts":
    "the migrator that owns player_one_meta: stamps schema_version and hands the engram schedule reset to the store. Schema-version bookkeeping, not a one-time migration marker. It also renames an older build's easy_migration:<id> markers to the runner's prefix once, when the file is first opened (operator ruling 45); it moves markers the runner wrote and never writes a new one.",
  "runtime/src/gateway/chat-history-index.ts":
    "orphan-sweep cursor. A resumable position for a recurring sweep, not a one-time marker; losing it repeats one slice.",
  "runtime/src/gateway/compaction-reports-store.ts":
    "report-repair sweep cursor, the same recurring shape as the orphan sweep above.",
  "runtime/src/gateway/inherited-operator-pool-proof.ts":
    "per-chat, per-pool notification dedupe claims (pool-kept:* and pool-moved:* for chat and inbox notices), written only after a notice is delivered on a paying turn; live runtime notification state, not a one-time migration marker.",
  "runtime/src/gateway/limit-resets/attempts.ts":
    "per-account uses of a provider's limit reset whose outcome isn't known yet (limit-reset-attempt:*), written before the call and removed on a clear answer, and the last use (limit-reset-used:*); live runtime state, not a one-time migration marker.",
  "runtime/src/context-sources/store.ts":
    "one-time legacy Fold-sources import marker. Pre-dates this runner; R2 section 4 retires it.",
  "runtime/src/engram/store.ts":
    "engram_settings_import_v1, a one-time import marker in player_one_meta that pre-dates this runner. The engram_schedule_defaults_v25 handoff that used to be named here was deleted on 2026-08-29; the plugin's similarly-named engram_quieter_schedule_v1 lives in db.ts and belongs to chunk 02.",
  "runtime/src/player-one-db/orchestration-store.ts":
    "the orchestration store's store_version stamp (#576): what the store as a whole IS and which build last had it, written on every open. A format gate, not a migration marker.",
  "runtime/src/player-one-db/orchestration-schema.ts":
    "the orchestration store's one migrator: its flowdown_schema_version stamp, the agent_tags_seeded fresh-install seed (a durable seeded flag so a deleted tag stays deleted, not a migration) and the sync_baselines_authoritative forensic stamp. Its one-time marker migrations were retired on 2026-08-29 at fleet floor v0.3.171.",
  "runtime/src/agents/routing/pool-fence-seen.ts":
    "routing.poolFenceSeen live payer-fence latch (with lost), recomputed on write and kept outside routing.db; not a one-time migration.",
  "runtime/src/sharing/operator-join.ts":
    "the operator's own join of a share (share_operator_join:<share>), kept from the ask until the one turn that follows it, and dropped when it is used or the share is over; live per-share state, not a migration marker.",
  "runtime/src/channels/operator/registry.ts":
    "24-hour cooldown stamps for show-once Inbox notices (notice_cooldown:*), written when a notice is read, opened or dismissed; live runtime notification state, not a one-time migration marker.",
  "runtime/src/updates/inbox-entries.ts":
    "highest announced Arc version and model list revision marks for self-hosted update Inbox notices (updates_inbox_announced_arc_version, updates_inbox_announced_models_revision), written after posting a notice; live runtime notification state, not a one-time migration marker.",
  "runtime/src/agents/skills/sync.ts":
    "a custom-skills cache kept under the state directory's migrations folder. It is not a migration marker: the two that were (migration-of-custom-skills.done, forge-skills-workspace-sweep.done) were deleted on 2026-08-29. The folder is a poor home for a cache, but moving it is a state-path change, not this runner's business. The skills-synced hash that used to sit beside it was replaced by the installed-skills manifest in the config home (2026-09-28). Keyed at plugin/src/skills-sync.ts until the sync engine moved into the gateway on 2026-08-29.",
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

/**
 * Only a RETIRED root may be missing, and only at the root: a directory that
 * disappears deeper in the walk is a race or a broken checkout, and still
 * throws.
 */
function walkRoot(dir: string, retired: boolean): string[] {
  if (retired && !fs.existsSync(dir)) {
    return [];
  }
  return walk(dir);
}

function detect(source: string): Check[] {
  // SQL is written across several lines in this tree, so match on a
  // whitespace-collapsed copy rather than line by line.
  const collapsed = source.replace(/\s+/g, " ");
  return CHECKS.filter((check) => source.includes(check.hint) && check.pattern.test(collapsed)).map(
    (check) => check.id,
  );
}

type Roots = { live: string[]; retired: string[] };

const REPO_ROOTS: Roots = { live: LIVE_ROOTS, retired: RETIRED_ROOTS };

/**
 * Parameterised over its base and its roots so the controls below can drive the
 * real scan against a fixture rather than a re-implementation of it.
 */
function scanTree(base: string = repoRoot, roots: Roots = REPO_ROOTS): Map<string, Check[]> {
  const writers = new Map<string, Check[]>();
  const files = [
    ...roots.live.flatMap((root) => walkRoot(path.join(base, root), false)),
    ...roots.retired.flatMap((root) => walkRoot(path.join(base, root), true)),
  ];
  for (const file of files) {
    const found = detect(fs.readFileSync(file, "utf8"));
    if (found.length > 0) {
      writers.set(path.relative(base, file).split(path.sep).join("/"), found);
    }
  }
  return writers;
}

describe("the marker-writer detector", () => {
  // A detector that can only return nothing would pass every assertion below
  // while proving nothing, so prove it bites before trusting what it says.
  it("finds each of the three marker homes in a fabricated writer", () => {
    expect(detect('db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")')).toContain("player_one_meta");
    expect(detect('db.prepare("UPDATE player_one_meta SET value = ? WHERE key = ?")')).toContain("player_one_meta");
    expect(detect("db.prepare(`INSERT OR REPLACE INTO meta (key, value)\n  VALUES (?, ?)`)")).toContain("meta");
    expect(detect('const marker = statePath("migrations", "something-v1.done");')).toContain("marker-file");
  });

  it("does not report a reader, or an player_one_meta write as a bare meta write", () => {
    expect(detect('db.prepare("SELECT value FROM player_one_meta WHERE key = ?")')).toEqual([]);
    expect(detect('db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")')).not.toContain("meta");
  });
});

/**
 * The controls that make "found nothing in `plugin/src`" evidence of anything.
 *
 * A retired root reports zero two ways that look identical from here: it is
 * gone (a clean checkout, where the bare walk used to throw `ENOENT: scandir
 * .../plugin/src` and take this whole file down with it) or it is an empty
 * husk left on a working box, which scans cleanly to zero. Both are the same
 * answer, and both are also the shape of a scanner that never looked -- so the
 * pass is only worth having beside a control, on the same fixture base, that
 * the scanner still fires on a writer that IS there.
 */
describe("the scan over a retired root", () => {
  let fixture: string;

  beforeAll(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), "marker-writers-"));
    fs.mkdirSync(path.join(fixture, "present", "nested"), { recursive: true });
    // An emptied root, the husk shape: directories, no files.
    fs.mkdirSync(path.join(fixture, "emptied", "husk"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, "present", "nested", "fabricated-migration.ts"),
      'db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run("fixture_v1", "1");\n',
      "utf8",
    );
  });

  afterAll(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  it("still reports an offender that is present", () => {
    expect([...scanTree(fixture, { live: [], retired: ["present"] })]).toEqual([
      ["present/nested/fabricated-migration.ts", ["player_one_meta"]],
    ]);
  });

  it("reports zero for a root that is absent, and for one emptied to a husk", () => {
    expect([...scanTree(fixture, { live: [], retired: ["absent"] }).keys()]).toEqual([]);
    expect([...scanTree(fixture, { live: [], retired: ["emptied"] }).keys()]).toEqual([]);
  });

  it("does not extend that tolerance to a live root", () => {
    // Pass-by-absence is a decision about `plugin/src`, not a habit. A live
    // root that vanished would disarm this guard silently, so it throws.
    expect(() => scanTree(fixture, { live: ["absent"], retired: [] })).toThrow(/ENOENT/);
  });
});

describe("only the migrations runner writes a migration marker", () => {
  const writers = scanTree();

  it("recognizes the runner itself as the one permitted player_one_meta writer", () => {
    // If this fails the runner has stopped writing markers, and every other
    // assertion in this file has quietly become vacuous.
    expect(writers.get(RUNNER)).toContain("player_one_meta");
  });

  it("finds no marker writer outside the runner and the allowlist", () => {
    const unexpected = [...writers.keys()].filter((file) => file !== RUNNER && !(file in ALLOWLIST));
    expect(
      unexpected,
      `These files write a migration marker outside runtime/src/migrations/. A new one-time migration belongs in that directory, registered in registry.ts, with its marker written by the runner in the same transaction as its last step. See runtime/src/migrations/README.md.\n${unexpected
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
