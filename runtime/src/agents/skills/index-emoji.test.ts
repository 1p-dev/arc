/**
 * The emoji a skill carries into the search index is the emoji the runtime
 * reads out of the same file.
 *
 * The index used to answer through a regex of its own: `metadata:` and the rest
 * of that one line, parsed as JSON, and failing that a QUOTED `"emoji"` key
 * anywhere in the block. Both JSON spellings write the key quoted and were
 * fine. The nested YAML spelling does not, and 322 of the 407 shipped skills
 * are written that way, so they carried no emoji into the index at all -- 285
 * index rows were wrong (#697).
 *
 * Every case here drives `ensureOrchestrationSkills` end to end and reads
 * `getSearchIndex()`, because the four routes into the index parse
 * independently: the bundled tree walk, the orphan merge over
 * `~/.1p/skills`, the custom-skills merge, and the workspace scan. A pin
 * against one reader would have passed while the other three stayed blind.
 *
 * Paths come from `PLAYER_ONE_HOME` through the canon; the bundle root is a temp
 * directory passed the way the plugin wrapper passes its own.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneConfigHomePath, playerOneStatePath, resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import { ensureOrchestrationSkills, getSearchIndex, resetSearchIndexForTest } from "./sync.js";

let home: string;
let bundle: string;
let previousHome: string | undefined;
let previousState: string | undefined;
const log = { info: () => {}, warn: () => {} };

/**
 * The `metadata:` spellings the shipped tree actually uses, one skill each.
 *
 * `flow` is what the formatter makes of a long inline block: the same JSON,
 * one key per line, starting on the line AFTER `metadata:`. The old regex read
 * only `{` off it and fell through to its quoted-key fallback, which happened
 * to answer -- so it is here as the case that must not regress rather than one
 * that was broken.
 */
const SPELLINGS: Array<{ name: string; emoji: string; lines: string[] }> = [
  {
    name: "spelling-inline-json",
    emoji: "📚",
    lines: ['metadata: {"player-one": {"emoji": "📚", "always": false}}'],
  },
  {
    name: "spelling-nested-yaml",
    emoji: "🔨",
    lines: ["metadata:", "  easy:", '    emoji: "🔨"', "    always: false"],
  },
  {
    name: "spelling-legacy-nested",
    emoji: "🕰️",
    lines: ["metadata:", "  openclaw:", '    emoji: "🕰️"', "    always: false"],
  },
  {
    name: "spelling-flow-multiline",
    emoji: "🔐",
    lines: [
      "metadata:",
      "  {",
      '    "player-one":',
      "      {",
      '        "emoji": "🔐",',
      '        "always": false,',
      "      },",
      "  }",
    ],
  },
  {
    // A YAML double-quoted escape. Two shipped skills write their emoji this
    // way; the old reader put the backslashes in the index verbatim.
    name: "spelling-yaml-escape",
    emoji: "🔀",
    lines: ["metadata:", "  easy:", '    emoji: "\\U0001F500"'],
  },
];

/** A skill with no emoji anywhere: the index row must leave the field empty. */
const NO_EMOJI = "spelling-none";

/**
 * Both places an emoji can be written, disagreeing. The runtime's own reader
 * (`resolveEmojiAndHomepage`) takes the metadata block first, so the index does
 * too -- one shipped file, `flowdown-tools`, depends on which side wins.
 */
const PRECEDENCE = { name: "spelling-both", top: "🅰️", metadata: "🅱️" };

function skillFile(name: string, extra: string[] = []): string {
  return [
    "---",
    `name: ${name}`,
    `description: "${name} does a thing."`,
    "tier: deferred",
    "tags: [alpha]",
    ...extra,
    "---",
    "",
    `# ${name}`,
    "",
  ].join("\n");
}

function write(dir: string, name: string, content: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), content, "utf8");
}

/** Put every spelling under a bundle root, with no build-time index: the tree walk parses. */
function shipEverySpelling(root: string): void {
  const skills = join(root, "skills");
  for (const spelling of SPELLINGS) write(skills, spelling.name, skillFile(spelling.name, spelling.lines));
  write(skills, NO_EMOJI, skillFile(NO_EMOJI));
  write(
    skills,
    PRECEDENCE.name,
    skillFile(PRECEDENCE.name, [
      `emoji: "${PRECEDENCE.top}"`,
      "metadata:",
      "  easy:",
      `    emoji: "${PRECEDENCE.metadata}"`,
    ]),
  );
  // The sentinel ensureOrchestrationSkills looks for on disk.
  write(skills, "skill-router", skillFile("skill-router"));
}

function indexed(name: string): { name: string; emoji?: string } | undefined {
  return getSearchIndex().find((entry) => entry.name === name);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-index-emoji-"));
  bundle = join(home, "bundle");
  mkdirSync(bundle, { recursive: true });
  previousHome = process.env.PLAYER_ONE_HOME;
  previousState = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  mkdirSync(join(home, ".1p"), { recursive: true });
  resetSearchIndexForTest();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  if (previousState === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousState;
  rmSync(home, { recursive: true, force: true });
});

