import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANAGED_SKILLS_DIRNAME, resolvePlayerOneManagedSkillsDir } from "./paths.js";

/**
 * One owner for "where the managed skills root is": `resolvePlayerOneManagedSkillsDir`.
 *
 * The defect this exists to prevent is a fourth resolver, and the cost is not a
 * crash. Before #751 the fact was stated at seven sites under two different
 * ROOTS, and the split was invisible on every dev box: the catalogue resolved
 * the config home and worked, while the old workspace loader, the
 * `skills.status` listing and the change watcher joined `"skills"` onto the
 * runtime's `CONFIG_DIR` -- the STATE dir wherever `PLAYER_ONE_STATE_DIR` is set,
 * which is every container deploy. Those three read `/data/state/skills`, a
 * directory that is not there, and each answered "no skills" rather than
 * failing, so the admin pages rendered empty for as long as the split existed.
 *
 * Source-level, like `agent-write-only-workspace-files.one-owner.test.ts` and
 * `agent-local-resource-principal.one-owner.test.ts`, because "nobody re-derives
 * this" is not a claim any behavioural test can make: a fourth resolver added
 * tomorrow would pass every listing test written today, exactly as these three
 * did.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, "..");

/**
 * Every module that asks where the managed skills root is.
 *
 * Adding one is a deliberate edit, which is the point: a new reader of this
 * root should be a line here and not a silent second definition.
 */
const CONSUMERS = [
  "agents/skills/workspace.ts",
  "agents/skills-status.ts",
  "agents/skills/refresh.ts",
  "agents/skills/catalog/wiring.ts",
  "agents/skills/sync.ts",
  "agents/skills/visibility.ts",
  "agents/skills/resolution.ts",
  "agents/prompt/builder-hook.ts",
  "agents/tools/flowdown/flowdown-lint.ts",
  "agents/session-directives/flow-editor.ts",
  "backup/pack-skills.ts",
  "backup/apply-skills.ts",
  "events/init.ts",
] as const;

/**
 * The shapes a hand-rolled copy actually takes. The first two are the #751 bug
 * itself -- the WRONG root. The rest are the right root restated, which is how
 * the wrong one gets written next: a reader copying a neighbouring line has no
 * resolver to copy instead.
 *
 * Each resolver is matched through any local spelling, not just its exported
 * one. An import alias (`playerOneConfigHomePath as configHomePath`) or a plain
 * re-binding (`const configHomePath = playerOneConfigHomePath`) is a rename, not a
 * different fact, and three live modules were already written that way. Point
 * the same alias at the state dir and a guard keyed to the exported name would
 * have nothing to say -- which is the scenario this file exists for.
 */
const FORBIDDEN = [
  {
    name: "the managed root off the runtime's CONFIG_DIR (the state dir on a tenant)",
    pattern: /(?:join|resolve)\s*\(\s*(?:CONFIG_DIR|resolveConfigDir\s*\([^)]*\))\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off the state dir, under any spelling",
    pattern:
      /\b\w*[Ss]tatePath\s*\(\s*["'`]skills["'`]|(?:join|resolve)\s*\(\s*\w*(?:StateDir|stateDir)\s*\([^)]*\)\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off the config home, restated under any spelling",
    pattern:
      /\b\w*[Cc]onfigHomePath\s*\(\s*["'`]skills["'`]|(?:join|resolve)\s*\(\s*\w*(?:ConfigHome|configHome)\w*\s*\([^)]*\)\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off a local config-home helper",
    pattern: /(?:join|resolve)\s*\(\s*(?:skillsHome|configHome)\s*\(\s*\)\s*,\s*["'`]skills["'`]/,
  },
] as const;

/**
 * A root helper assigned to a local NAME, then joined with `"skills"` further
 * down. It spans two lines, so no single-line pattern can see it, and it is the
 * cheapest way to write a fourth resolver: move the assignment to
 * `resolveStateDir()` and every rule above stays silent while the value becomes
 * `/data/state/skills` on a tenant. `session-directives/flow-editor.ts` was
 * written in exactly this shape.
 */
const ROOT_ASSIGNMENT =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:CONFIG_DIR\b|resolveConfigDir|resolvePlayerOneStateDir|resolveStateDir|resolvePlayerOneConfigHome|playerOneConfigHomeUnder)/g;

/** The offending lines in one file's source, for the assigned-root shape. */
function localRootOffences(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(ROOT_ASSIGNMENT)) {
    names.add(match[1]);
  }
  if (names.size === 0) {
    return [];
  }
  const offences: string[] = [];
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      continue;
    }
    for (const name of names) {
      if (new RegExp(`(?:join|resolve)\\s*\\(\\s*${name}\\s*,\\s*["'\`]skills["'\`]`).test(line)) {
        offences.push(trimmed);
      }
    }
  }
  return offences;
}

/** Every `.ts` file under runtime/src, tests and the owner itself aside. */
function collectSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      if (full === path.join(runtimeSrc, "canon", "paths.ts")) {
        continue;
      }
      out.push(full);
    }
  };
  walk(runtimeSrc);
  return out;
}

