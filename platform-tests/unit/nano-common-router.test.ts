import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

const read = (path: string) => readFileSync(join(root, path), "utf8");
/** The text after the front matter: what the prompt carries. */
const bodyOf = (text: string) => text.slice(text.indexOf("\n---", 3) + 4);

describe("common router (the map moved out of nano-common-router, 2026-11-07)", () => {
  it("separates connecting credentials from using existing Vault items", () => {
    const map = read("runtime/assets/skills/common-router/SKILL.md");
    const vault = read("runtime/assets/skills/vault-router/SKILL.md");

    expect(map).toContain(
      "Connect / hook up / authenticate an account, or store an API key / secret → `connect-credentials-router`.",
    );
    expect(map).toContain(
      "Find or use an existing Vault item, saved credential, API key, secret, password, secure note, or `vault:{...}` reference; request Vault access or change a Vault grant → `vault-router`.",
    );
    expect(map).not.toContain("`vault-use`");
    expect(vault).toContain(
      "Create, search, list, use or import an item; understand references; request or manage durable assignment | `vault-use`",
    );
  });
});

// #767: main began a paid-media intake itself although the team page routed that
// work to a specialist. The rule lives in nano-team (one home, force-loaded); the
// router map sends team members there before any domain router.
describe("team first at intake (#767)", () => {
  const router = read("runtime/assets/skills/common-router/SKILL.md");
  const team = read("runtime/assets/skill-data/nano-team/SKILL.md");
  const management = read("runtime/assets/skills/team-management/SKILL.md");
  const body = bodyOf;

  it("the router sends team members to the Team section before any domain router", () => {
    const teamFirst = router.indexOf("**Team first.**");
    expect(teamFirst).toBeGreaterThan(-1);
    expect(teamFirst).toBeLessThan(router.indexOf("- Coding"));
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

// The base prompt split (operator, 2026-11-07): the hydrated context_search judge
// reads every searchable skill's description, so router maps and brief-triggered
// pointers left the force-loaded nano skills for searchable ones. Nothing was
// deleted: each block moved word for word under a "Moved from" line. What stayed
// fires on no brief: every-turn habits, boundaries, saving, and pointers that fire
// on a runtime marker.
describe("base prompt split: router maps and brief pointers are searchable, marker rules stay", () => {
  const moved = (from: string) => `Moved from the base prompt (${from}) on 2026-11-07.`;
  const descriptionOf = (text: string) => text.match(/^description: "(.*)"$/m)?.[1] ?? "";

  it("each new skill is in the searchable library with a description the judge reads whole", () => {
    // The execution-shape gate also left here on 2026-11-07, then folded into the
    // searchable work-router on 2026-11-08 (work-router-surface.test.ts pins it).
    const created: Array<[string, string]> = [
      ["common-router", "nano-common-router"],
      ["player-one-help-router", "nano-common-router"],
      ["current-chat-info", "nano-misc"],
      ["finish-line-deep-links", "nano-misc"],
    ];
    for (const [name, from] of created) {
      const skill = read(`runtime/assets/skills/${name}/SKILL.md`);
      expect(skill, name).toMatch(new RegExp(`^name: ${name}$`, "m"));
      expect(skill, name).toMatch(/^tags: \[.+\]$/m);
      const description = descriptionOf(skill);
      expect(description.length, name).toBeGreaterThan(80);
      expect(description.length, name).toBeLessThanOrEqual(1200);
      expect(description, name).not.toContain("—");
      expect(skill, name).toContain(moved(from));
    }
  });

  it("nano-common-router keeps only the authority boundary and the remote: true marker", () => {
    const nano = bodyOf(read("runtime/assets/skill-data/nano-common-router/SKILL.md"));
    expect(nano).toContain("only main does that");
    expect(nano).toContain("a `teammate` result says `remote: true` → `remote-agent-writing`");
    for (const route of ["`coding-router`", "`schedule-router`", "`work-router`", "`heal`", "https://docs.1p.dev"]) {
      expect(nano, route).not.toContain(route);
    }
    expect(Buffer.byteLength(nano)).toBeLessThan(600);
    const help = read("runtime/assets/skills/player-one-help-router/SKILL.md");
    expect(help).toContain("load `heal` before guessing or proposing a fix");
    expect(help).toContain("never state that it is one");
    expect(help).toContain("**https://docs.1p.dev** is the customer documentation");
    expect(help).toContain("→ `ui-assistant-sitemap`");
  });

  it("nano-misc keeps its marker-driven pointers and every-turn rules", () => {
    const misc = bodyOf(read("runtime/assets/skill-data/nano-misc/SKILL.md"));
    for (const marker of [
      "`PENDING_FLOW_ASKS`",
      "`gateway-restart`",
      "`UPLOADED_FILES`",
      "`timer-callback`",
      "`printf: --: invalid option`",
      "[system] time:",
      '"not loaded" / "unavailable"',
    ]) {
      expect(misc, marker).toContain(marker);
    }
    expect(misc).toContain("prefer a **targeted `edit`**");
    expect(misc).toContain("Do not offer overly complex diagnosis");
  });

  it("nano-misc's brief-triggered pointers landed in the skills that own their subject", () => {
    const misc = bodyOf(read("runtime/assets/skill-data/nano-misc/SKILL.md"));
    const landed: Array<[string, string]> = [
      ["runtime/assets/skills/web-tools/SKILL.md", "Quick look at a webpage -- does it load"],
      ["runtime/assets/skills/web-tools/SKILL.md", "Prefer API-based scans."],
      ["runtime/assets/skills/web-ui-pages/SKILL.md", "a session KEY is not a URL path"],
      ["runtime/assets/skills/communication/SKILL.md", "Want to *nudge* the operator into a specific chat"],
      [
        "runtime/assets/skills/models-providers/SKILL.md",
        "Adding/connecting an AI provider with a key the user gave you",
      ],
      ["runtime/assets/skills/vault-router/SKILL.md", "Vault-native installs skip migration"],
      ["runtime/assets/skills/context7/SKILL.md", "If you need to understand any API, or external system"],
      ["runtime/assets/skills/current-chat-info/SKILL.md", "call `oc_context_usage`"],
      ["runtime/assets/skills/current-chat-info/SKILL.md", "use `chat_info` tool"],
      [
        "runtime/assets/skills/finish-line-deep-links/SKILL.md",
        "Can you take the user to the finish line of an action",
      ],
    ];
    for (const [path, phrase] of landed) {
      const dest = read(path);
      expect(dest, `${path}: ${phrase}`).toContain(phrase);
      expect(dest, path).toContain(moved("nano-misc"));
      expect(misc, phrase).not.toContain(phrase);
    }
    // The remote-network lockout guard stays every turn: an agent that misses
    // it can lose the host it is working on (coordinator ruling, 2026-11-07).
    expect(misc).toContain("arm an undo that runs without you");
  });

  it("nano-main-router's search extensions moved to memory-router; compaction recovery and saving stay", () => {
    const main = bodyOf(read("runtime/assets/skills-agent/main/nano-main-router/SKILL.md"));
    const memory = read("runtime/assets/skills/memory-router/SKILL.md");
    expect(main).not.toContain("Related Fold projects");
    expect(main).not.toContain("Your memory IS `context_search`");
    expect(main).toContain("After context compaction trims older messages, re-run `context_search`");
    expect(main).toContain("call `save_memory` directly");
    expect(memory).toContain(moved("nano-main-router"));
    expect(memory).toContain("**Your memory IS `context_search`.**");
    expect(memory).toContain('"Related Fold projects" heading');
    expect(memory).toContain("**not** the same as the platform `fold.search` runtime method");
  });
});
