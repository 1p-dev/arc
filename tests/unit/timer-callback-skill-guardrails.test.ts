import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");

function readSkill(name: string): string {
  return readFileSync(join(root, "easyclaw/assets/skill-data", name, "SKILL.md"), "utf8");
}

describe("timer callback skill guardrails", () => {
  it("requires actionable callbacks to finish their work in the firing turn", () => {
    const misc = readSkill("nano-misc");

    expect(misc).toContain("treat its `system_message` as the callback contract");
    expect(misc).toContain("complete any requested work in this turn");
    expect(misc).toContain(
      "Use `NO_REPLY` only when the callback contract says the UI notice alone completes it and no work or result remains",
    );
  });

  it("does not treat automatic origin or narration as a stopping condition", () => {
    const silentReply = readSkill("nano-silent-reply");
    const narration = readSkill("nano-narration");

    expect(silentReply).toContain(
      "An automatic source only makes silence available; it does not make the message a no-op",
    );
    expect(silentReply).toContain("do that work before considering `NO_REPLY`");
    expect(narration).toContain("A narration sentence is a preamble, never a stopping point");
    expect(narration).toContain("Make the described tool call immediately in the same turn");
  });
});
