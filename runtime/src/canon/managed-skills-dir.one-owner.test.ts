import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANAGED_SKILLS_DIRNAME, resolveEasyManagedSkillsDir } from "./paths.js";

/**
 * One owner for "where the managed skills root is": `resolveEasyManagedSkillsDir`.
 *
 * The defect this exists to prevent is a fourth resolver, and the cost is not a
 * crash. Before #751 the fact was stated at seven sites under two different
 * ROOTS, and the split was invisible on every dev box: the catalogue resolved
 * the config home and worked, while the old workspace loader, the
 * `skills.status` listing and the change watcher joined `"skills"` onto the
 * runtime's `CONFIG_DIR` -- the STATE dir wherever `EASY_STATE_DIR` is set,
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
  "backup/pack-skills.ts",
  "backup/apply-skills.ts",
  "events/init.ts",
] as const;

/**
 * The shapes a hand-rolled copy actually takes. The first two are the #751 bug
 * itself -- the WRONG root. The last two are the right root restated, which is
 * how the wrong one gets written next: a reader copying a neighbouring line has
 * no resolver to copy instead.
 */
const FORBIDDEN = [
  {
    name: "the managed root off the runtime's CONFIG_DIR (the state dir on a tenant)",
    pattern: /(?:join|resolve)\s*\(\s*(?:CONFIG_DIR|resolveConfigDir\s*\([^)]*\))\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off the state dir",
    pattern:
      /easyStatePath\s*\(\s*["'`]skills["'`]|(?:join|resolve)\s*\(\s*(?:resolveEasyStateDir|resolveStateDir)\s*\([^)]*\)\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off the config home, restated",
    pattern:
      /easyConfigHomePath\s*\(\s*["'`]skills["'`]|(?:join|resolve)\s*\(\s*(?:resolveEasyConfigHome|easyConfigHomeUnder)\s*\([^)]*\)\s*,\s*["'`]skills["'`]/,
  },
  {
    name: "the managed root off a local config-home helper",
    pattern: /(?:join|resolve)\s*\(\s*(?:skillsHome|configHome)\s*\(\s*\)\s*,\s*["'`]skills["'`]/,
  },
] as const;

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
      '  const dir = easyStatePath("skills");',
      '  const skillsDir = easyConfigHomePath("skills");',
      '    { ref: { kind: "bundled" }, rootDir: path.join(skillsHome(), "skills") },',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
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
      '  const childSkillsDir = easyConfigHomePath("skill-data");',
      "  return easyConfigHomePath(`skills-${role}`);",
      '  paths.push(path.join(os.homedir(), ".agents", "skills"));',
    ]) {
      for (const rule of FORBIDDEN) {
        expect(rule.pattern.test(line), `${rule.name} matched "${line.trim()}"`).toBe(false);
      }
    }
  });

  it("finds no module under runtime/src carrying its own copy", () => {
    const offences: string[] = [];
    for (const file of collectSources()) {
      const relative = path.relative(runtimeSrc, file).split(path.sep).join("/");
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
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
    }
    expect(offences).toEqual([]);
  });

  it("keeps every listed consumer importing the canon resolver", () => {
    const missing = CONSUMERS.filter((relative) => !readConsumer(relative).includes("resolveEasyManagedSkillsDir"));
    expect(missing).toEqual([]);
  });
});

describe("what the resolver answers", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["EASY_STATE_DIR", "OPENCLAW_STATE_DIR", "EASY_HOME", "OPENCLAW_HOME", "HOME"];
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
    fs.mkdirSync(path.join(home, ".openclaw", MANAGED_SKILLS_DIRNAME), { recursive: true });
    process.env.HOME = home;
    delete process.env.EASY_HOME;
    delete process.env.OPENCLAW_HOME;
    process.env.EASY_STATE_DIR = stateDir;

    const resolved = resolveEasyManagedSkillsDir();
    expect(resolved).toBe(path.join(home, ".openclaw", MANAGED_SKILLS_DIRNAME));
    expect(resolved.startsWith(stateDir)).toBe(false);
  });

  it("answers the same directory on bare metal, where there is no state dir override", () => {
    const home = makeTempDir("managed-skills-home-");
    fs.mkdirSync(path.join(home, ".openclaw", MANAGED_SKILLS_DIRNAME), { recursive: true });
    process.env.HOME = home;
    delete process.env.EASY_HOME;
    delete process.env.OPENCLAW_HOME;
    delete process.env.EASY_STATE_DIR;
    delete process.env.OPENCLAW_STATE_DIR;

    expect(resolveEasyManagedSkillsDir()).toBe(path.join(home, ".openclaw", MANAGED_SKILLS_DIRNAME));
  });

  it("resolves at call time, so a moved root is seen without a restart", () => {
    // `CONFIG_DIR` froze the answer at import. That is why nothing could be
    // pinned about it, and why the live fix needed a process restart.
    const first = makeTempDir("managed-skills-home-a-");
    const second = makeTempDir("managed-skills-home-b-");
    delete process.env.EASY_HOME;
    delete process.env.OPENCLAW_HOME;
    process.env.HOME = first;
    const a = resolveEasyManagedSkillsDir();
    process.env.HOME = second;
    const b = resolveEasyManagedSkillsDir();
    expect(a).not.toBe(b);
    expect(b.startsWith(second)).toBe(true);
  });

  it("takes an explicit env rather than the ambient one", () => {
    const home = makeTempDir("managed-skills-home-");
    expect(resolveEasyManagedSkillsDir({ HOME: home } as NodeJS.ProcessEnv)).toBe(
      path.join(home, ".easy", MANAGED_SKILLS_DIRNAME),
    );
  });
});
