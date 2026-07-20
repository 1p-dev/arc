import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("nano skill ownership", () => {
  it("separates active checkpoints from durable connection context", async () => {
    const [loop, todo, memory] = await Promise.all([
      readFile(path.join(repoRoot, "plugin", "skills", "nano-loop", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "plugin", "skills", "nano-todo", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "plugin", "skills", "agent-memory", "SKILL.md"), "utf8"),
    ]);

    expect(todo).toContain("Before a workflow pauses");
    expect(todo).not.toContain("agent-memory");
    expect(loop).not.toContain("Checkpoint before yielding");
    expect(loop).toContain("New connections must leave useful context");
    expect(loop).toContain("relevant skill notes");
    expect(memory).not.toContain("Resumable workflow checkpoints");
  });
});
