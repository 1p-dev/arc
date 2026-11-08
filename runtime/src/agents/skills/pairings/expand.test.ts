import { describe, expect, it } from "vitest";
import { expandLinks, type GuideRef } from "./expand.js";

const toolsOf: Record<string, string[]> = {
  "website-builder": ["panels", "exec", "hosting"],
  panels: ["panels"],
  "image-generation": ["image_generate"],
};
const guides: Record<string, GuideRef> = {
  panels: { name: "panels", sizeBytes: 9_000 },
  image_generate: { name: "image-generation", sizeBytes: 12_000 },
  hosting: { name: "gateway-hosting", sizeBytes: 2_000 },
  ui_show: { name: "ui-cards", sizeBytes: 28_000 },
  exec: { name: "exec-guide", sizeBytes: 3_000 },
};

function expand(asked: { skills?: string[]; tools?: string[] }, have: { skills?: string[]; tools?: string[] } = {}) {
  return expandLinks({
    asked: { skills: asked.skills ?? [], tools: asked.tools ?? [] },
    have: { skills: new Set(have.skills ?? []), tools: new Set(have.tools ?? []) },
    toolsOf: (skill) => toolsOf[skill] ?? [],
    guideOf: (tool) => guides[tool],
  });
}

describe("one hop from what was asked", () => {
  it("an asked skill brings its tools, and those tools bring no guides", () => {
    const out = expand({ skills: ["website-builder"] });
    expect(out.tools).toEqual(["panels", "exec", "hosting"]);
    expect(out.guides).toEqual([]);
    expect(out.pointers).toEqual([]);
  });

  it("an asked tool brings its guide, and the guide's own tools are not attached", () => {
    const out = expand({ tools: ["panels"] });
    expect(out.guides).toEqual([{ tool: "panels", name: "panels", sizeBytes: 9_000 }]);
    expect(out.tools).toEqual([]);
  });

  it("a skill that guides the tool it uses ends: no loop, nothing twice", () => {
    const out = expand({ skills: ["panels"], tools: ["panels"] });
    expect(out.tools).toEqual([]);
    expect(out.guides).toEqual([]);
  });
});

describe("nothing twice", () => {
  it("skips a guide already in the window, and a tool already loaded", () => {
    expect(expand({ tools: ["panels"] }, { skills: ["panels"] }).guides).toEqual([]);
    expect(expand({ skills: ["website-builder"] }, { tools: ["exec"] }).tools).toEqual(["panels", "hosting"]);
  });

  it("sends one guide once when two asked tools share it", () => {
    const shared = expandLinks({
      asked: { skills: [], tools: ["a", "b"] },
      have: { skills: new Set() },
      toolsOf: () => [],
      guideOf: () => ({ name: "ab-guide", sizeBytes: 1_000 }),
    });
    expect(shared.guides).toEqual([{ tool: "a", name: "ab-guide", sizeBytes: 1_000 }]);
  });
});

describe("the size budget", () => {
  it("names a guide past the limit as a pointer", () => {
    expect(expand({ tools: ["ui_show"] }).pointers).toEqual([
      { tool: "ui_show", name: "ui-cards", sizeBytes: 28_000, reason: "too-large" },
    ]);
  });

  it("sends guides in the order asked while they fit the call's budget, then points", () => {
    const out = expand({ tools: ["image_generate", "panels", "hosting"] });
    expect(out.guides.map((g) => g.name)).toEqual(["image-generation", "gateway-hosting"]);
    expect(out.pointers).toEqual([{ tool: "panels", name: "panels", sizeBytes: 9_000, reason: "budget" }]);
  });
});
