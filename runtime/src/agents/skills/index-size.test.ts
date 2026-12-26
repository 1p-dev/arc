/**
 * The size of a skill reaches the search index through every route that
 * builds a row, beside its description, so the hydrated `context_search` judge
 * and selector read both for a bundled skill, a custom one, one a forge
 * installed and one in an agent's workspace alike. The description is the
 * skill's one text: a row never carries a summary, even from a file or an
 * index written before the summary was retired (2026-11-08).
 *
 * Driven through `ensureOrchestrationSkills` and `getSearchIndex()` as
 * `index-emoji.test.ts` is, because the routes parse independently and a pin on
 * one reader would pass while another stayed blind.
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

const SUMMARY = "A retired second text that no row may carry.";

/** A SKILL.md, with a leftover summary in our block when asked for one. */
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
  home = mkdtempSync(join(tmpdir(), "skills-index-size-"));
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
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  if (previousState === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousState;
  }
  rmSync(home, { recursive: true, force: true });
  clearWorkspaceSkillScanCache();
});

describe("a bundled skill's index row", () => {
  it("carries the description and the file's size when the tree walk parses it, and no summary", async () => {
    shipSentinel(bundle);
    const file = write(join(bundle, "skills"), "with-summary", skillFile("with-summary", SUMMARY));
    write(join(bundle, "skills"), "without-summary", skillFile("without-summary"));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("with-summary")).toMatchObject({
      description: "with-summary does a thing.",
      sizeBytes: statSync(file).size,
    });
    expect(indexed("with-summary")).not.toHaveProperty("summary");
    const plain = indexed("without-summary");
    expect(plain?.sizeBytes).toBeGreaterThan(0);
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
    // An index written before the summary was retired still carries one; the row drops it.
    expect(indexed("from-index")).toMatchObject({ description: "from-index does a thing.", sizeBytes: 4321 });
    expect(indexed("from-index")).not.toHaveProperty("summary");
    const olderRow = indexed("from-older-index");
    expect(olderRow).toBeDefined();
    expect(olderRow?.sizeBytes).toBeUndefined();
  });
});

describe("the other routes into the index", () => {
  it("carries the description and size for a custom skill, and no summary", async () => {
    shipSentinel(bundle);
    const file = write(resolvePlayerOneCustomSkillsDir(), "custom-one", skillFile("custom-one", SUMMARY));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("custom-one")).toMatchObject({
      description: "custom-one does a thing.",
      sizeBytes: statSync(file).size,
    });
    expect(indexed("custom-one")).not.toHaveProperty("summary");
  });

  it("re-parses a custom skill whose cached row the previous reader built", async () => {
    // The custom-skills rows are cached against names and mtimes alone, so a
    // deploy that reads the same files differently would serve the old rows
    // back until somebody edited a skill. The cache signature carries the
    // reader's version for that; written here as the version before this one
    // built it, `reader:3` (rows with a summary), so the refusal is for the
    // reason under test.
    shipSentinel(bundle);
    const custom = resolvePlayerOneCustomSkillsDir();
    const file = write(custom, "cached-custom", skillFile("cached-custom", SUMMARY));
    const priorSig = createHash("md5")
      .update(["reader:3", `cached-custom:${statSync(file).mtimeMs}`].join("|"))
      .digest("hex");
    mkdirSync(playerOneStatePath("migrations"), { recursive: true });
    writeFileSync(
      playerOneStatePath("migrations", "custom-skills-cache.json"),
      JSON.stringify({
        sig: priorSig,
        skills: [{ name: "cached-custom", description: "stale", summary: SUMMARY, tags: [], tier: "core", path: file }],
      }),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("cached-custom")).toMatchObject({
      description: "cached-custom does a thing.",
      sizeBytes: statSync(file).size,
    });
    expect(indexed("cached-custom")).not.toHaveProperty("summary");
  });

  it("carries the description and size for a forge-installed skill sitting in the universal dir", async () => {
    shipSentinel(bundle);
    const file = write(playerOneConfigHomePath("skills"), "orphan-one", skillFile("orphan-one", SUMMARY));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("orphan-one")).toMatchObject({
      description: "orphan-one does a thing.",
      sizeBytes: statSync(file).size,
    });
    expect(indexed("orphan-one")).not.toHaveProperty("summary");
  });

  it("carries the description and size for a skill in an agent's workspace", async () => {
    const workspace = join(home, ".1p", "workspaces", "agent");
    const file = write(join(workspace, "skills"), "workspace-one", skillFile("workspace-one", SUMMARY));

    const found = await discoverWorkspaceSkills(workspace);

    expect(found).toEqual([
      expect.objectContaining({
        name: "workspace-one",
        description: "workspace-one does a thing.",
        sizeBytes: statSync(file).size,
      }),
    ]);
    expect(found[0]).not.toHaveProperty("summary");
  });
});
