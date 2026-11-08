import { describe, expect, it } from "vitest";
import { GUIDE_MAX_BYTES, linkErrors, mayDeclareLinks, NO_LINKS, readSkillLinks } from "./links.js";

const skill = (metadata: string) => `---\nname: a\n${metadata}\n---\nbody`;

describe("readSkillLinks", () => {
  it("reads tools from the player-one block, in either spelling, trimmed and once each", () => {
    const yaml = skill('metadata:\n  player-one:\n    tools: [ui_show, " ui_update ", ui_show]');
    expect(readSkillLinks(yaml)).toEqual({ tools: ["ui_show", "ui_update"], guides: [] });
    const json = skill('metadata: {"player-one": {"tools": ["oc_cron"]}}');
    expect(readSkillLinks(json)).toEqual({ tools: ["oc_cron"], guides: [] });
  });

  it("counts a guided tool as a used one", () => {
    const content = skill('metadata:\n  {"player-one": {"tools": ["workspace_write_file"], "guides": ["panels"]}}');
    expect(readSkillLinks(content)).toEqual({ tools: ["workspace_write_file", "panels"], guides: ["panels"] });
  });

  it("is no links without the block, or with fields that are not lists", () => {
    expect(readSkillLinks("---\nname: a\n---\nbody")).toBe(NO_LINKS);
    expect(readSkillLinks(skill("metadata:\n  player-one:\n    tools: ui_show"))).toBe(NO_LINKS);
  });

  it("passes only metadata that could hold a link to the parse", () => {
    expect(mayDeclareLinks({ metadata: '{"player-one": {"guides": ["panels"]}}' })).toBe(true);
    expect(mayDeclareLinks({ metadata: '{"player-one": {"emoji": "x"}}' })).toBe(false);
    expect(mayDeclareLinks({})).toBe(false);
  });
});

describe("linkErrors", () => {
  const known = new Set(["panels", "exec", "context_search"]);
  const check = (links: { tools: string[]; guides: string[] }, sizeBytes = 1000) =>
    linkErrors({
      links,
      sizeBytes,
      isKnownTool: (name) => known.has(name),
      isDiscoveryTool: (name) => name === "context_search",
    });

  it("passes good links", () => {
    expect(check({ tools: ["panels", "exec"], guides: ["panels"] })).toEqual([]);
  });

  it("names a tool that does not exist, an oversized guide and a guide for a discovery tool", () => {
    expect(check({ tools: ["nope"], guides: [] })).toEqual(["declares tools that do not exist: nope"]);
    expect(check({ tools: ["panels"], guides: ["panels"] }, GUIDE_MAX_BYTES + 1)[0]).toContain(
      "a guide may be at most",
    );
    expect(check({ tools: ["context_search"], guides: ["context_search"] })).toEqual([
      "guides a discovery tool, which is never loaded: context_search",
    ]);
  });
});
