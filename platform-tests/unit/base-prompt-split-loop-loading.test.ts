import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../../runtime/src/agents/skills/frontmatter.js";
import { bundledSkillFrontMatterErrors } from "../../runtime/src/agents/skills/skill-search-facts.js";

// The base prompt split of 2026-11-07 (private-repo/1p/plans/hydrated-context-search/sections/04-the-kernel.md).
// The hydrated `context_search` teaches its own call, so the force-loaded prose
// that taught searching and loading left the nano skills. Frank's rule: the cut
// is a move, nothing is deleted. Each moved block lands word for word in a
// searchable skill under `skills/`, headed by the line naming where it came
// from, and the nano skill keeps the rules that hold on every turn.

const assets = join(__dirname, "../../runtime/assets");
const read = (rel: string) => readFileSync(join(assets, rel, "SKILL.md"), "utf8");

type Move = { from: string; to: string; sentences: string[] };

const moves: Move[] = [
  {
    from: "nano-loop",
    to: "skills/context-search-basics",
    sentences: [
      "**How search works.** `context_search` looks in three places at once",
      "Write the `brief` yourself, never the user's message pasted",
      "If you know a skill's or tool's name, load it with `skills_load` or `tools_load`; never search for it.",
      "**Ranked rows are your primary material.**",
      "Skills are token consumers, so just load genuinely relevant ones",
      "**Using the rows.** A label ending `[memory space <ref>, <audience>]`",
      "**Day notes lag.** Day and event notes are written after the fact",
    ],
  },
  {
    from: "nano-skill-loading",
    to: "skills/skill-loading",
    sentences: [
      "## Why `skills_load` is the only correct tool",
      "It is a strictly worse load that misses content.",
      "**Already loaded? Do not reload unless this chat moved projects.**",
      'batch them in a single call (`skills: ["a", "b"]`)',
      "## Common mistake to avoid",
    ],
  },
  {
    from: "nano-tool-naming",
    to: "skills/tool-loading",
    sentences: [
      "## Progressive Disclosure -- not every tool is attached",
      "Need a tool you cannot see and do not know the name of? `tools_search` finds it; never guess a name.",
      "naming every tool you need in that one call",
      'A toolset (`tools_load({ toolsets: ["<id>"] })`) attaches every tool in a named group',
      "If loading replies `owner_only`, stop retrying.",
    ],
  },
  {
    from: "nano-platform-reference",
    to: "skills/player-one-system",
    sentences: [
      "You run on Arc, a multi-agent platform. When the user asks how a subsystem works",
      "Do not speculate about internals. If `player-one-system` or a child skill does not cover it, say so.",
    ],
  },
];

describe("the base prompt split moves text, it deletes none", () => {
  for (const move of moves) {
    it(`${move.from}: each moved block is in ${move.to}, under its moved-from line, and gone from the base prompt`, () => {
      // A nano skill left with no body was removed outright (nano-platform-reference).
      const nanoPath = join(assets, "skill-data", move.from, "SKILL.md");
      const nano = existsSync(nanoPath) ? readFileSync(nanoPath, "utf8") : "";
      const destination = read(move.to);
      expect(destination).toContain(`Moved from the base prompt (${move.from}) on 2026-11-07.`);
      for (const sentence of move.sentences) {
        expect(destination, sentence).toContain(sentence);
        expect(nano, sentence).not.toContain(sentence);
      }
    });
  }

  it("the new destinations are searchable library skills whose one text, the description, the runtime's readers accept", () => {
    for (const name of ["context-search-basics", "skill-loading", "tool-loading"]) {
      const body = read(`skills/${name}`);
      const frontmatter = parseFrontmatter(body);
      expect(frontmatter.name, name).toBe(name);
      expect(String(frontmatter.description ?? ""), name).toMatch(/\.$/);
      expect(String(frontmatter.tags ?? ""), name).not.toBe("");
      // The build script's own description reader stops at the first quote,
      // so an escaped quote would cut the index row short.
      expect(body.split("\n---")[0], name).not.toContain('\\"');
      expect(bundledSkillFrontMatterErrors(body), name).toEqual([]);
      expect(String(frontmatter.description ?? "").length, name).toBeGreaterThan(80);
      expect(String(frontmatter.description ?? ""), name).not.toContain("—");
    }
  });
});

describe("what stays in the base prompt holds on every turn", () => {
  it("nano-loop keeps the loop frame, the exemption, the boundary rules and the save triggers", () => {
    const loop = read("skill-data/nano-loop");
    for (const rule of [
      "1. Search   ->   2. Work   ->   3. Save",
      '**"Simple" is a trap.**',
      "**General knowledge is the exemption.**",
      "[system-message] Save any useful durable learning now",
      "**Stale skill results are historical, not policy.**",
      "**Avoid noise**",
      "**The opening turns may not be the real topic.**",
      "**Default first call: `context_search`.**",
      "any question of whether a system like you might have an ability: search.",
      "## 2. Do the work",
      "## 3. Save -- don't wait, don't forget",
      "### Triggers -- any one means: record it now",
    ]) {
      expect(loop, rule).toContain(rule);
    }
  });

  it("nano-skill-loading keeps the rule, its one exception and the missing-capability guard", () => {
    const loading = read("skill-data/nano-skill-loading");
    expect(loading).toContain("**Rule: load skills with `skills_load`. Never with the file-reading tool.**");
    expect(loading).toContain("The path in the search result is a debug breadcrumb, not an instruction to read it.");
    expect(loading).toContain("Source edits are the only exception.");
    expect(loading).toContain("A missing guessed path is not evidence the skill is unavailable.");
  });

  it("nano-tool-naming keeps the naming rule, the failing-tool stop and the no-self-grant rule", () => {
    const naming = read("skill-data/nano-tool-naming");
    expect(naming).toContain("New tools normally use clear unprefixed names.");
    expect(naming).toContain("Do not add or remove `oc_` by guess");
    expect(naming).toContain("**Never loop on a failing tool.**");
    expect(naming).toContain(
      "No agent, including `main`, may self-grant through `site_admin` or a raw `tools.*` config write.",
    );
  });

  // Frank, 2026-11-20: no wasted calls or tokens. One rule replaced "call
  // save_memory immediately" and "reuse a guide already in this conversation",
  // and the force-loaded skill got shorter for it, never longer.
  it("nano-saving-memory saves from the save_memory answer already in the conversation, and stays under its old size", () => {
    const saving = read("skill-data/nano-saving-memory");
    expect(saving).toContain("**Use the `save_memory` answer already in this conversation**");
    expect(saving).toContain("Call `save_memory({})` only when there is none");
    expect(saving).toContain("add `refresh: true` once it has left your context");
    expect(saving).not.toContain("call `save_memory` immediately");
    expect(saving).not.toContain("Reuse a guide already in this conversation");
    // 4,478 bytes before the rule; it is read on every turn of every ordinary agent.
    expect(Buffer.byteLength(saving)).toBeLessThan(4478);
  });

  it("nano-platform-reference is gone: it held nothing every turn, and its text lives in player-one-system", () => {
    expect(existsSync(join(assets, "skill-data", "nano-platform-reference"))).toBe(false);
  });
});
