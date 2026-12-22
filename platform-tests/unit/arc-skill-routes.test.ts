import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RENAMED_SKILLS } from "../../runtime/src/agents/skills/renamed-skills.js";

const assets = path.resolve(import.meta.dirname, "../../runtime/assets");
const read = (rel: string) => readFileSync(path.join(assets, rel, "SKILL.md"), "utf8");
const ships = (rel: string) => existsSync(path.join(assets, rel, "SKILL.md"));

/** Each sentence, word for word, where the session that needs it reads. */
function pins(skill: string, ...sentences: string[]) {
  const text = read(skill);
  for (const sentence of sentences) {
    expect(text, `${skill} says: ${sentence}`).toContain(sentence);
  }
}

// Arc's skills redesigned (Frank and mc, 24 Nov 2026): fewer and lighter, and not only about code. Three session types,
// each with its role skill (the operator's chat, a lead per division, long-lived workers), "what an arc is" and setup
// apart, team rooms only for shared arcs, and coding as a pack on top. The texts are Frank's; this pins the set, how
// sessions reach it, and the lines code relies on, not the wording.
// Arcs out of preview (Frank, 21 Dec 2026): the router is a searchable universal skill again; the rest stay hidden children.
const ROUTER = "skills/arc-router";
const ROLES = ["arc-operator-chat", "arc-lead", "arc-worker"] as const;
// Frank, 1 Dec 2026: a medium or big piece of work starts with a plan, one skill for any work and one that adds code.
const PLANS = ["arc-plan", "arc-coding-plan"] as const;
const SET = ["arc-router", "arc-setup", ...ROLES, ...PLANS, "arc-team-room", "arc-coding", "arc-coding-setup", "arc-health-coding", "arc-check-up"] as const;
const RETIRED: Record<string, string> = {
  "arc-common": "arc-worker",
  "arc-harness": "arc-worker",
  "arc-record-keeper": "arc-worker",
  "arc-manager": "arc-lead",
  "arc-planner": "arc-lead",
  "arc-record": "arc-lead",
  "arc-recovery": "arc-lead",
  "arc-reorg": "arc-lead",
};
const setSkills = SET.map((name) => (name === "arc-router" ? ROUTER : `skill-data/${name}`));

