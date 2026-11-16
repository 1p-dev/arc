import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const mainSkills = path.join(repoRoot, "runtime", "assets", "skills-agent", "main");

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
  "agent-create",
  "agent-create-worker",
  "agent-create-sandboxed",
  "agent-manage-worker",
  "agent-manage-sandboxed",
  "agent-tune-sandboxed",
  "agent-tools-sandboxed",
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
    for (const stale of ["sandboxed-agent", "sandbox-tune", "create-agent", "manage-sandbox-tools"]) {
      expect(existsSync(path.join(repoRoot, "runtime", "assets", "skills", stale)), `${stale} moved`).toBe(false);
      expect(existsSync(path.join(mainSkills, stale)), `${stale} renamed`).toBe(false);
    }
  });

  it("force-loads agent-router into forge sessions, not a retired name", () => {
    // The force-load moved home with the prompt hooks: skill-injections.ts is
    // where forge sessions get their skills by name now.
    const builder = readFileSync(
      path.join(repoRoot, "runtime", "src", "agents", "prompt", "skill-injections.ts"), "utf8");
    // Source pins tolerate the formatter's line breaks: the assertion is about
    // the names, not the whitespace between them.
    expect(builder).toMatch(/const forgeSkillNames = \[\s*"agent-router",\s*"forge",?\s*\]/);
    expect(builder).not.toContain('"create-agent"');

    // main's hints are its agent profile's, in the profile table.
    const profiles = readFileSync(
      path.join(repoRoot, "runtime", "src", "agents", "agent-profiles", "table.ts"), "utf8");
    // main no longer hints agent-router: nano-main-router (force-loaded) names
    // it, and a hint only exists where nothing force-loaded names the skill
    // (6d96d6291); since 84fe30ecb main's own list is the common hints alone.
    // The forge force-load above is the one home that matters.
    const mainProfile = profiles.slice(profiles.indexOf("  main: {"), profiles.indexOf("  coordinator: {"));
    expect(mainProfile).toMatch(/hintedSkills: \[\.\.\.COMMON_HINTS\]/);
    expect(mainProfile).not.toContain('"agent-router"');
  });

  it("retires every old name so installed copies get pruned", () => {
    const indexBuilder = readFileSync(
      path.join(repoRoot, "runtime", "scripts", "build-skills-index.mjs"), "utf8");
    for (const retired of [
      "create-agent",
      "sandboxed-agent",
      "sandbox-tune",
      "manage-sandbox-tools",
    ]) {
      expect(indexBuilder).toContain(`"${retired}",`);
    }
  });

  it("routes creation through the router and loads both halves per fork", () => {
    const router = skillBody("agent-router");
    expect(router).toContain("agent-create");
    expect(router).toContain("agent-create-sandboxed");
    expect(router).toContain("agent-manage-sandboxed");
    expect(router).toContain("agent-create-worker");
    expect(router).toContain("agent-manage-worker");
    // Routing to it is main's alone -- see the shared-router test below.
  });

  it("keeps the router a map, not a manual", () => {
    // The router says WHICH skills a task needs; mechanics belong to the
    // skills it names, or it grows back into the monolith it replaced.
    const router = skillBody("agent-router");
    expect(router.split("\n").length).toBeLessThan(160);
    for (const mechanic of ["agent_forge({", "project_current({", "panel_command"]) {
      expect(router, `router should not inline ${mechanic}`).not.toContain(mechanic);
    }
    // ...and the mechanics it shed are in the shared create skill.
    const create = skillBody("agent-create");
    expect(create).toContain("panel_command");
    expect(create).toMatch(/identity fields/i);
  });

  it("keeps the agent lifecycle route off the shared worker router", () => {
    // nano-common-router is force-loaded into EVERY trusted agent; agent-router
    // is main-only, so routing workers there points them at a skill they cannot
    // act on. The route belongs in nano-main-router.
    const common = readFileSync(
      path.join(repoRoot, "runtime", "assets", "skill-data", "nano-common-router", "SKILL.md"), "utf8");
    expect(common).not.toContain("`agent-router`");
    expect(common).toContain("only main does that");
    // The router map moved to the searchable `common-router` (2026-11-07),
    // which any agent can find: it keeps the route off too.
    const commonMap = readFileSync(
      path.join(repoRoot, "runtime", "assets", "skills", "common-router", "SKILL.md"), "utf8");
    expect(commonMap).not.toContain("`agent-router`");
    expect(commonMap).toContain("`agent-sandboxed-explain`");

    const mainRouter = readFileSync(
      path.join(mainSkills, "nano-main-router", "SKILL.md"), "utf8");
    expect(mainRouter).toContain("`agent-router`");
  });

  it("makes the sandbox explanation universal, with the authority boundary stated", () => {
    const explain = readFileSync(
      path.join(repoRoot, "runtime", "assets", "skills", "agent-sandboxed-explain", "SKILL.md"), "utf8");
    expect(explain).toContain("name: agent-sandboxed-explain");
    // Universal + searchable: no child-only frontmatter.
    expect(explain).not.toContain("disable-model-invocation");
    expect(explain).not.toContain("parent:");
    expect(explain).toMatch(/Only main can create/i);
    expect(existsSync(path.join(repoRoot, "runtime", "assets", "skill-data", "sandboxed-agent-explain"))).toBe(false);
  });

  it("names only channel-connect skills that exist", () => {
    // A skill referenced by name but absent fails as `skills_load` "missed:",
    // and the agent improvises the config by hand. telegram-connect was
    // referenced from four skills while not existing at all.
    const skillRoots = [
      path.join(repoRoot, "runtime", "assets", "skills"),
      path.join(repoRoot, "runtime", "assets", "skill-data"),
      mainSkills,
    ];
    const exists = (name: string) =>
      skillRoots.some((r) => existsSync(path.join(r, name, "SKILL.md")));
    for (const channel of ["telegram-connect", "whatsapp-connect", "email-connect", "slack-connect"]) {
      expect(exists(channel), `${channel} is referenced by the agent skills`).toBe(true);
    }
    // The jailed-agent manage skill must carry the account-vs-binding split:
    // an account without a binding sends customers to the default agent.
    const manage = skillBody("agent-manage-sandboxed");
    expect(manage).toMatch(/binding/i);
    expect(manage).toContain("agent-verify");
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
      path.join(repoRoot, "runtime", "assets", d));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "SKILL.md") {
          const body = readFileSync(full, "utf8");
          if (
            /\bsandbox-tune\b|\bcreate-agent\b|(?<!agent-)\bsandboxed-agent\b|\bsandboxed-agent-explain\b|\bmanage-sandbox-tools\b/.test(
              body,
            )
          ) {
            offenders.push(path.relative(repoRoot, full));
          }
        }
      }
    };
    for (const r of roots) walk(r);
    expect(offenders).toEqual([]);
  });
});
