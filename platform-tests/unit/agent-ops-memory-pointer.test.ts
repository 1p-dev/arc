import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// agent-ops repeated the save_memory forms and the direct-save rule that
// agent-memory and the force-loaded nano-saving-memory carry. Its memory
// section is a pointer now (Frank, 2026-11-08); the two lines that lived
// nowhere else moved to agent-memory word for word.
describe("agent-ops points memory work at agent-memory", () => {
  it("keeps a pointer, not a second copy of the save_memory contract", () => {
    const ops = read("runtime/assets/skills/agent-ops/SKILL.md");
    const section = ops.slice(ops.indexOf("## Memory and knowledge bases"), ops.indexOf("## Platform formatting"));
    expect(section).toContain("`agent-memory`");
    expect(section).toContain("`memory-router`");
    expect(section).not.toContain("save_memory({");
    expect(section.split("\n").filter((line) => line.trim()).length).toBeLessThanOrEqual(3);
    expect(ops).not.toContain("the direct save_memory route for remember-this");
  });

  it("agent-memory carries the lines that existed only in agent-ops", () => {
    const memory = read("runtime/assets/skills/agent-memory/SKILL.md");
    expect(memory).toContain('"keep this please", "save this", "put this in our knowledge base"');
    expect(memory).toContain("Don't assume `engram`: that's main's slug; other agents have their own.");
  });
});
