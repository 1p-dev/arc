import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

describe("nano common router", () => {
  it("separates connecting credentials from using existing Vault items", () => {
    const nano = readFileSync(join(root, "runtime/assets/skill-data/nano-common-router/SKILL.md"), "utf8");
    const vault = readFileSync(join(root, "runtime/assets/skills/vault-router/SKILL.md"), "utf8");

    expect(nano).toContain(
      "Connect / hook up / authenticate an account, or store an API key / secret → `connect-credentials-router`.",
    );
    expect(nano).toContain(
      "Find or use an existing Vault item, saved credential, API key, secret, password, secure note, or `vault:{...}` reference; request Vault access or change a Vault grant → `vault-router`.",
    );
    expect(nano).not.toContain("`vault-use`");
    expect(vault).toContain(
      "Create, search, list, use or import an item; understand references; request or manage durable assignment | `vault-use`",
    );
  });
});

// #767: main began a paid-media intake itself although the team page routed that
// work to a specialist. The rule lives in nano-team (one home); the router, which
// is what the model reads at intake, sends it there before any domain router.
describe("team first at intake (#767)", () => {
  const router = readFileSync(join(root, "runtime/assets/skill-data/nano-common-router/SKILL.md"), "utf8");
  const team = readFileSync(join(root, "runtime/assets/skill-data/nano-team/SKILL.md"), "utf8");
  const management = readFileSync(join(root, "runtime/assets/skill-data/team-management/SKILL.md"), "utf8");
  const body = (text: string) => text.slice(text.indexOf("\n---", 3) + 4);

  it("the router sends team members to the Team section before any domain router", () => {
    const teamFirst = router.indexOf("**Team first.**");
    expect(teamFirst).toBeGreaterThan(-1);
    expect(teamFirst).toBeLessThan(router.indexOf("Ordinary questions and focused one-off work go straight"));
    expect(teamFirst).toBeLessThan(router.indexOf("- Make or process media"));
    const line = router.slice(teamFirst, router.indexOf("\n", teamFirst));
    expect(line).toContain("Team section");
    // One line, and the rule itself stays in nano-team.
    expect(line.length).toBeLessThan(260);
  });

  it("nano-team checks team-skill before specialist work starts, and main is not exempt", () => {
    expect(team).toContain("**Team first.**");
    expect(team).not.toContain("asked for work outside your role");
    expect(team).toContain("for main any specialist work");
    for (const kind of ["ads and campaigns", "media", "paid generation"]) expect(team).toContain(kind);
    expect(team).toContain("before any intake question, domain skill or action");
    expect(team).toContain("main heads every team");
    // Kept: the model choice stays with routing, and unattended runs do not re-route.
    expect(team).toContain("leave that to routing");
    expect(team).toContain("Don't re-route");
    // Every agent pays for this body on every turn.
    expect(Buffer.byteLength(body(team))).toBeLessThan(1500);
  });

  it("team-management gives main its own Team block", () => {
    expect(management).toContain("your own `AGENTS.md` gets a Team block too");
  });
});
