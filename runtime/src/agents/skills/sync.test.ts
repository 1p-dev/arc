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
 * Paths come from `EASY_HOME` through the canon; the bundle root is a temp
 * directory passed in the way the plugin wrapper passes its own.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { easyConfigHomePath, resolveEasyCustomSkillsDir } from "../../canon/paths.js";

// Counts the calls in flight at once for the paths a case names, passing every
// call through: the boot's copies and prune checks used to run one after
// another, which is what `max` 1 would show.
const inFlight = vi.hoisted(() => ({
  track: null as null | ((call: "readFile" | "access", file: string) => boolean),
  now: 0,
  max: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  function counted<F extends (...args: any[]) => Promise<any>>(call: "readFile" | "access", fn: F): F {
    return (async (...args: Parameters<F>) => {
      const tracked = inFlight.track?.(call, String(args[0])) ?? false;
      if (tracked) {
        inFlight.now += 1;
        inFlight.max = Math.max(inFlight.max, inFlight.now);
      }
      try {
        return await fn(...args);
      } finally {
        if (tracked) {
          inFlight.now -= 1;
        }
      }
    }) as F;
  }
  const readFile = counted("readFile", actual.readFile);
  const access = counted("access", actual.access);
  return { ...actual, readFile, access, default: { ...actual, readFile, access } };
});

const { SKILL_SYNC_CONCURRENCY, ensureOrchestrationSkills, getSearchIndex, resetSearchIndexForTest, searchSkills } =
  await import("./sync.js");

let home: string;
let bundle: string;
let previousHome: string | undefined;
let previousState: string | undefined;
const log = { info: () => {}, warn: () => {} };

function body(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\ntier: deferred\ntags: [alpha]\n---\n\n# ${name}\n`;
}

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

/** Write a SKILL.md under the bundle and return its index row. */
function ship(dir: string, name: string, kind: "universal" | "child" | "role", role?: string): Record<string, unknown> {
  const content = body(name, `${name} does a thing`);
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), content, "utf8");
  return {
    name,
    kind,
    ...(role ? { role } : {}),
    tier: "deferred",
    description: `${name} does a thing`,
    tags: ["alpha"],
    md5: md5(content),
  };
}

/**
 * A bundle the prune will actually act on. Its health guard skips the whole
 * prune below 50 universal or 20 child skills, so a thin fixture would make
 * every prune assertion pass by doing nothing at all.
 */
function buildBundle(opts: { retired?: string[]; retiredRole?: string[] } = {}): void {
  const skills: Array<Record<string, unknown>> = [];
  // skill-router is the sentinel ensureOrchestrationSkills checks on disk.
  skills.push(ship(join(bundle, "skills"), "skill-router", "universal"));
  for (let i = 0; i < 59; i += 1) {
    skills.push(ship(join(bundle, "skills"), `universal-${i}`, "universal"));
  }
  for (let i = 0; i < 25; i += 1) {
    skills.push(ship(join(bundle, "skill-data"), `child-${i}`, "child"));
  }
  for (const role of ["main", "worker", "coordinator", "sandbox"]) {
    skills.push(ship(join(bundle, "skills-agent", role), `role-skill-${role}`, "role", role));
  }
  writeFileSync(
    join(bundle, "skills-index.json"),
    JSON.stringify({ version: 1, retired: opts.retired ?? [], retiredRole: opts.retiredRole ?? [], skills }),
    "utf8",
  );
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
  home = mkdtempSync(join(tmpdir(), "skills-sync-"));
  bundle = join(home, "bundle");
  mkdirSync(bundle, { recursive: true });
  previousHome = process.env.EASY_HOME;
  previousState = process.env.EASY_STATE_DIR;
  process.env.EASY_HOME = home;
  process.env.EASY_STATE_DIR = join(home, "state");
  mkdirSync(join(home, ".openclaw"), { recursive: true });
  resetSearchIndexForTest();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.EASY_HOME;
  else process.env.EASY_HOME = previousHome;
  if (previousState === undefined) delete process.env.EASY_STATE_DIR;
  else process.env.EASY_STATE_DIR = previousState;
  rmSync(home, { recursive: true, force: true });
});