function readConsumer(relative: string): string {
  const file = path.join(runtimeSrc, relative);
  const source = fs.readFileSync(file, "utf-8");
  // A by-path reader that silently read an empty or moved file would assert the
  // absence of an idiom from nothing at all.
  expect(source.length, `${relative} is empty or missing`).toBeGreaterThan(200);
  return source;
}

describe("the managed skills root has one owner", () => {
  it("catches each forbidden idiom in a synthetic line", () => {
    // The positive control. Without it a clean sweep below would be equally
    // consistent with four patterns that match nothing at all.
    const decoys = [
      '  const managedSkillsDir = opts?.managedSkillsDir ?? path.join(CONFIG_DIR, "skills");',
      '  const dir = playerOneStatePath("skills");',
      '  const skillsDir = playerOneConfigHomePath("skills");',
      '    { ref: { kind: "bundled" }, rootDir: path.join(skillsHome(), "skills") },',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
  });

  it("catches each forbidden idiom written under a local alias", () => {
    // The same four facts under the names three live modules actually used.
    // Without these the widened patterns would be indistinguishable from the
    // narrow ones that let `configHomePath("skills")` through.
    const aliased = [
      '  const managedSkillsDir = path.join(resolveConfigDir(env), "skills");',
      '  const dir = statePath("skills");',
      '  const skillsDir = configHomePath("skills");',
      '    rootDir: path.join(configHome(), "skills"),',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(aliased[index]), `${rule.name} missed its aliased spelling`).toBe(true);
    }
  });

  it("catches a root helper assigned to a name and joined further down", () => {
    // The positive control for the two-line shape, in both directions: the
    // right root written this way, and the wrong one, which is the reason the
    // rule exists at all.
    const rightRoot = [
      "export function buildFlowEditorDirective(sessionKey: string): string {",
      "  const playerOneHome = resolvePlayerOneConfigHome();",
      '  const flowRouterSkillPath = nodePath.join(playerOneHome, "skills", "flow-router", "SKILL.md");',
      "}",
    ].join("\n");
    const wrongRoot = [
      "function managedRoot(): string {",
      "  const root = resolveStateDir();",
      '  return path.join(root, "skills");',
      "}",
    ].join("\n");

    expect(localRootOffences(rightRoot)).toHaveLength(1);
    expect(localRootOffences(wrongRoot)).toHaveLength(1);
    // A join with any other name, or with no such assignment, is not this fact.
    expect(localRootOffences('const x = 1;\npath.join(workspaceDir, "skills");')).toEqual([]);
    expect(localRootOffences('const root = resolveStateDir();\npath.join(root, "projects");')).toEqual([]);
  });

  it("leaves the roots that are genuinely someone else's alone", () => {
    // These are not this fact. A workspace's own `skills/`, a project bundle
    // under the state dir and the sibling trees beside the managed root each
    // have their own owner, and a guard that swept them up would be uncheckable
    // noise within a week.
    for (const line of [
      '  const workspaceSkillsDir = path.resolve(workspaceDir, "skills");',
      '  rootDir: path.join(root, agentId, "skills"),',
      '  const projectsRoot = path.join(resolveStateDir(), "projects");',
      '  const childSkillsDir = playerOneConfigHomePath("skill-data");',
      "  return playerOneConfigHomePath(`skills-${role}`);",
      '  paths.push(path.join(os.homedir(), ".agents", "skills"));',
    ]) {
      for (const rule of FORBIDDEN) {
        expect(rule.pattern.test(line), `${rule.name} matched "${line.trim()}"`).toBe(false);
      }
    }
  });

  it("finds no module under runtime/src carrying its own copy", () => {
    // SCOPE: `runtime/src` and nothing else. A clean run says nothing about
    // `services/`, `scripts/`, `ops/` or `platform-tests/`, and the search
    // indexer held this same defect for as long as this guard has existed
    // (#751). A service that cannot import the canon needs its own pin.
    const offences: string[] = [];
    for (const file of collectSources()) {
      const relative = path.relative(runtimeSrc, file).split(path.sep).join("/");
      const source = fs.readFileSync(file, "utf-8");
      for (const line of source.split("\n")) {
        const trimmed = line.trim();
        // Comments narrate the wrong root on purpose -- the whole point of the
        // catalogue wiring's note is that CONFIG_DIR must not be used there.
        // What is banned is RESOLVING with it.
        if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
          continue;
        }
        for (const rule of FORBIDDEN) {
          if (rule.pattern.test(line)) {
            offences.push(`${relative}: ${rule.name} -- ${trimmed}`);
          }
        }
      }
      for (const offence of localRootOffences(source)) {
        offences.push(`${relative}: a root helper assigned to a name, then joined -- ${offence}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it("keeps every listed consumer importing the canon resolver", () => {
    const missing = CONSUMERS.filter((relative) => !readConsumer(relative).includes("resolvePlayerOneManagedSkillsDir"));
    expect(missing).toEqual([]);
  });
});

describe("what the resolver answers", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME", "PLAYER_ONE_HOME", "HOME"];
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is the config home's skills tree, never the state dir's", () => {
    // The tenant layout: a state dir that is a real directory with no skills in
    // it, and a config home that has them. Reading the state dir here is the
    // whole of #751.
    const home = makeTempDir("managed-skills-home-");
    const stateDir = makeTempDir("managed-skills-state-");
    fs.mkdirSync(path.join(home, ".1p", MANAGED_SKILLS_DIRNAME), { recursive: true });
    process.env.HOME = home;
    delete process.env.PLAYER_ONE_HOME;
    delete process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;

    const resolved = resolvePlayerOneManagedSkillsDir();
    expect(resolved).toBe(path.join(home, ".1p", MANAGED_SKILLS_DIRNAME));
    expect(resolved.startsWith(stateDir)).toBe(false);
  });

  it("answers the same directory on bare metal, where there is no state dir override", () => {
    const home = makeTempDir("managed-skills-home-");
    fs.mkdirSync(path.join(home, ".1p", MANAGED_SKILLS_DIRNAME), { recursive: true });
    process.env.HOME = home;
    delete process.env.PLAYER_ONE_HOME;
    delete process.env.PLAYER_ONE_HOME;
    delete process.env.PLAYER_ONE_STATE_DIR;
    delete process.env.PLAYER_ONE_STATE_DIR;

    expect(resolvePlayerOneManagedSkillsDir()).toBe(path.join(home, ".1p", MANAGED_SKILLS_DIRNAME));
  });

  it("resolves at call time, so a moved root is seen without a restart", () => {
    // `CONFIG_DIR` froze the answer at import. That is why nothing could be
    // pinned about it, and why the live fix needed a process restart.
    const first = makeTempDir("managed-skills-home-a-");
    const second = makeTempDir("managed-skills-home-b-");
    delete process.env.PLAYER_ONE_HOME;
    delete process.env.PLAYER_ONE_HOME;
    process.env.HOME = first;
    const a = resolvePlayerOneManagedSkillsDir();
    process.env.HOME = second;
    const b = resolvePlayerOneManagedSkillsDir();
    expect(a).not.toBe(b);
    expect(b.startsWith(second)).toBe(true);
  });

  it("takes an explicit env rather than the ambient one", () => {
    const home = makeTempDir("managed-skills-home-");
    expect(resolvePlayerOneManagedSkillsDir({ HOME: home } as NodeJS.ProcessEnv)).toBe(
      path.join(home, ".1p", MANAGED_SKILLS_DIRNAME),
    );
  });
});

/**
 * The search indexer is a separate service with its own build, so it cannot
 * import this canon. For a while it carried a COPY of the config-home rule
 * instead, and a copy with nothing pinning it is how #751 lived in that service
 * for its whole life while the runtime half was being fixed.
 *
 * A copy was the wrong answer even when it agreed with this file. It resolves
 * against the INDEXER's own container -- its home, its disk -- and answers
 * confidently with a directory the runtime has never written to, which then
 * reads as "no skills" rather than as an error. So the service is now TOLD
 * every root it reads, and what is pinned from here is the absence of any
 * resolution of its own. Source-level, the way `config-path.test.ts` pins the
 * container preflight.
 */
describe("the search indexer is told its roots rather than resolving them", () => {
  const configSourcePath = "../../../services/search-indexer/src/config.ts";
  const skillSourcePath = "../../../services/search-indexer/src/sources/player-one.ts";
  const source = fs.readFileSync(fileURLToPath(new URL(configSourcePath, import.meta.url)), "utf8");
  const skills = fs.readFileSync(fileURLToPath(new URL(skillSourcePath, import.meta.url)), "utf8");

  /** A home this process looks up for itself, under any of the usual spellings. */
  const OWN_HOME_LOOKUP = /\bos\s*\.\s*homedir\b|\bhomedir\s*\(\s*\)|process\.env\.HOME\b/;
  /** The config home's directory name written out by hand. */
  const CONFIG_HOME_SPELLING = /["'`]\.(?:easy|openclaw)["'`]/;

  it("catches both idioms in a synthetic line", () => {
    // The positive control. Without it a clean sweep below would be equally
    // consistent with two patterns that match nothing at all.
    expect(OWN_HOME_LOOKUP.test("  const home = homeDir?.trim() || os.homedir();")).toBe(true);
    expect(CONFIG_HOME_SPELLING.test('  const easy = path.join(home, ".1p");')).toBe(true);
    // And the shapes that are not this fact: the variable NAMES carry the old
    // brand, and the personal agents tree is a different directory entirely.
    expect(CONFIG_HOME_SPELLING.test('  requiredPath(env, "SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME")')).toBe(false);
    expect(CONFIG_HOME_SPELLING.test('  roots.add(path.join(params.homeDir, ".agents", "skills"));')).toBe(false);
  });

  it("looks up no home directory of its own", () => {
    // The indexer's container home has nothing to do with the runtime's, so a
    // lookup here can only be right by accident on a single-host install.
    for (const [name, text] of [
      [configSourcePath, source],
      [skillSourcePath, skills],
    ] as const) {
      expect(OWN_HOME_LOOKUP.test(text), `${name} resolves a home for itself`).toBe(false);
    }
  });

  it("carries no hand-written copy of the config home's directory name", () => {
    // This was a deliberate mirror of `resolvePreferredConfigHome` above, kept
    // as a bare-metal fallback. Two owners of one fact, and the copy is the one
    // that cannot be corrected from here.
    for (const [name, text] of [
      [configSourcePath, source],
      [skillSourcePath, skills],
    ] as const) {
      expect(CONFIG_HOME_SPELLING.test(text), `${name} spells the config home by hand`).toBe(false);
    }
  });

  it("requires the config home as a path the launcher supplies", () => {
    expect(source).toContain('requiredPath(env, "SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME")');
    expect(source).toContain("playerOneConfigHome");
  });

  it("takes the MANAGED skills root from the config home, never the state dir", () => {
    expect(skills).toContain('path.join(params.configHome, "skills")');
    // The #751 line itself. It indexed nothing on every container tenant.
    expect(skills).not.toContain('path.join(params.stateDir, "skills")');
  });

  it("is told that root by the deploy, next to the mount that provides it", () => {
    const compose = fs.readFileSync(
      fileURLToPath(new URL("../../../ops/deploy/docker-compose.yml", import.meta.url)),
      "utf8",
    );
    expect(compose).toContain("SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: /player-one");
    // The mount that used to prop up the wrong root, and was empty on a tenant.
    expect(compose).not.toContain("/state/skills:ro");
  });
});
