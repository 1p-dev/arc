import { createHash } from "node:crypto";
/**
 * The sync engine, driven end to end through its boot entry point.
 *
 * Matrix rows C3, C4 and C6 of .local/plugin-migration/10-skills/TESTS.md, owed
 * by the move that brought this file into the runtime. They are pinned through
 * `ensureOrchestrationSkills` rather than against the internals, because the
 * ORDER is part of the contract: the prune runs before discovery so a removed
 * top-level shadow lets its child resolve afterwards, and the orphan merge runs
 * before the custom merge so a custom skill overrides a same-named orphan.
 *
 * `pruneStaleSkills` is the only function in this chunk that DELETES skill
 * directories, so every prune case here carries a control: something that must
 * SURVIVE. A prune stuck open and a prune stuck shut both fail.
 *
 * Paths come from `PLAYER_ONE_HOME` through the canon; the bundle root is a temp
 * directory passed in the way the plugin wrapper passes its own.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  playerOneConfigHomePath,
  resolvePlayerOneConfigPath,
  resolvePlayerOneCustomSkillsDir,
} from "../../canon/paths.js";

// Counts the SKILL.md checks in flight at once for the paths a case names,
// passing every call through: the prune's checks used to run one after
// another, which is what `max` 1 would show.
const inFlight = vi.hoisted(() => ({
  track: null as null | ((file: string) => boolean),
  now: 0,
  max: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const access = (async (...args: Parameters<typeof actual.access>) => {
    const tracked = typeof args[0] === "string" && (inFlight.track?.(args[0]) ?? false);
    if (tracked) {
      inFlight.now += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.now);
    }
    try {
      return await actual.access(...args);
    } finally {
      if (tracked) {
        inFlight.now -= 1;
      }
    }
  }) as typeof actual.access;
  // Every file the sync reads or writes, while a case records them.
  const recordCall = <F extends (...args: never[]) => Promise<unknown>>(call: "readFile" | "writeFile", fn: F): F =>
    ((...args: Parameters<F>) => {
      if (fileCalls.recording && typeof args[0] === "string") {
        fileCalls.calls.push({ call, file: args[0] });
      }
      return fn(...args);
    }) as F;
  // Calls in flight at once, for the calls and paths a case names.
  const concurrent = <F extends (...args: never[]) => Promise<unknown>>(call: "readdir" | "writeFile", fn: F): F =>
    (async (...args: Parameters<F>) => {
      const tracked = typeof args[0] === "string" && (fixedWork.track?.(call, args[0]) ?? false);
      if (tracked) {
        fixedWork.now += 1;
        fixedWork.max = Math.max(fixedWork.max, fixedWork.now);
      }
      try {
        return await fn(...args);
      } finally {
        if (tracked) {
          fixedWork.now -= 1;
        }
      }
    }) as F;
  // The index merges' stats and reads in flight at once, for the paths a case names.
  const merging = <F extends (...args: never[]) => Promise<unknown>>(fn: F): F =>
    (async (...args: Parameters<F>) => {
      const tracked = typeof args[0] === "string" && (mergeWork.track?.(args[0]) ?? false);
      if (tracked) {
        mergeWork.now += 1;
        mergeWork.max = Math.max(mergeWork.max, mergeWork.now);
      }
      try {
        return await fn(...args);
      } finally {
        if (tracked) {
          mergeWork.now -= 1;
        }
      }
    }) as F;
  const readFile = merging(recordCall("readFile", actual.readFile));
  const writeFile = concurrent("writeFile", recordCall("writeFile", actual.writeFile));
  const readdir = concurrent("readdir", actual.readdir);
  const stat = merging(actual.stat);
  return {
    ...actual,
    access,
    readFile,
    writeFile,
    readdir,
    stat,
    default: { ...actual, access, readFile, writeFile, readdir, stat },
  };
});
const mergeWork = vi.hoisted(() => ({
  track: null as null | ((file: string) => boolean),
  now: 0,
  max: 0,
}));
const fixedWork = vi.hoisted(() => ({
  track: null as null | ((call: "readdir" | "writeFile", file: string) => boolean),
  now: 0,
  max: 0,
}));
const fileCalls = vi.hoisted(() => ({
  recording: false,
  calls: [] as Array<{ call: "readFile" | "writeFile"; file: string }>,
}));

const { ensureOrchestrationSkills, getSearchIndex, resetSearchIndexForTest, searchSkills } = await import("./sync.js");
const { setOperatorExtensionsForTest } = await import("../../plugins/operator-extensions/state.js");
const { digestSkillDirectory } = await import("./skill-digest.js");

let home: string;
let bundle: string;
let previousHome: string | undefined;
let previousState: string | undefined;
const log = { info: () => {}, warn: () => {} };

function body(name: string, description: string, tier: "core" | "deferred" = "deferred"): string {
  const tierLine = tier === "deferred" ? "tier: deferred\n" : "";
  return `---\nname: ${name}\ndescription: ${description}\n${tierLine}tags: [alpha]\n---\n\n# ${name}\n`;
}

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

/** Write a SKILL.md under the bundle and return its index row and folder. */
function ship(
  dir: string,
  name: string,
  kind: "universal" | "child" | "role",
  role?: string,
  tier: "core" | "deferred" = "deferred",
): { row: Record<string, unknown>; folder: string } {
  const content = body(name, `${name} does a thing`, tier);
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), content, "utf8");
  return {
    row: {
      name,
      kind,
      ...(role ? { role } : {}),
      tier,
      description: `${name} does a thing`,
      tags: ["alpha"],
      md5: md5(content),
    },
    folder: join(dir, name),
  };
}

