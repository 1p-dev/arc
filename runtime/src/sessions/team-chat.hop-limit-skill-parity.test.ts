// The causal-hop bound has two statements with no import path between them: the
// constant here, which every guard reads, and the sentence an AGENT reads in
// `assets/skills/delegate/SKILL.md`. A skill is prose shipped to the tenant and
// cannot import anything, so the only thing keeping the two in step is this
// file. Drift is not cosmetic: the skill is what an agent plans against, so a
// stale number teaches it to stop early or to keep sending past the bound and
// be refused, and nothing else would ever go red.
//
// Written after the bound moved from 28 to 100 on the operator's ruling of
// 2026-09-20, which is exactly the kind of change that leaves prose behind
// (and moved again, to 500, on 2026-11-21).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "./team-chat.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillPath = path.resolve(here, "..", "..", "assets", "skills", "delegate", "SKILL.md");

describe("the delegate skill and the hop bound agree", () => {
  it("states the bound the guard actually enforces", () => {
    const skill = fs.readFileSync(skillPath, "utf8");
    const section = skill.slice(skill.indexOf("## How far one exchange can go"));
    expect(section, "the delegate skill no longer has the hop-bound section").not.toBe("");

    // Every number the section states must BE the bound. A section that names
    // some other figure is the drift this file exists to catch, and matching
    // one occurrence while ignoring a second would miss exactly that.
    // The 30 quiet minutes are the window after which a count begins again, not a bound: those words are left out.
    const stated =
      section.slice(0, section.indexOf("## Keep it shallow")).replaceAll("30 quiet minutes", "").match(/\d+/g) ?? [];
    expect(stated.length, "the section states no number at all").toBeGreaterThan(0);
    for (const value of stated) {
      expect(Number(value), `the skill says ${value} where the guard enforces ${TEAM_CHAT_MAX_CAUSAL_HOPS}`).toBe(
        TEAM_CHAT_MAX_CAUSAL_HOPS,
      );
    }
  });
});
