/**
 * The judge-facing summary and the size of a skill reach the search index
 * through every route that builds a row, so the hydrated `context_search`
 * judge and selector read them for a bundled skill, a custom one, one a forge
 * installed and one in an agent's workspace alike.
 *
 * Driven through `ensureOrchestrationSkills` and `getSearchIndex()` as
 * `index-emoji.test.ts` is, because the routes parse independently and a pin on
 * one reader would pass while another stayed blind. A skill without a summary
 * keeps the description as its judged text; that fallback is the candidate
 * builders' (`context-search-candidates.test.ts`), so the row here simply
 * carries no summary.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneConfigHomePath, playerOneStatePath, resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import {
  clearWorkspaceSkillScanCache,
  discoverWorkspaceSkills,
  ensureOrchestrationSkills,
  getSearchIndex,
  resetSearchIndexForTest,
} from "./sync.js";

let home: string;
let bundle: string;
let previousHome: string | undefined;
let previousState: string | undefined;
const log = { info: () => {}, warn: () => {} };

const SUMMARY = "Wiring a Telegram bot to this instance; needed when the brief is about Telegram setup.";

/** A SKILL.md with our block carrying a summary, or with no summary at all. */
function skillFile(name: string, summary?: string): string {
  return [
    "---",
    `name: ${name}`,
    `description: "${name} does a thing."`,
    "tier: deferred",
    "tags: [alpha]",
    "metadata:",
    "  player-one:",
    '    emoji: "🔨"',
    ...(summary ? [`    summary: "${summary}"`] : []),
    "---",
    "",
    `# ${name}`,
    "",
  ].join("\n");
}

function write(dir: string, name: string, content: string): string {
  mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, name, "SKILL.md");
  writeFileSync(file, content, "utf8");
  return file;
}

/** The sentinel `ensureOrchestrationSkills` looks for on disk. */
function shipSentinel(root: string): void {
  write(join(root, "skills"), "skill-router", skillFile("skill-router"));
}

function indexed(name: string) {
  return getSearchIndex().find((entry) => entry.name === name);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-index-summary-"));
  bundle = join(home, "bundle");
  mkdirSync(bundle, { recursive: true });
  previousHome = process.env.PLAYER_ONE_HOME;
  previousState = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  mkdirSync(join(home, ".1p"), { recursive: true });
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  if (previousState === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousState;
  rmSync(home, { recursive: true, force: true });
  clearWorkspaceSkillScanCache();
});

describe("a bundled skill's index row", () => {
  it("carries the summary and the file's size when the tree walk parses it", async () => {
    shipSentinel(bundle);
    const file = write(join(bundle, "skills"), "with-summary", skillFile("with-summary", SUMMARY));
    write(join(bundle, "skills"), "without-summary", skillFile("without-summary"));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("with-summary")).toMatchObject({ summary: SUMMARY, sizeBytes: statSync(file).size });
    const plain = indexed("without-summary");
    expect(plain?.sizeBytes).toBeGreaterThan(0);
    expect(plain?.summary).toBeUndefined();
    expect(plain?.description).toBe("without-summary does a thing.");
  });

  it("carries what the build-time index row says, and nothing when an older index has no such fields", async () => {
    shipSentinel(bundle);
    const content = skillFile("from-index", SUMMARY);
    write(join(bundle, "skills"), "from-index", content);
    const older = skillFile("from-older-index");
    write(join(bundle, "skills"), "from-older-index", older);
    const row = (name: string, text: string, extra: Record<string, unknown>) => ({
      name,
      kind: "universal",
      tier: "deferred",
      description: `${name} does a thing.`,
      tags: ["alpha"],
      md5: createHash("md5").update(text).digest("hex"),
      ...extra,
    });
    writeFileSync(
      join(bundle, "skills-index.json"),
      JSON.stringify({
        version: 1,
        skills: [
          row("skill-router", skillFile("skill-router"), {}),
          row("from-index", content, { summary: SUMMARY, sizeBytes: 4321 }),
          row("from-older-index", older, {}),
        ],
      }),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    // The row's own numbers, not a stat of the file: the index is what the build measured.
    expect(indexed("from-index")).toMatchObject({ summary: SUMMARY, sizeBytes: 4321 });
    const olderRow = indexed("from-older-index");
    expect(olderRow).toBeDefined();
    expect(olderRow?.summary).toBeUndefined();
    expect(olderRow?.sizeBytes).toBeUndefined();
  });
});

describe("the other routes into the index", () => {
  it("carries both for a custom skill", async () => {
    shipSentinel(bundle);
    const file = write(resolvePlayerOneCustomSkillsDir(), "custom-one", skillFile("custom-one", SUMMARY));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("custom-one")).toMatchObject({ summary: SUMMARY, sizeBytes: statSync(file).size });
  });

  it("re-parses a custom skill whose cached row predates the summary", async () => {
    // The custom-skills rows are cached against names and mtimes alone, so a
    // deploy that reads more out of the same files would serve the old rows
    // back until somebody edited a skill. The cache signature carries the
    // reader's version for that; written here as the version before this one
    // built it, `reader:2`, so the refusal is for the reason under test.
    shipSentinel(bundle);
    const custom = resolvePlayerOneCustomSkillsDir();
    const file = write(custom, "cached-custom", skillFile("cached-custom", SUMMARY));
    const priorSig = createHash("md5")
      .update(["reader:2", `cached-custom:${statSync(file).mtimeMs}`].join("|"))
      .digest("hex");
    mkdirSync(playerOneStatePath("migrations"), { recursive: true });
    writeFileSync(
      playerOneStatePath("migrations", "custom-skills-cache.json"),
      JSON.stringify({
        sig: priorSig,
        skills: [{ name: "cached-custom", description: "stale", tags: [], tier: "core", path: file }],
      }),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("cached-custom")).toMatchObject({ summary: SUMMARY, sizeBytes: statSync(file).size });
  });

  it("carries both for a forge-installed skill sitting in the universal dir", async () => {
    shipSentinel(bundle);
    const file = write(playerOneConfigHomePath("skills"), "orphan-one", skillFile("orphan-one", SUMMARY));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("orphan-one")).toMatchObject({ summary: SUMMARY, sizeBytes: statSync(file).size });
  });

  it("carries both for a skill in an agent's workspace", async () => {
    const workspace = join(home, ".1p", "workspaces", "agent");
    const file = write(join(workspace, "skills"), "workspace-one", skillFile("workspace-one", SUMMARY));

    const found = await discoverWorkspaceSkills(workspace);

    expect(found).toEqual([
      expect.objectContaining({ name: "workspace-one", summary: SUMMARY, sizeBytes: statSync(file).size }),
    ]);
  });
});
