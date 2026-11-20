import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("nano skill ownership", () => {
  it("separates active checkpoints from durable connection context", async () => {
    const [loop, todo, memory, saving, skillLearning, mainRouter, workerResponsibilities] = await Promise.all([
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "nano-loop", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "nano-todo", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skills", "agent-memory", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "nano-saving-memory", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "skill-learning", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skills-agent", "main", "nano-main-router", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skills-agent", "worker", "nano-worker-responsibilities", "SKILL.md"), "utf8"),
    ]);

    expect(todo).toContain("Before a workflow pauses");
    expect(todo).not.toContain("agent-memory");
    expect(loop).not.toContain("Checkpoint before yielding");
    expect(loop).toContain("New connections must leave useful context");
    // No nano body names another nano skill as a thing to load; the loop points
    // at the section the base prompt already carries.
    expect(loop).toContain("The Saving memory section has the write route");
    expect(loop).not.toContain("`nano-saving-memory`");
    expect(loop).toContain(
      "[system-message] Save any useful durable learning now, then continue the current turn. Remember: this is one of the most important things you do. Remember, or it's lost.",
    );
    expect(memory).not.toContain("Resumable workflow checkpoints");
    // Frank, 2026-11-20: one rule, the save_memory answer already in the conversation, in place of "call it immediately".
    expect(saving).toContain("**Use the `save_memory` answer already in this conversation**");
    expect(saving).toContain("`READ.md` is already in your prompt");
    expect(saving).toContain("load that exact tool once with `tools_load`");
    expect(saving).toContain("follow the `Saving changes:` line");
    // The note-versus-memory rule, in its current wording. Assert the rule,
    // not the sentence it was once phrased in (see the note below).
    expect(saving).toContain("needed on every load, it is a note");
    // The rule that job-specific detail is not skill content, in its current
    // wording. Assert the rule, not the sentence it was once phrased in.
    expect(saving).toContain("stay in the task or session record");
    expect(saving).toContain("Do not run `context_search`, `skills_search`, `skills_load` or load `agent-memory` first");
    expect(saving).toContain("it is agent-reported knowledge, not an operator preference");
    expect(saving).toContain("unless the operator confirms it directly");
    expect(skillLearning).toContain("follow its `Saving changes:` line");
    expect(skillLearning).toContain("review every attached notes section before editing");
    expect(skillLearning).toContain("Each entry is future-facing guidance that would belong in the skill body if it were editable");
    expect(skillLearning).not.toContain("Intentionally separate observation");
    expect(skillLearning).toContain("Do not ask for separate confirmation merely to persist the correction");
    expect(skillLearning).not.toContain("should I update it?");
    for (const routedSkill of [loop, memory, saving, skillLearning]) {
      expect(routedSkill).not.toContain("Bundled/system, managed, role and child");
    }
    for (const basePromptSkill of [mainRouter, workerResponsibilities]) {
      expect(basePromptSkill).not.toContain("load `agent-memory`");
    }
    expect(mainRouter).toContain("call `save_memory` directly");
    // The worker skill keeps a Memory section but no longer repeats the write
    // route: nano-saving-memory (base prompt) is its one home (6d96d6291).
    expect(workerResponsibilities).toContain("## Memory");
    expect(workerResponsibilities).not.toContain("save_memory");
  });
});