describe("role directories (C3)", () => {
  it("routes each role's skills to its own destination and nowhere else", async () => {
    buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    for (const role of ["main", "worker", "coordinator", "sandbox"]) {
      const name = `role-skill-${role}`;
      expect(
        existsSync(easyConfigHomePath(`skills-${role}`, name, "SKILL.md")),
        `${name} should be in skills-${role}`,
      ).toBe(true);
      // Control: a role skill must NOT land in the universal directory, where
      // every agent would see it.
      expect(existsSync(easyConfigHomePath("skills", name, "SKILL.md"))).toBe(false);
    }
    // Control the other way: a universal skill did land universally.
    expect(existsSync(easyConfigHomePath("skills", "skill-router", "SKILL.md"))).toBe(true);
  });

  it("keeps children out of the universal directory and the search index", async () => {
    buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(easyConfigHomePath("skill-data", "child-0", "SKILL.md"))).toBe(true);
    expect(existsSync(easyConfigHomePath("skills", "child-0", "SKILL.md"))).toBe(false);
    const names = getSearchIndex().map((s) => s.name);
    expect(names).toContain("universal-0");
    expect(names).not.toContain("child-0");
  });
});

describe("the hybrid prune (C4)", () => {
  it("is full-set for children: an unlisted child goes, a listed one stays", async () => {
    buildBundle();
    const stale = installed(easyConfigHomePath("skill-data"), "child-gone-from-the-build");
    const kept = installed(easyConfigHomePath("skill-data"), "child-3");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("is retired-list-only for the universal dir, so operator content survives", async () => {
    buildBundle({ retired: ["retired-universal"] });
    const retired = installed(easyConfigHomePath("skills"), "retired-universal");
    // A forge pack or an operator-authored skill: NOT in the bundle, and it must
    // survive. This is the difference between the two prune strategies.
    const operator = installed(easyConfigHomePath("skills"), "operator-authored-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(retired)).toBe(false);
    expect(existsSync(operator)).toBe(true);
  });

  it("removes a universal shadow of a current child so the child resolves", async () => {
    buildBundle();
    const shadow = installed(easyConfigHomePath("skills"), "child-7");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(shadow)).toBe(false);
    expect(existsSync(easyConfigHomePath("skill-data", "child-7", "SKILL.md"))).toBe(true);
  });

  it("is retired-list-only for role dirs too", async () => {
    buildBundle({ retiredRole: ["retired-role-skill"] });
    const retired = installed(easyConfigHomePath("skills-main"), "retired-role-skill");
    const kept = installed(easyConfigHomePath("skills-main"), "operator-role-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(existsSync(retired)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("checks every candidate at once rather than one after another (#878's boot)", async () => {
    // Twenty-odd checks in a row, each waiting its turn on a loop the rest of
    // the boot was holding, were 4 to 5 s of wall on ai.host.example.com for a prune
    // that removed nothing. Four role dirs times two retired names is eight
    // candidates before the child-data ones.
    buildBundle({ retiredRole: ["old-a", "old-b"] });
    const staleChild = installed(easyConfigHomePath("skill-data"), "agency-old");
    const keptRole = installed(easyConfigHomePath("skills-main"), "old-a");
    inFlight.track = (call, file) => call === "access" && !file.startsWith(bundle);

    await ensureOrchestrationSkills(log, [bundle]);

    expect(inFlight.max).toBeGreaterThanOrEqual(8);
    // What it removes is unchanged: the stale child and the retired role skill.
    expect(existsSync(staleChild)).toBe(false);
    expect(existsSync(keptRole)).toBe(false);
  });

  it("skips the whole prune when the index looks unhealthy", async () => {
    // The guard that stops a truncated or half-written index deleting the
    // instance's skills. Below 50 universal / 20 children, nothing is pruned.
    const skills = [ship(join(bundle, "skills"), "skill-router", "universal")];
    writeFileSync(
      join(bundle, "skills-index.json"),
      JSON.stringify({ version: 1, retired: ["retired-universal"], skills }),
      "utf8",
    );
    const retired = installed(easyConfigHomePath("skills"), "retired-universal");

    await ensureOrchestrationSkills(log, [bundle]);

    // Named in `retired`, and still here: the health guard refused to run.
    expect(existsSync(retired)).toBe(true);
  });
});

describe("the orphan and custom merges (C6)", () => {
  it("re-indexes a non-bundled skill sitting in the universal dir", async () => {
    buildBundle();
    installed(easyConfigHomePath("skills"), "forge-pack-skill");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(getSearchIndex().map((s) => s.name)).toContain("forge-pack-skill");
  });

  it("lets a custom skill override a same-named orphan", async () => {
    buildBundle();
    installed(easyConfigHomePath("skills"), "same-name");
    mkdirSync(join(resolveEasyCustomSkillsDir(), "same-name"), { recursive: true });
    writeFileSync(
      join(resolveEasyCustomSkillsDir(), "same-name", "SKILL.md"),
      body("same-name", "the custom copy wins"),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    const entries = getSearchIndex().filter((s) => s.name === "same-name");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.description).toBe("the custom copy wins");
  });

  it("indexes a custom skill that has no bundled counterpart", async () => {
    buildBundle();
    mkdirSync(join(resolveEasyCustomSkillsDir(), "operator-custom"), { recursive: true });
    writeFileSync(
      join(resolveEasyCustomSkillsDir(), "operator-custom", "SKILL.md"),
      body("operator-custom", "only in custom-skills"),
      "utf8",
    );

    await ensureOrchestrationSkills(log, [bundle]);

    expect(getSearchIndex().map((s) => s.name)).toContain("operator-custom");
  });
});

describe("the search index", () => {
  it("is built from the bundle and searchable by stem", async () => {
    buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    // 60 universal + 4 role skills; children are excluded by design.
    expect(getSearchIndex().length).toBeGreaterThanOrEqual(60);
    const hits = await searchSkills("universal", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.name.startsWith("universal-"))).toBe(true);
  });

  it("copies several skills at once, and every one of them arrives (#878's boot)", async () => {
    // One after another, the ~430 copies of an upgrade boot were thousands of
    // awaits in a row: 24 s of wall on ai.host.example.com at 0.3.266, the last step
    // the readiness marker waited for.
    buildBundle();
    const synced = dirname(easyConfigHomePath("skills"));
    inFlight.track = (call, file) => call === "readFile" && file.startsWith(synced) && file.endsWith("SKILL.md");

    await ensureOrchestrationSkills(log, [bundle]);

    expect(inFlight.max).toBe(SKILL_SYNC_CONCURRENCY);
    for (let i = 0; i < 59; i += 1) {
      expect(existsSync(join(easyConfigHomePath("skills"), `universal-${i}`, "SKILL.md"))).toBe(true);
    }
    for (let i = 0; i < 25; i += 1) {
      expect(existsSync(join(easyConfigHomePath("skill-data"), `child-${i}`, "SKILL.md"))).toBe(true);
    }
  });

  it("writes the sync marker so a restart skips the per-file sync", async () => {
    buildBundle();
    await ensureOrchestrationSkills(log, [bundle]);

    const marker = join(home, "state", "migrations", "skills-synced.hash");
    expect(existsSync(marker)).toBe(true);
    const hash = readFileSync(marker, "utf8").trim();
    expect(hash).toMatch(/^[0-9a-f]{32}$/);

    // A second run with the same bundle leaves the same hash: the bundle did
    // not change, so nothing re-synced.
    await ensureOrchestrationSkills(log, [bundle]);
    expect(readFileSync(marker, "utf8").trim()).toBe(hash);
  });
});
