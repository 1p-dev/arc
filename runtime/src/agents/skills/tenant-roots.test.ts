import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { installSkill } from "../skills-install.js";
import { buildWorkspaceSkillStatus } from "../skills-status.js";
import { applySkillEnvOverrides } from "./env-overrides.js";
import { bumpSkillsInvalidationEpoch } from "./invalidation-epoch.js";
import { clearWorkspaceSkillCachesForTest, loadWorkspaceSkillEntries } from "./workspace.js";

/**
 * The container-tenant layout, laid out for real on disk (#751).
 *
 * A tenant sets `PLAYER_ONE_STATE_DIR=/data/state` and skills-sync writes under the
 * CONFIG HOME, so the two roots are different directories and only one of them
 * holds skills. Every reader here used to derive the managed root from the
 * runtime's `CONFIG_DIR`, which IS the state dir once that variable is set, and
 * read a path that does not exist -- so each answered "no skills" instead of
 * failing, and `/admin/skills` rendered empty while every agent loaded skills
 * normally. A dev box leaves the variable unset, where the two roots coincide,
 * which is why the fixture below has to build the split explicitly: no
 * assertion made on this machine's own layout can see the defect.
 */

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, extraFrontmatter: string[] = []): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(
    file,
    [
      "---",
      `name: ${name}`,
      `description: ${name} fixture.`,
      ...extraFrontmatter,
      "---",
      "",
      `Body of ${name}.`,
      "",
    ].join("\n"),
    "utf-8",
  );
  return file;
}

type Tenant = {
  home: string;
  configHome: string;
  managedDir: string;
  customDir: string;
  stateDir: string;
  workspaceDir: string;
};

/**
 * `PLAYER_ONE_STATE_DIR` at a directory that EXISTS and holds no `skills/`, beside a
 * config home that holds `skills/` and `custom-skills/`. A state dir that were
 * merely absent would let a reader pass for the wrong reason.
 */
function makeTenant(): Tenant {
  const root = makeTempRoot("tenant-skill-roots-");
  const home = path.join(root, "home");
  const configHome = path.join(home, ".1p");
  const managedDir = path.join(configHome, "skills");
  const customDir = path.join(configHome, "custom-skills");
  const stateDir = path.join(root, "data", "state");
  const workspaceDir = path.join(configHome, "workspaces", "main");
  for (const dir of [managedDir, customDir, workspaceDir, path.join(stateDir, "agents")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { home, configHome, managedDir, customDir, stateDir, workspaceDir };
}

/** The tenant's environment, plus the two roots that must not leak in from this box. */
function enterTenant(tenant: Tenant, opts?: { stateDir?: boolean }): void {
  vi.stubEnv("HOME", tenant.home);
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", opts?.stateDir === false ? "" : tenant.stateDir);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", "");
  // The shipped tree and the bundled plugins are their own roots; an empty one
  // each keeps this file's assertions about the MANAGED root.
  vi.stubEnv("PLAYER_ONE_BUNDLED_SKILLS_DIR", makeTempRoot("tenant-skill-bundled-"));
  vi.stubEnv("PLAYER_ONE_BUNDLED_PLUGINS_DIR", path.join(tenant.stateDir, "no-such-bundled-plugins"));
}

function skillNames(entries: Array<{ skill: { name: string } }>): string[] {
  return entries.map((entry) => entry.skill.name);
}

beforeEach(() => {
  clearWorkspaceSkillCachesForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearWorkspaceSkillCachesForTest();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the managed skills root on a container tenant", () => {
  it("resolves under the config home while the state dir holds no skills", () => {
    const tenant = makeTenant();
    enterTenant(tenant);

    expect(resolvePlayerOneManagedSkillsDir()).toBe(tenant.managedDir);
    expect(fs.existsSync(path.join(tenant.stateDir, "skills"))).toBe(false);
  });

  it("gives the old loader the managed skills, with no root passed in", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.managedDir, "tenant-managed");

    // No `managedSkillsDir` option: the default is the whole point.
    const entries = loadWorkspaceSkillEntries(tenant.workspaceDir);

    expect(skillNames(entries)).toContain("tenant-managed");
    const managed = entries.find((entry) => entry.skill.name === "tenant-managed");
    expect(managed?.skill.filePath).toBe(path.join(tenant.managedDir, "tenant-managed", "SKILL.md"));
    expect(managed?.skill.sourceInfo.source).toBe("player-one-managed");
  });

  it("lists them through the real status builder, with the root it names on the wire", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.managedDir, "tenant-managed");

    const report = buildWorkspaceSkillStatus(tenant.workspaceDir);

    expect(report.managedSkillsDir).toBe(tenant.managedDir);
    expect(report.skills.map((entry) => entry.name)).toContain("tenant-managed");
  });

  it("reaches the configured extra dirs, which is where custom-skills arrive", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.customDir, "tenant-custom");
    const config = { skills: { load: { extraDirs: [tenant.customDir] } } } as unknown as PlayerOneConfig;

    const entries = loadWorkspaceSkillEntries(tenant.workspaceDir, { config });

    expect(skillNames(entries)).toContain("tenant-custom");
  });

  it("carries a per-skill env override from config into a run", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.managedDir, "tenant-managed");
    const config = {
      skills: { entries: { "tenant-managed": { env: { TENANT_SKILL_MODE: "from-config" } } } },
    } as unknown as PlayerOneConfig;

    const entries = loadWorkspaceSkillEntries(tenant.workspaceDir, { config });
    expect(skillNames(entries)).toContain("tenant-managed");

    const restore = applySkillEnvOverrides({ skills: entries, config });
    try {
      // Without the managed skill in `entries` there is nothing to key the
      // override on, so a run on a tenant never saw it -- silently, because an
      // absent override looks exactly like a skill that configures none.
      expect(process.env.TENANT_SKILL_MODE).toBe("from-config");
    } finally {
      restore();
    }
    expect(process.env.TENANT_SKILL_MODE).toBeUndefined();
  });

  it("lets install resolve a managed skill by name", async () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.managedDir, "tenant-managed");

    const found = await installSkill({
      workspaceDir: tenant.workspaceDir,
      skillName: "tenant-managed",
      installId: "no-such-installer",
    });
    // The name RESOLVED: it got as far as looking for the installer. The
    // refusal that matters is the other one, and it is what a tenant got for
    // every managed skill it owns.
    expect(found.ok).toBe(false);
    expect(found.message).toBe("Installer not found: no-such-installer");

    const missing = await installSkill({
      workspaceDir: tenant.workspaceDir,
      skillName: "not-installed-anywhere",
      installId: "no-such-installer",
    });
    expect(missing.message).toBe("Skill not found: not-installed-anywhere");
  });
});