type BundleOptions = { retired?: string[]; retiredRole?: string[]; omit?: string[]; core?: string[] };

/**
 * A bundle the prune will actually act on. Its health guard skips the whole
 * prune below 50 universal or 20 child skills, so a thin fixture would make
 * every prune assertion pass by doing nothing at all. Every row carries the
 * build's folder digest, as the real index does. A skill named in `omit` is
 * left out of the bundle altogether, folder and row.
 */
async function buildBundle(opts: BundleOptions = {}): Promise<void> {
  const shipped: Array<{ row: Record<string, unknown>; folder: string }> = [];
  // skill-router is the sentinel ensureOrchestrationSkills checks on disk.
  shipped.push(ship(join(bundle, "skills"), "skill-router", "universal"));
  for (let i = 0; i < 59; i += 1) {
    shipped.push(ship(join(bundle, "skills"), `universal-${i}`, "universal"));
  }
  for (const name of opts.core ?? []) {
    shipped.push(ship(join(bundle, "skills"), name, "universal", undefined, "core"));
  }
  for (let i = 0; i < 25; i += 1) {
    shipped.push(ship(join(bundle, "skill-data"), `child-${i}`, "child"));
  }
  for (const role of ["main", "worker", "coordinator", "sandbox"]) {
    shipped.push(ship(join(bundle, "skills-agent", role), `role-skill-${role}`, "role", role));
  }
  const kept = shipped.filter(({ row }) => !opts.omit?.includes(row.name as string));
  for (const { row, folder } of shipped) {
    if (opts.omit?.includes(row.name as string)) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  await writeIndex(kept, opts);
}

/** The index for what is in the bundle now, digests included, as the build writes it. */
async function writeIndex(
  shipped: Array<{ row: Record<string, unknown>; folder: string }>,
  opts: BundleOptions,
): Promise<void> {
  const skills = [];
  for (const { row, folder } of shipped) {
    skills.push({ ...row, digest: await digestSkillDirectory(folder) });
  }
  writeFileSync(
    join(bundle, "skills-index.json"),
    JSON.stringify({ version: 1, retired: opts.retired ?? [], retiredRole: opts.retiredRole ?? [], skills }),
    "utf8",
  );
}

/** Rebuild the index after a case edited the bundle's files, keeping the same skills. */
async function reindex(opts: BundleOptions = {}): Promise<void> {
  const index = JSON.parse(readFileSync(join(bundle, "skills-index.json"), "utf8")) as {
    skills: Array<Record<string, unknown> & { name: string; kind: string; role?: string }>;
  };
  const shipped = index.skills.map((row) => {
    const folder =
      row.kind === "child"
        ? join(bundle, "skill-data", row.name)
        : row.kind === "role"
          ? join(bundle, "skills-agent", row.role as string, row.name)
          : join(bundle, "skills", row.name);
    const content = readFileSync(join(folder, "SKILL.md"), "utf8");
    const { digest: _digest, ...rest } = row;
    return { row: { ...rest, md5: md5(content) }, folder };
  });
  await writeIndex(shipped, opts);
}

/** Put a skill directory on disk in the SYNCED destination, not the bundle. */
function installed(dir: string, name: string): string {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), body(name, `${name} installed`), "utf8");
  return join(dir, name);
}

