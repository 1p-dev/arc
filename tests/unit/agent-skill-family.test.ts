import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const mainSkills = path.join(repoRoot, "plugin", "skills-agent", "main");

/**
 * The agent-skill family: agent-router plus its children, all main-scoped and
 * all `agent-` prefixed (2026-08-18 split of the 745-line create-agent).
 *
 * Two halves have to stay in step and live in different files, which is
 * exactly how the old create-agent references rotted:
 *  - the forge session force-loads skills BY NAME in prompt-builder.ts, so a
 *    rename there is silent until an operator presses New Agent;
 *  - a renamed skill needs a RETIRED entry or stale copies linger on every
 *    installed instance.
 */
const FAMILY = [
  "agent-router",
  "agent-create-worker",
  "agent-create-sandboxed",
  "agent-manage-worker",
  "agent-manage-sandboxed",
  "agent-tune-sandboxed",
  "agent-sandboxed",
  "agent-memory-setup",
  "agent-verify",
  "agent-delete",
];

function skillBody(name: string): string {
  return readFileSync(path.join(mainSkills, name, "SKILL.md"), "utf8");
}

describe("agent skill family", () => {
  it("keeps every member main-scoped, agent-prefixed, and self-naming", () => {
    for (const name of FAMILY) {
      const file = path.join(mainSkills, name, "SKILL.md");
      expect(existsSync(file), `${name} must live under skills-agent/main`).toBe(true);
      expect(skillBody(name)).toContain(`name: ${name}`);
    }
    // Nothing in the family left behind in the universal or child trees.
    for (const stale of ["sandboxed-agent", "sandbox-tune", "create-agent"]) {
      expect(existsSync(path.join(repoRoot, "plugin", "skills", stale)), `${stale} moved`).toBe(false);
      expect(existsSync(path.join(mainSkills, stale)), `${stale} renamed`).toBe(false);
    }
  });

  it("force-loads agent-router into forge sessions, not a retired name", () => {
    const builder = readFileSync(
      path.join(repoRoot, "plugin", "src", "hooks", "prompt-builder.ts"), "utf8");
    expect(builder).toContain('const forgeSkillNames = ["agent-router", "forge"]');
    expect(builder).not.toContain('"create-agent"');

    const promptConfig = readFileSync(
      path.join(repoRoot, "plugin", "src", "prompt-config.ts"), "utf8");
    expect(promptConfig).toContain('main: ["agent-router"');
  });

  it("retires the three old names so installed copies get pruned", () => {
    const indexBuilder = readFileSync(
      path.join(repoRoot, "plugin", "scripts", "build-skills-index.mjs"), "utf8");
    for (const retired of ["create-agent", "sandboxed-agent", "sandbox-tune"]) {
      expect(indexBuilder).toContain(`"${retired}",`);
    }
  });

  it("routes creation through the router and loads both halves per fork", () => {
    const router = skillBody("agent-router");
    expect(router).toContain("agent-create-sandboxed");
    expect(router).toContain("agent-manage-sandboxed");
    expect(router).toContain("agent-create-worker");
    expect(router).toContain("agent-manage-worker");
    // The nano router -- force-loaded into every agent every turn -- must point here.
    const nano = readFileSync(
      path.join(repoRoot, "plugin", "skill-data", "nano-common-router", "SKILL.md"), "utf8");
    expect(nano).toContain("`agent-router`");
    expect(nano).not.toContain("`create-agent`");
  });

  it("keeps the sandbox security posture stated where builds and changes happen", () => {
    // Public-facing by default; diagnostic mode is operator-asked and goes
    // off the air first. Both halves, or a build can quietly ship a
    // self-disclosing bot on a live channel.
    const create = skillBody("agent-create-sandboxed");
    expect(create).toContain("public-facing");
    expect(create).toMatch(/no channel binding/i);
    const manage = skillBody("agent-manage-sandboxed");
    expect(manage).toMatch(/diagnostic/i);
    expect(manage).toContain("comms-router");
  });

  it("leaves no dangling references to the retired names anywhere in the skill tree", () => {
    const roots = ["skills", "skills-agent", "skill-data"].map((d) =>
      path.join(repoRoot, "plugin", d));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "SKILL.md") {
          const body = readFileSync(full, "utf8").replace(/sandboxed-agent-explain/g, "");
          if (/\bsandbox-tune\b|\bcreate-agent\b|(?<!agent-)\bsandboxed-agent\b/.test(body)) {
            offenders.push(path.relative(repoRoot, full));
          }
        }
      }
    };
    for (const r of roots) walk(r);
    expect(offenders).toEqual([]);
  });
});
