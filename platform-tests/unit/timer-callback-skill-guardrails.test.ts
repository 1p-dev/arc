import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");

function readSkill(name: string): string {
  return readFileSync(join(root, "runtime/assets/skill-data", name, "SKILL.md"), "utf8");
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
    // The narration rules are the web chat's (channel-webchat), the surface
    // whose progress line shows the notes.
    const narration = readFileSync(join(root, "runtime/assets/skills/channel-webchat/SKILL.md"), "utf8");

    expect(silentReply).toContain(
      "An automatic source only makes silence available; it does not make the message a no-op",
    );
    expect(silentReply).toContain("do that work before considering `NO_REPLY`");
    expect(narration).toContain("**A note is a preamble, never a stopping point.**");
    expect(narration).toContain("Make the call it describes straight after it, in the same turn");
  });
});
