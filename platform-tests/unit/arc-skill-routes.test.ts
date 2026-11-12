import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const assets = path.resolve(import.meta.dirname, "../../runtime/assets");
const read = (rel: string) => readFileSync(path.join(assets, rel, "SKILL.md"), "utf8");

// What test arc 8 (2026-11-12) showed was missing from where each session
// reads it: main searched before loading arc-router, the manager started its
// workers without loading arc-new-team or arc-hand-down, wrote CONVENTIONS.md
// instead of space-<name>.md, and a worker listed every workspace.
describe("arc skill routes", () => {
  it("sends main straight to arc-router, with no search first", () => {
    const mainRouter = read("skills-agent/main/nano-main-router");
    expect(mainRouter).toContain("your first call is `skills_load` of `arc-router`, by name, with no `context_search` before it");
  });

  it("has a manager load arc-new-team and arc-hand-down before it starts anyone", () => {
    const manager = read("skill-data/arc-manager");
    const checklist = manager.slice(0, manager.indexOf("## What is different here"));
    expect(checklist).toContain("load `arc-new-team` first");
    expect(checklist).toContain("load `arc-hand-down` first");
  });

  it("names the space directive's file in the manager's checklist", () => {
    expect(read("skill-data/arc-manager")).toContain("5. Write the directive for your workers as `space-<name>.md` in your team's folder");
  });

  it("links a finished product by its path", () => {
    expect(read("skill-data/arc-manager")).toContain("A finished product gets each file linked by its path");
  });

  it("has a session look around one folder at a time, never with workspace_list", () => {
    const common = read("skill-data/arc-common");
    expect(common).toContain("list one folder at a time with `workspace_list_files({ path })`");
    expect(common).toContain("`workspace_list` takes no filter");
  });
});
