import { describe, expect, it } from "vitest";
import { hasOverride, overrideChain, pickWinner, rankEntry } from "./precedence.js";
import type { CatalogEntry, SkillSourceRef } from "./types.js";

function entry(name: string, source: SkillSourceRef): CatalogEntry {
  return {
    name,
    source,
    skillFile: `/x/${sourceLabel(source)}/${name}/SKILL.md`,
    dir: `/x/${sourceLabel(source)}/${name}`,
    description: "",
    tags: [],
    frontmatter: {},
    mtimeMs: 1,
    size: 1,
  };
}

function sourceLabel(s: SkillSourceRef): string {
  return [s.kind, s.role, s.agentId, s.projectId, s.library].filter(Boolean).join("-");
}

const bundled = entry("web-tools", { kind: "bundled" });
const roleMain = entry("web-tools", { kind: "role", role: "main" });
const custom = entry("web-tools", { kind: "custom" });
const wsBlake = entry("web-tools", { kind: "workspace", agentId: "blake" });
const wsMona = entry("web-tools", { kind: "workspace", agentId: "mona" });
const projA = entry("web-tools", { kind: "project", projectId: "A" });
const child = entry("web-tools", { kind: "child" });

describe("rankEntry", () => {
  it("ranks project strongest, then workspace, role, custom, bundled, child", () => {
    const ctx = { agentId: "blake", projectIds: ["A"] };
    const ranks = [projA, wsBlake, roleMain, custom, bundled, child].map((e) => rankEntry(e, ctx));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
  });

  it("excludes another agent's workspace body entirely", () => {
    expect(rankEntry(wsMona, { agentId: "blake" })).toBe(Infinity);
  });

  it("excludes a project body when that project is not active", () => {
    expect(rankEntry(projA, { agentId: "blake" })).toBe(Infinity);
    expect(rankEntry(projA, { projectIds: ["B"] })).toBe(Infinity);
  });

  it("applies bundled/role/custom/child regardless of context", () => {
    for (const e of [bundled, roleMain, custom, child]) {
      expect(rankEntry(e, {})).not.toBe(Infinity);
    }
  });
});

describe("pickWinner / overrideChain", () => {
  const all = [bundled, roleMain, custom, wsBlake, wsMona, projA, child];

  it("project wins when active", () => {
    expect(pickWinner(all, { agentId: "blake", projectIds: ["A"] })).toBe(projA);
  });

  it("workspace wins for its own agent when no project", () => {
    expect(pickWinner(all, { agentId: "blake" })).toBe(wsBlake);
  });

  it("role beats custom beats bundled for a bare context", () => {
    expect(pickWinner(all, {})).toBe(roleMain);
    expect(overrideChain([custom, bundled], {})).toEqual([custom, bundled]);
  });

  it("child ranks last and resolves only when nothing else exists", () => {
    expect(pickWinner([child], {})).toBe(child);
    expect(overrideChain(all, {}).at(-1)).toBe(child);
  });

  it("returns null / empty for no applicable bodies", () => {
    expect(pickWinner([wsMona], { agentId: "blake" })).toBeNull();
    expect(overrideChain([wsMona], { agentId: "blake" })).toEqual([]);
  });

  it("is stable for equal ranks (registration order preserved)", () => {
    const a = entry("dup", { kind: "custom" });
    const b = entry("dup", { kind: "custom" });
    expect(overrideChain([a, b], {})).toEqual([a, b]);
  });
});

describe("hasOverride", () => {
  it("is false when only shipped bodies exist", () => {
    expect(hasOverride([bundled, roleMain, custom, child], { agentId: "blake" })).toBe(false);
  });

  it("is true when the winner is a workspace or project body", () => {
    expect(hasOverride([bundled, wsBlake], { agentId: "blake" })).toBe(true);
    expect(hasOverride([bundled, projA], { projectIds: ["A"] })).toBe(true);
  });

  it("is false when the stronger body belongs to someone else", () => {
    expect(hasOverride([bundled, wsMona, projA], { agentId: "blake", projectIds: ["B"] })).toBe(false);
  });
});