beforeEach(() => {
  inFlight.track = null;
  inFlight.now = 0;
  inFlight.max = 0;
  mergeWork.track = null;
  mergeWork.now = 0;
  mergeWork.max = 0;
  home = mkdtempSync(join(tmpdir(), "skills-sync-"));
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
});

describe("role directories (C3)", () => {
  it("routes each role's skills to its own destination and nowhere else", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    for (const role of ["main", "worker", "coordinator", "sandbox"]) {
      const name = `role-skill-${role}`;
      expect(
        existsSync(playerOneConfigHomePath(`skills-${role}`, name, "SKILL.md")),
        `${name} should be in skills-${role}`,
      ).toBe(true);
      // Control: a role skill must NOT land in the universal directory, where
      // every agent would see it.
      expect(existsSync(playerOneConfigHomePath("skills", name, "SKILL.md"))).toBe(false);
    }
    // Control the other way: a universal skill did land universally.
    expect(existsSync(playerOneConfigHomePath("skills", "skill-router", "SKILL.md"))).toBe(true);
  });

  it("keeps children out of the universal directory and the search index", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(playerOneConfigHomePath("skill-data", "child-0", "SKILL.md"))).toBe(true);
    expect(existsSync(playerOneConfigHomePath("skills", "child-0", "SKILL.md"))).toBe(false);
    const names = getSearchIndex().map((s) => s.name);
    expect(names).toContain("universal-0");
    expect(names).not.toContain("child-0");
  });
});