describe("the shared skill-source cache and a root that was not there", () => {
  it("does not hold an empty answer for a missing root once the root appears", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    fs.rmSync(tenant.managedDir, { recursive: true, force: true });

    const first = loadWorkspaceSkillEntries(tenant.workspaceDir);
    expect(skillNames(first)).not.toContain("late-arrival");

    writeSkill(tenant.managedDir, "late-arrival");

    // No epoch bump, no refresh, no restart. Nothing bumps the epoch when a
    // DIRECTORY appears: chokidar 5 handed a path that does not exist yet
    // produces no event when it later does, which was probed against the
    // installed version rather than assumed. So a memoised empty answer would
    // still be the answer here, which is what the reporter saw survive their
    // fix until they restarted.
    const second = loadWorkspaceSkillEntries(tenant.workspaceDir);
    expect(skillNames(second)).toContain("late-arrival");
  });

  it("still memoises a root that exists, and still re-reads it on an epoch bump", () => {
    const tenant = makeTenant();
    enterTenant(tenant);
    writeSkill(tenant.managedDir, "already-there");

    const first = loadWorkspaceSkillEntries(tenant.workspaceDir);
    const firstEntry = first.find((entry) => entry.skill.name === "already-there");
    expect(firstEntry).toBeDefined();

    writeSkill(tenant.managedDir, "added-later");
    const cached = loadWorkspaceSkillEntries(tenant.workspaceDir);
    // The memo is load-bearing: this is the walk a 23-agent tenant pays per
    // agent, and the pin stops the #751 fix turning it off by accident.
    expect(skillNames(cached)).not.toContain("added-later");
    expect(cached.find((entry) => entry.skill.name === "already-there")?.skill).toBe(firstEntry?.skill);

    // The invalidation `refreshSkillIndex` now performs.
    bumpSkillsInvalidationEpoch();

    expect(skillNames(loadWorkspaceSkillEntries(tenant.workspaceDir))).toContain("added-later");
  });
});

describe("a bare-metal box, where the two roots are one directory", () => {
  it("answers exactly as it did before, with no state dir set", () => {
    const tenant = makeTenant();
    enterTenant(tenant, { stateDir: false });
    writeSkill(tenant.managedDir, "bare-metal-managed");

    // The config home IS the state dir here, which is the layout every dev box
    // and every mai deploy has, and the answer must be the one it always gave.
    expect(resolvePlayerOneManagedSkillsDir()).toBe(tenant.managedDir);

    const report = buildWorkspaceSkillStatus(tenant.workspaceDir);
    expect(report.managedSkillsDir).toBe(tenant.managedDir);
    expect(report.skills.map((entry) => entry.name)).toContain("bare-metal-managed");
  });
});