describe("the emoji in a bundled skill's index row (#697)", () => {
  it("carries it for every `metadata:` spelling the shipped tree uses", async () => {
    shipEverySpelling(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    // Read as one list so a failure names every spelling that lost its emoji,
    // not just the first.
    expect(SPELLINGS.map((s) => `${s.name}: ${indexed(s.name)?.emoji}`)).toEqual(
      SPELLINGS.map((s) => `${s.name}: ${s.emoji}`),
    );
  });

  it("finds the skills at all, so a blank index cannot pass every case above", async () => {
    // The control. `find` on an empty index answers undefined for every name,
    // which is indistinguishable from a reader that returned nothing.
    shipEverySpelling(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    const names = getSearchIndex().map((entry) => entry.name);
    for (const spelling of SPELLINGS) expect(names).toContain(spelling.name);
    expect(names).toContain(NO_EMOJI);
    expect(existsSync(playerOneConfigHomePath("skills", "spelling-nested-yaml", "SKILL.md"))).toBe(true);
  });

  it("leaves the field empty for a skill with no emoji, rather than a placeholder", async () => {
    // `onboard-skills.ts` renders `skill.emoji ?? "🧩"`. The default belongs to
    // the caller that draws the row; baking it into the index would hide a
    // skill that has none from anything that counts them.
    shipEverySpelling(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    const row = indexed(NO_EMOJI);
    expect(row).toBeDefined();
    expect(row?.emoji).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain("🧩");
  });

  it("takes the metadata block over a top-level `emoji:`, as the runtime does", async () => {
    shipEverySpelling(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed(PRECEDENCE.name)?.emoji).toBe(PRECEDENCE.metadata);
  });
});

describe("the same emoji through the other routes into the index", () => {
  it("reads it for a custom skill", async () => {
    shipEverySpelling(bundle);
    for (const spelling of SPELLINGS) {
      write(
        resolvePlayerOneCustomSkillsDir(),
        `custom-${spelling.name}`,
        skillFile(`custom-${spelling.name}`, spelling.lines),
      );
    }

    await ensureOrchestrationSkills(log, [bundle]);

    expect(SPELLINGS.map((s) => `custom-${s.name}: ${indexed(`custom-${s.name}`)?.emoji}`)).toEqual(
      SPELLINGS.map((s) => `custom-${s.name}: ${s.emoji}`),
    );
  });

  it("re-parses a custom skill whose cached row came from the reader before the fix", async () => {
    // The custom-skills rows are cached against names and mtimes alone, so
    // nothing about a deploy invalidates them: the files did not change, only
    // what we read out of them did. Written here EXACTLY as the pre-#697
    // signature was built, because a cache with any other signature would be
    // refused for the ordinary reason and prove nothing about the reader.
    const skill = SPELLINGS[1]!; // nested YAML, the spelling the old reader missed
    const custom = resolvePlayerOneCustomSkillsDir();
    write(custom, "cached-custom", skillFile("cached-custom", skill.lines));
    const file = join(custom, "cached-custom", "SKILL.md");
    const legacySig = createHash("md5")
      .update(`cached-custom:${statSync(file).mtimeMs}`)
      .digest("hex");
    const cachePath = playerOneStatePath("migrations", "custom-skills-cache.json");
    mkdirSync(playerOneStatePath("migrations"), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        sig: legacySig,
        skills: [{ name: "cached-custom", description: "stale", tags: [], tier: "core", path: file }],
      }),
      "utf8",
    );
    shipEverySpelling(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("cached-custom")?.emoji).toBe(skill.emoji);
  });

  it("still serves a cached row when the cache is this reader's, so the case above is not just a broken cache", async () => {
    // The control. Prime the cache by running once, then change what it holds
    // without touching the file it was built from: a live cache serves the
    // marker back, a cache that never hits could not.
    const custom = resolvePlayerOneCustomSkillsDir();
    write(custom, "cached-custom", skillFile("cached-custom", SPELLINGS[1]!.lines));
    shipEverySpelling(bundle);
    await ensureOrchestrationSkills(log, [bundle]);
    expect(indexed("cached-custom")?.emoji).toBe(SPELLINGS[1]!.emoji);

    const cachePath = playerOneStatePath("migrations", "custom-skills-cache.json");
    const cached = JSON.parse(readFileSync(cachePath, "utf8")) as { sig: string; skills: Array<{ emoji?: string }> };
    for (const row of cached.skills) row.emoji = "🧿";
    writeFileSync(cachePath, JSON.stringify(cached), "utf8");
    resetSearchIndexForTest();

    await ensureOrchestrationSkills(log, [bundle]);

    expect(indexed("cached-custom")?.emoji).toBe("🧿");
  });

  it("reads it for a forge-installed skill sitting in the universal dir", async () => {
    shipEverySpelling(bundle);
    for (const spelling of SPELLINGS) {
      write(
        playerOneConfigHomePath("skills"),
        `orphan-${spelling.name}`,
        skillFile(`orphan-${spelling.name}`, spelling.lines),
      );
    }

    await ensureOrchestrationSkills(log, [bundle]);

    expect(SPELLINGS.map((s) => `orphan-${s.name}: ${indexed(`orphan-${s.name}`)?.emoji}`)).toEqual(
      SPELLINGS.map((s) => `orphan-${s.name}: ${s.emoji}`),
    );
  });
});