describe("arc skill routes", () => {
  // Test arc 8 (2026-11-12): main searched before loading arc-router.
  it("sends main straight to arc-router, with no search first", () => {
    pins(
      "skills-agent/main/nano-main-router",
      "your first call is `skills_load` of `arc-router`, by name, with no `context_search` before it",
      "An arc is for long-running, heavy work across several divisions: you may suggest one when the work fits, and build one only on the operator's yes; other work gets a job or helpers.",
    );
  });

  // Frank, 24 Nov 2026: an arc is only for long-running, heavy work across several divisions. Frank, 21 Dec 2026: an
  // agent may suggest one where the work fits, and one is built only on the operator's yes.
  it("routes to Arc for long-running heavy work across several divisions, suggested where it fits and built on a yes", () => {
    const work = read("skills/work-router");
    expect(work).toContain("or run long-running, heavy work across several divisions as an arc.");
    expect(work).toContain(
      "**ARC**: long-running, heavy work across several divisions, or the operator asks for an arc → `skills_load` of `arc-router`. You may suggest one when the work fits; it is built only on the operator's yes. Anything less gets a job or helpers (JOB, ORCHESTRATE).",
    );
    expect(work).not.toContain("pre-release");
    expect(work).not.toContain("search does not find it");
    pins(ROUTER, "An arc runs long-running, heavy work across several divisions");
    pins(ROUTER, "You may suggest an arc where the work fits; one is built only on the operator's yes (`arc-setup`).");
    pins(
      "skill-data/arc-setup",
      "Before you build anything, tell the operator plainly what it will run and cost: a check-up session every 4 days, long-lived lead sessions, coder seats where the work is code, and the accounts it draws on. Stopping an arc undoes nothing it has done. Build on their yes.",
      "- [ ] Told what it will run and cost, and that stopping it undoes nothing",
    );
  });

  describe("the set", () => {
    it("ships the set, and none of the skills it replaced", () => {
      const children = readdirSync(path.join(assets, "skill-data"))
        .filter((name) => name.startsWith("arc-"))
        .sort();
      expect(children).toEqual(SET.filter((name) => name !== "arc-router").sort());
      expect(ships(ROUTER)).toBe(true);
      for (const name of Object.keys(RETIRED)) {
        expect(ships(`skill-data/${name}`) || ships(`skills/${name}`), name).toBe(false);
      }
    });

    it("answers each retired name as the role skill that holds its part now, for two releases", () => {
      expect(Object.fromEntries(Object.keys(RETIRED).map((name) => [name, RENAMED_SKILLS[name]]))).toEqual(RETIRED);
      for (const successor of new Set(Object.values(RETIRED))) {
        expect(ships(`skill-data/${successor}`), successor).toBe(true);
      }
      // The 4.0.35 names had expired, and one of them sent the new arc-worker to arc-common.
      for (const expired of ["arc-worker", "arc-overview", "arc-hand-down", "arc-deep-dive", "arc-ombudsman"]) {
        expect(RENAMED_SKILLS[expired], expired).toBeUndefined();
      }
      const map = readFileSync(path.resolve(assets, "../src/agents/skills/renamed-skills.ts"), "utf8");
      expect(map).toContain("They expire after two releases:");
    });

    it("has arc-router name every skill of the set, and no skill of the set name an Arc skill that does not ship", () => {
      for (const name of SET.filter((name) => name !== "arc-router")) {
        expect(read(ROUTER), name).toContain(`\`${name}\``);
      }
      for (const skill of setSkills) {
        const named = [...read(skill).matchAll(/`(arc-[a-z-]+)`/g)].map((match) => match[1]);
        const missing = named.filter((name) => !ships(`skill-data/${name}`) && !ships(`skills/${name}`));
        expect(missing, skill).toEqual([]);
      }
    });

    // Frank, 2026-12-21: arcs are out of preview, so the 17 Nov experimental label goes from every skill.
    it("calls itself experimental nowhere, in its description or its body, and keeps every skill deferred", () => {
      for (const skill of setSkills) {
        const text = read(skill);
        expect(text, skill).toMatch(/\ndescription: "[^"]+"/);
        expect(text, skill).not.toMatch(/experimental|pre-release|not (in|for) production use/i);
        expect(text, skill).toContain("tier: deferred");
        const body = text.slice(text.indexOf("\n---\n", 4) + 5);
        const opening = body.split("\n").find((line) => line.trim() !== "");
        expect(opening, skill).toMatch(/^# /);
      }
    });

    it("ships arc-router as the one searchable Arc skill, and the rest as hidden children", () => {
      const searchable = [
        "skills",
        ...readdirSync(path.join(assets, "skills-agent"), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((role) => `skills-agent/${role.name}`),
      ].flatMap((dir) => readdirSync(path.join(assets, dir)).map((name) => `${dir}/${name}`));
      // `arc-apps` is about apps connected to Arc the product, not arcs, and is meant to be found (Frank, 26 Nov 2026).
      expect(searchable.filter((rel) => /\/arc-/.test(rel) && !rel.endsWith("/arc-apps"))).toEqual([ROUTER]);
      // Off both retired-universal lists, or the boot prune deletes the installed router.
      for (const list of ["scripts/build-skills-index.mjs", "src/agents/skills/sync.ts"]) {
        const source = readFileSync(path.resolve(assets, "..", list), "utf8");
        expect(source, list).not.toMatch(/^\s*"arc-router",/m);
      }
    });
  });

  describe("the roles", () => {
    it("has arc-router list one role skill for each session type, pinned to each session in it", () => {
      pins(
        ROUTER,
        "- **`arc-operator-chat`, `arc-lead`, `arc-worker`:** one for each role, pinned to each session in it.",
      );
    });

    // Frank, 24 Nov 2026: "lead" replaces "manager" in the arc skills; some tools still say manager.
    it("tells each role that a lead is still called manager in some of Arc's tools", () => {
      for (const role of ROLES) {
        pins(`skill-data/${role}`, '*A lead is still called "manager" in some of Arc\'s tools and pages');
      }
    });

    // The worker skill is what a harness worker is given in its first prompt (`acp/control-plane/arc-worker-skill.ts`),
    // which its loader test reads by these lines.
    it("opens arc-worker with its heading and gets up to speed first", () => {
      const text = read("skill-data/arc-worker");
      const body = text.slice(text.indexOf("\n---\n", 4) + 5).trimStart();
      expect(body.startsWith("# Working in an arc")).toBe(true);
      pins("skill-data/arc-worker", "**Get up to speed before any work.**");
    });

    // Frank, 24 Nov 2026: workers look up one space's instructions, never the whole list.
    it("has the worker look up one space's instructions with the memory save tool before it saves", () => {
      pins(
        "skill-data/arc-worker",
        "Before you save, look up that one space's instructions with the memory save tool, and follow them.",
      );
      pins("skill-data/arc-lead", "Look up any space's instructions with the memory save tool, one space at a time.");
    });

    it("has the coding pack say a repository's space holds only what its code doesn't", () => {
      pins(
        "skill-data/arc-coding",
        "Before you hand on any code work, confirm that every repository it touches has a memory space.",
        "A repository is usually indexed by itself, so its code needs no saving;",
      );
      pins(
        "skill-data/arc-coding-setup",
        "Every repo also waits for its index: testing it or coding in it before the index is finished and healthy is forbidden.",
        "A repository memory space for every repo, whatever its size, on the pinned memory list of every division that works in it. A repo without one does not pass",
      );
      pins(
        "skills/coding-best-practices",
        "**Never work in a repository without searching its memory first.",
        "Every repository the job touches searched by name (`context_search` with `repos`)",
      );
    });

    // Frank, 27 Nov 2026: no autonomous coding on a repo until it is ready, and setup, the coding pack and leads say so.
    it("gates coding on a ready repo, from setup, the coding pack and the lead", () => {
      pins(
        "skill-data/arc-coding-setup",
        "Arc does not do autonomous coding on a repo until it is ready",
        "A session that did not do the setup checks it and confirms the pass.",
        "Training starts from that report.",
        "It works: a fresh agent given only the repo finds where to start and names the important rules",
        "testing it or coding in it before the index is finished and healthy is forbidden.",
      );
      pins("skill-data/arc-setup", "get each repo ready first (`arc-coding-setup`)");
      pins("skill-data/arc-coding", "Each repository ready before any coding division starts: `arc-coding-setup`");
      pins("skill-data/arc-lead", "A coding division only sends autonomous work to a repo marked ready");
    });
  });

  // The record keeper is gone with arc-record-keeper; no other skill may still send work to one.
  it("names no record keeper in the set, the base loop or the routers", () => {
    for (const skill of [
      ...setSkills,
      "skill-data/nano-loop",
      "skills/work-router",
      "skills-agent/main/nano-main-router",
    ]) {
      expect(read(skill).toLowerCase(), skill).not.toContain("record keeper");
    }
    pins("skill-data/nano-loop", "A lead in an arc: `arc-lead` keeps your context for intent");
  });
});