describe("the hybrid prune (C4)", () => {
  it("is full-set for children: an unlisted child goes, a listed one stays", async () => {
    await buildBundle();
    const stale = installed(playerOneConfigHomePath("skill-data"), "child-gone-from-the-build");
    const kept = installed(playerOneConfigHomePath("skill-data"), "child-3");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("is retired-list-only for the universal dir, so operator content survives", async () => {
    await buildBundle({ retired: ["retired-universal"] });
    const retired = installed(playerOneConfigHomePath("skills"), "retired-universal");
    // A forge pack or an operator-authored skill: NOT in the bundle, and it must
    // survive. This is the difference between the two prune strategies.
    const operator = installed(playerOneConfigHomePath("skills"), "operator-authored-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(retired)).toBe(false);
    expect(existsSync(operator)).toBe(true);
  });

  it("removes a universal shadow of a current child so the child resolves", async () => {
    await buildBundle();
    const shadow = installed(playerOneConfigHomePath("skills"), "child-7");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(shadow)).toBe(false);
    expect(existsSync(playerOneConfigHomePath("skill-data", "child-7", "SKILL.md"))).toBe(true);
  });

  it("is retired-list-only for role dirs too", async () => {
    await buildBundle({ retiredRole: ["retired-role-skill"] });
    const retired = installed(playerOneConfigHomePath("skills-main"), "retired-role-skill");
    const kept = installed(playerOneConfigHomePath("skills-main"), "operator-role-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(retired)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("checks every candidate at once rather than one after another (#878's boot)", async () => {
    // Twenty-odd checks in a row, each waiting its turn on a loop the rest of
    // the boot was holding, were 4 to 5 s of wall on tenant-1a2b3c4e for a prune
    // that removed nothing. Four role dirs times two retired names is eight
    // candidates before the child-data ones.
    await buildBundle({ retiredRole: ["old-a", "old-b"] });
    const staleChild = installed(playerOneConfigHomePath("skill-data"), "agency-old");
    const keptRole = installed(playerOneConfigHomePath("skills-main"), "old-a");
    inFlight.track = (file) => !file.startsWith(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    expect(inFlight.max).toBeGreaterThanOrEqual(8);
    // What it removes is unchanged: the stale child and the retired role skill.
    expect(existsSync(staleChild)).toBe(false);
    expect(existsSync(keptRole)).toBe(false);
  });

  it("skips the whole prune when the index looks unhealthy", async () => {
    // The guard that stops a truncated or half-written index deleting the
    // instance's skills. Below 50 universal / 20 children, nothing is pruned.
    const skills = [ship(join(bundle, "skills"), "skill-router", "universal").row];
    writeFileSync(
      join(bundle, "skills-index.json"),
      JSON.stringify({ version: 1, retired: ["retired-universal"], skills }),
      "utf8",
    );
    const retired = installed(playerOneConfigHomePath("skills"), "retired-universal");

    await ensureOrchestrationSkills(log, [bundle]);

    // Named in `retired`, and still here: the health guard refused to run.
    expect(existsSync(retired)).toBe(true);
  });
});

describe("the orphan and custom merges (C6)", () => {
  it("re-indexes a non-bundled skill sitting in the universal dir", async () => {
    await buildBundle();
    installed(playerOneConfigHomePath("skills"), "forge-pack-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(getSearchIndex().map((s) => s.name)).toContain("forge-pack-skill");
  });

  it("lets a custom skill override a same-named orphan", async () => {
    await buildBundle();
    installed(playerOneConfigHomePath("skills"), "same-name");
    mkdirSync(join(resolvePlayerOneCustomSkillsDir(), "same-name"), { recursive: true });
    writeFileSync(
      join(resolvePlayerOneCustomSkillsDir(), "same-name", "SKILL.md"),
      body("same-name", "the custom copy wins"),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    const entries = getSearchIndex().filter((s) => s.name === "same-name");
    expect(entries).toHaveLength(1);
    expect(entries[0].description).toBe("the custom copy wins");
  });

  it("indexes a custom skill that has no bundled counterpart", async () => {
    await buildBundle();
    mkdirSync(join(resolvePlayerOneCustomSkillsDir(), "operator-custom"), { recursive: true });
    writeFileSync(
      join(resolvePlayerOneCustomSkillsDir(), "operator-custom", "SKILL.md"),
      body("operator-custom", "only in custom-skills"),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    expect(getSearchIndex().map((s) => s.name)).toContain("operator-custom");
  });

  it("indexes an operator extension's skills last, so they replace a same-named custom skill", async () => {
    await buildBundle();
    mkdirSync(join(resolvePlayerOneCustomSkillsDir(), "hosting-help"), { recursive: true });
    writeFileSync(
      join(resolvePlayerOneCustomSkillsDir(), "hosting-help", "SKILL.md"),
      body("hosting-help", "the tenant's copy"),
      "utf8",
    );
    const pkgRoot = join(home, "operator", "acme-cloud");
    mkdirSync(join(pkgRoot, "skills", "hosting-help"), { recursive: true });
    writeFileSync(join(pkgRoot, "skills", "hosting-help", "SKILL.md"), body("hosting-help", "the host's copy"), "utf8");
    mkdirSync(join(pkgRoot, "skill-data", "hosting-child"), { recursive: true });
    writeFileSync(join(pkgRoot, "skill-data", "hosting-child", "SKILL.md"), body("hosting-child", "load only"), "utf8");
    setOperatorExtensionsForTest({
      dirs: [join(home, "operator")],
      packages: [
        {
          id: "acme-cloud",
          version: "1.0.0",
          gatewayRange: ">=0.0.1",
          root: pkgRoot,
          forceLoadAdd: [],
          forceLoadReplace: [],
          skillsDir: join(pkgRoot, "skills"),
          skillDataDir: join(pkgRoot, "skill-data"),
          hasCode: false,
          rangeChecked: true,
        },
      ],
      refused: [],
    });
    try {
      await ensureOrchestrationSkills(log, [bundle]);

      const entries = getSearchIndex().filter((s) => s.name === "hosting-help");
      expect(entries).toHaveLength(1);
      expect(entries[0].description).toBe("the host's copy");
      expect(entries[0].path).toBe(join(pkgRoot, "skills", "hosting-help", "SKILL.md"));
      // A package's skill-data children load by name but are never searchable.
      expect(getSearchIndex().map((s) => s.name)).not.toContain("hosting-child");
    } finally {
      setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    }
  });

  it("checks every custom skill at once, on the parse and on the cached path (0.3.269's boot)", async () => {
    // One stat after another over tenant-1a2b3c4e's 152 custom-skill folders, each
    // waiting its turn on a boot the other steps were holding, was most of the
    // 11 s tail that made an upgrade with no skill changes a 16 s skills-sync.
    await buildBundle();
    const customDir = resolvePlayerOneCustomSkillsDir();
    const names = Array.from({ length: 12 }, (_, i) => `operator-custom-${String(i).padStart(2, "0")}`);
    for (const name of names) {
      mkdirSync(join(customDir, name), { recursive: true });
      writeFileSync(join(customDir, name, "SKILL.md"), body(name, `${name} is the operator's`), "utf8");
    }
    mergeWork.track = (file) => file.startsWith(customDir);

    // The first boot parses every custom skill and writes the cache ...
    await ensureOrchestrationSkills(log, [bundle]);
    expect(mergeWork.max).toBeGreaterThanOrEqual(8);
    expect(getSearchIndex().map((s) => s.name)).toEqual(expect.arrayContaining(names));

    // ... and the next is answered from the cache, its stats at once too.
    mergeWork.max = 0;
    resetSearchIndexForTest();
    await ensureOrchestrationSkills(log, [bundle]);
    expect(mergeWork.max).toBeGreaterThanOrEqual(8);
    const rows = getSearchIndex().filter((s) => s.name.startsWith("operator-custom-"));
    // In name order, as before.
    expect(rows.map((s) => s.name)).toEqual(names);
  });

  it("reads every non-bundled folder at once, and the first folder to claim a name still wins it", async () => {
    await buildBundle();
    const universal = playerOneConfigHomePath("skills");
    for (let i = 0; i < 10; i += 1) {
      installed(universal, `forge-orphan-${i}`);
    }
    // Two folders whose front matter claims the same name: directory order decides.
    for (const folder of ["claim-one", "claim-two"]) {
      mkdirSync(join(universal, folder), { recursive: true });
      writeFileSync(join(universal, folder, "SKILL.md"), body("claimed-name", `claimed by ${folder}`), "utf8");
    }
    mergeWork.track = (file) => file.startsWith(join(universal, "forge-orphan-"));

    await ensureOrchestrationSkills(log, [bundle]);

    expect(mergeWork.max).toBeGreaterThanOrEqual(8);
    const index = getSearchIndex();
    for (let i = 0; i < 10; i += 1) {
      expect(index.map((s) => s.name)).toContain(`forge-orphan-${i}`);
    }
    const first = readdirSync(universal).find((entry) => entry === "claim-one" || entry === "claim-two");
    const claimed = index.filter((s) => s.name === "claimed-name");
    expect(claimed).toHaveLength(1);
    expect(claimed[0].description).toBe(`claimed by ${first}`);
  });
});

describe("the search index", () => {
  it("is built from the bundle and searchable by stem", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    // 60 universal + 4 role skills; children are excluded by design.
    expect(getSearchIndex().length).toBeGreaterThanOrEqual(60);
    const hits = await searchSkills("universal", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.name.startsWith("universal-"))).toBe(true);
  });
});

describe("the file sync copies only the skills that changed", () => {
  // The boot decided with one hash over every SKILL.md: any change re-read and
  // re-compared all ~430 skills (24 s of wall on tenant-1a2b3c4e's 0.3.266 upgrade
  // boot), and a change to a skill's other files alone changed nothing, so it
  // was never copied. Each skill now carries the build's digest of its whole
  // folder, and the instance records the digest of what it installed.

  const manifestFile = () => playerOneConfigHomePath("skills-installed.json");
  const readManifest = () =>
    JSON.parse(readFileSync(manifestFile(), "utf8")) as {
      version: number;
      skills: Record<string, { digest: string; md5: string }>;
    };
  const indexDigest = (name: string) =>
    (
      JSON.parse(readFileSync(join(bundle, "skills-index.json"), "utf8")) as {
        skills: Array<{ name: string; digest: string }>;
      }
    ).skills.find((row) => row.name === name)?.digest;

  /** Run a boot with the file reads and writes under the config home recorded. */
  async function recordedBoot(): Promise<{
    reads: string[];
    writes: string[];
    rawWrites: string[];
    lines: string[];
  }> {
    const lines: string[] = [];
    const home = dirname(playerOneConfigHomePath("skills"));
    fileCalls.calls.length = 0;
    fileCalls.recording = true;
    try {
      await ensureOrchestrationSkills({ info: (line) => lines.push(line), warn: (line) => lines.push(line) }, [bundle]);
    } finally {
      fileCalls.recording = false;
    }
    const under = (call: "readFile" | "writeFile") =>
      fileCalls.calls
        // Skill files only: not the manifest (or its temp file), and not the
        // `.foldignore` create-if-absent, which is a no-op once it exists.
        .filter(
          (entry) =>
            entry.call === call &&
            entry.file.startsWith(home) &&
            !entry.file.includes("skills-installed.json") &&
            !entry.file.endsWith(".foldignore"),
        )
        .map((entry) => entry.file.replace(/\.\d+\.[0-9a-f-]+\.tmp$/i, ""));
    const rawWrites = fileCalls.calls
      .filter(
        (entry) =>
          entry.call === "writeFile" &&
          entry.file.startsWith(home) &&
          !entry.file.includes("skills-installed.json") &&
          !entry.file.endsWith(".foldignore"),
      )
      .map((entry) => entry.file);
    return { reads: under("readFile"), writes: under("writeFile"), rawWrites, lines };
  }

  it("the first boot does a full sync and writes the manifest; the old whole-bundle hash is gone", async () => {
    await buildBundle();
    const first = await recordedBoot();

    const manifest = readManifest();
    expect(manifest.version).toBe(1);
    // 60 universal, 25 children, 4 role skills.
    expect(Object.keys(manifest.skills)).toHaveLength(89);
    expect(manifest.skills["skills/universal-3"]?.digest).toBe(indexDigest("universal-3"));
    expect(manifest.skills["skill-data/child-4"]?.digest).toBe(indexDigest("child-4"));
    expect(manifest.skills["skills-worker/role-skill-worker"]?.digest).toBe(indexDigest("role-skill-worker"));
    expect(first.lines).toContainEqual(
      expect.stringContaining("89 skill(s) copied, 0 checked and already current, 0 unchanged"),
    );
    expect(first.lines).toContainEqual(expect.stringContaining("installed-skills manifest absent"));
    expect(existsSync(join(home, "state", "migrations", "skills-synced.hash"))).toBe(false);
  });

  it("an unchanged skill is not copied, read or rewritten, and the manifest is left as it was", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);
    const before = readFileSync(manifestFile(), "utf8");
    const beforeMtime = statSync(manifestFile()).mtimeMs;

    const restart = await recordedBoot();

    expect(restart.writes).toEqual([]);
    // No bundled skill's installed files are read. (The generated catalogue is
    // still compared, and the orphan scan still looks at the universal dir.)
    const bundledSkill = /\/(skill-router|universal-\d+|child-\d+|role-skill-[a-z]+)\//;
    expect(restart.reads.filter((file) => bundledSkill.test(file))).toEqual([]);
    expect(restart.lines).toContainEqual(
      expect.stringContaining("0 skill(s) copied, 0 checked and already current, 89 unchanged"),
    );
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
    expect(statSync(manifestFile()).mtimeMs).toBe(beforeMtime);
  });

  it("with nothing to copy, does its fixed work at once rather than one step after another", async () => {
    // Every restart is this path alone, and on a boot the other steps are
    // holding, each await in a row waits its own turn. The listings of the six
    // install dirs and the `.foldignore` checks go out together: at least the
    // two that need no mkdir first are in flight beside all six listings,
    // where the steps in a row finished every check before the first listing.
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);
    const installDirs = new Set(
      ["skills", "skill-data", "skills-main", "skills-worker", "skills-coordinator", "skills-sandbox"].map((dir) =>
        playerOneConfigHomePath(dir),
      ),
    );
    fixedWork.now = 0;
    fixedWork.max = 0;
    fixedWork.track = (call, file) =>
      call === "readdir" ? installDirs.has(file) : file.endsWith(".foldignore") && installDirs.has(dirname(file));
    try {
      await ensureOrchestrationSkills(log, [bundle]);
    } finally {
      fixedWork.track = null;
    }
    expect(fixedWork.max).toBeGreaterThanOrEqual(8);
  });

  it("a change to a skill's other files alone re-syncs that skill, and only it", async () => {
    // A script beside SKILL.md: the old hash covered SKILL.md only, so this
    // change was never copied.
    await buildBundle();
    mkdirSync(join(bundle, "skills", "universal-3", "scripts"), { recursive: true });
    writeFileSync(join(bundle, "skills", "universal-3", "scripts", "run.sh"), "echo one\n", "utf8");
    await reindex();
    await ensureOrchestrationSkills(log, [bundle]);
    const installedScript = join(playerOneConfigHomePath("skills"), "universal-3", "scripts", "run.sh");
    expect(readFileSync(installedScript, "utf8")).toBe("echo one\n");

    writeFileSync(join(bundle, "skills", "universal-3", "scripts", "run.sh"), "echo two\n", "utf8");
    await reindex();
    const upgrade = await recordedBoot();

    expect(readFileSync(installedScript, "utf8")).toBe("echo two\n");
    expect(upgrade.writes).toEqual([installedScript]);
    // Every synced skill file (SKILL.md and companions) lands via a temp file + rename.
    expect(upgrade.rawWrites).toEqual([expect.stringMatching(/run\.sh\.\d+\.[0-9a-f-]+\.tmp$/)]);
    expect(readdirSync(dirname(installedScript)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(upgrade.lines).toContainEqual(
      expect.stringContaining("1 skill(s) copied, 0 checked and already current, 88 unchanged"),
    );
    expect(readManifest().skills["skills/universal-3"]?.digest).toBe(indexDigest("universal-3"));
  });

  it("removes a skill the bundle dropped, and leaves custom, operator and replaced skills alone", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);
    const custom = installed(resolvePlayerOneCustomSkillsDir(), "universal-5");
    const operator = installed(playerOneConfigHomePath("skills"), "operator-authored-skill");
    // Ours once, then replaced in place by someone else before the bundle dropped it.
    writeFileSync(
      join(playerOneConfigHomePath("skills"), "universal-6", "SKILL.md"),
      body("universal-6", "mine now"),
      "utf8",
    );

    rmSync(bundle, { recursive: true, force: true });
    mkdirSync(bundle, { recursive: true });
    await buildBundle({ omit: ["universal-5", "universal-6", "child-7"] });
    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(join(playerOneConfigHomePath("skills"), "universal-5"))).toBe(false);
    expect(existsSync(join(playerOneConfigHomePath("skill-data"), "child-7"))).toBe(false);
    // The controls.
    expect(existsSync(join(custom, "SKILL.md"))).toBe(true);
    expect(existsSync(join(operator, "SKILL.md"))).toBe(true);
    expect(readFileSync(join(playerOneConfigHomePath("skills"), "universal-6", "SKILL.md"), "utf8")).toContain(
      "mine now",
    );
    expect(existsSync(join(playerOneConfigHomePath("skills"), "universal-4", "SKILL.md"))).toBe(true);
    const manifest = readManifest();
    expect(manifest.skills["skills/universal-5"]).toBeUndefined();
    expect(manifest.skills["skills/universal-6"]).toBeUndefined();
    expect(Object.keys(manifest.skills)).toHaveLength(86);
  });

  it("an interrupted sync recovers: the next boot finishes it and records it", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);
    const recordedBefore = readManifest();

    // The release changes three skills: a SKILL.md, a script, and a new skill.
    writeFileSync(join(bundle, "skills", "universal-1", "SKILL.md"), body("universal-1", "better"), "utf8");
    mkdirSync(join(bundle, "skill-data", "child-2", "references"), { recursive: true });
    writeFileSync(join(bundle, "skill-data", "child-2", "references", "notes.md"), "v2\n", "utf8");
    await reindex();
    // The boot that died part way: universal-1 copied, child-2's reference not
    // yet, and the manifest still the previous boot's, since it is written last.
    writeFileSync(
      join(playerOneConfigHomePath("skills"), "universal-1", "SKILL.md"),
      body("universal-1", "better"),
      "utf8",
    );
    expect(readManifest()).toEqual(recordedBefore);

    await ensureOrchestrationSkills(log, [bundle]);

    expect(readFileSync(join(playerOneConfigHomePath("skill-data"), "child-2", "references", "notes.md"), "utf8")).toBe(
      "v2\n",
    );
    const after = readManifest();
    expect(after.skills["skills/universal-1"]?.digest).toBe(indexDigest("universal-1"));
    expect(after.skills["skill-data/child-2"]?.digest).toBe(indexDigest("child-2"));
    expect(after.skills["skills/universal-1"]?.digest).not.toBe(recordedBefore.skills["skills/universal-1"]?.digest);
  });

  it("a corrupt manifest falls back to a full sync; a partial one, to a full sync of the skills it lost", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    writeFileSync(manifestFile(), '{"version":1,"skills":{"skills/univ', "utf8");
    const corrupt = await recordedBoot();
    expect(corrupt.lines).toContainEqual(
      expect.stringContaining("0 skill(s) copied, 89 checked and already current, 0 unchanged"),
    );
    expect(corrupt.lines).toContainEqual(expect.stringContaining("installed-skills manifest unreadable"));
    expect(Object.keys(readManifest().skills)).toHaveLength(89);

    const manifest = readManifest();
    manifest.skills["skills/universal-9"] = { digest: "not-a-digest", md5: "x" };
    writeFileSync(manifestFile(), JSON.stringify(manifest), "utf8");
    const partial = await recordedBoot();
    expect(partial.lines).toContainEqual(
      expect.stringContaining("0 skill(s) copied, 1 checked and already current, 88 unchanged"),
    );
    expect(partial.lines).toContainEqual(expect.stringContaining("1 record(s) unreadable"));
    expect(readManifest().skills["skills/universal-9"]?.digest).toBe(indexDigest("universal-9"));
  });

  it("copies again a skill whose folder went missing, whatever the manifest says", async () => {
    await buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);
    rmSync(join(playerOneConfigHomePath("skills"), "skill-router"), { recursive: true, force: true });

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(join(playerOneConfigHomePath("skills"), "skill-router", "SKILL.md"))).toBe(true);
  });
});

/**
 * What the sync writes into `skills.entries`, and what it leaves alone.
 *
 * A missing entry means enabled (`shouldIncludeSkill` and `skills-status` refuse
 * only `enabled === false`), so a core skill needs no entry, and writing one is a
 * background write that changes nothing -- once per release that ships a skill,
 * on every instance. An entry the config already has is the operator's choice
 * (`skills.update`, `config-skills`, the assistant) and the sync never flips
 * it: it used to turn a core skill the operator had switched off back on at
 * every boot. A deferred skill the config has never seen gets `enabled: false`,
 * which is a real change: it keeps the skill off the prompt and the slash menu.
 */
describe("the skill entries it writes into the config", () => {
  function writeConfig(doc: Record<string, unknown>): void {
    mkdirSync(dirname(resolvePlayerOneConfigPath()), { recursive: true });
    writeFileSync(resolvePlayerOneConfigPath(), `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  }

  function readEntries(): Record<string, unknown> {
    const doc = JSON.parse(readFileSync(resolvePlayerOneConfigPath(), "utf8")) as {
      skills?: { entries?: Record<string, unknown> };
    };
    return doc.skills?.entries ?? {};
  }

  async function boot(): Promise<void> {
    resetSearchIndexForTest();
    await ensureOrchestrationSkills(log, [bundle]);
  }

  it("leaves a core skill the operator switched off switched off, boot after boot", async () => {
    await buildBundle({ core: ["core-skill"] });
    writeConfig({ skills: { entries: { "core-skill": { enabled: false } } } });

    await boot();
    await boot();

    expect(readEntries()["core-skill"]).toEqual({ enabled: false });
  });

  it("writes no entry for a core skill, and nothing at all on a boot with nothing to change", async () => {
    await buildBundle({ core: ["core-skill"] });
    writeConfig({});

    await boot();
    expect(readEntries()["core-skill"]).toBeUndefined();
    expect(readEntries()["skill-catalogue"]).toBeUndefined();

    // The second boot finds nothing to do: the file is the same file.
    const before = statSync(resolvePlayerOneConfigPath(), { bigint: true });
    const bytesBefore = readFileSync(resolvePlayerOneConfigPath(), "utf8");
    await boot();
    expect(readFileSync(resolvePlayerOneConfigPath(), "utf8")).toBe(bytesBefore);
    expect(statSync(resolvePlayerOneConfigPath(), { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  });

  it("switches off a deferred skill it has not seen, and leaves an entry the config has alone", async () => {
    await buildBundle();
    writeConfig({ skills: { entries: { "universal-2": { enabled: true } } } });

    await boot();

    expect(readEntries()["universal-1"]).toEqual({ enabled: false });
    expect(readEntries()["universal-2"]).toEqual({ enabled: true });
  });
});
