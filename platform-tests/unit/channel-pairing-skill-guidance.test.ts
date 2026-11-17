import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

function readSkill(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

describe("channel pairing skill guidance", () => {
  it("loads and uses the native tool before an agent-run CLI fallback", () => {
    const slack = readSkill("runtime/assets/skills/slack-connect/SKILL.md");
    const loadTool = 'tools_load({ tools: ["channel_pairing"] })';
    const listPairing = 'channel_pairing(action="list", channel="slack")';
    const approvePairing = 'channel_pairing(action="approve", channel="slack"';
    // Skill prose is static: nothing rewrites the command word at render time,
    // so what is written here is what the model reads and repeats.
    const cliFallback = "1p pairing approve slack <code>";

    expect(slack).toContain(loadTool);
    expect(slack).toContain(listPairing);
    expect(slack).toContain(approvePairing);
    expect(slack).toContain(cliFallback);
    expect(slack).toContain("product/tooling failure");
    expect(slack.indexOf(loadTool)).toBeLessThan(slack.indexOf(listPairing));
    expect(slack.indexOf(listPairing)).toBeLessThan(slack.indexOf(approvePairing));
    expect(slack.indexOf(approvePairing)).toBeLessThan(slack.indexOf(cliFallback));
  });

  it("keeps agent CLI use available without handing terminal work to the operator", () => {
    const nano = readSkill("runtime/assets/skill-data/nano-tool-naming/SKILL.md");
    const slack = readSkill("runtime/assets/skills/slack-connect/SKILL.md");

    expect(nano).not.toContain("Never run Player One's own `1p` CLI");
    expect(nano).not.toContain("Never run Arc's own `1p` CLI");
    expect(nano).not.toContain("give the operator a clearly labelled terminal command");
    expect(slack).toContain("The operator has no terminal access");
    expect(slack).toContain("the agent runs this fallback itself");
    expect(slack).not.toContain("ask the operator to approve from their terminal");
    expect(slack).not.toContain("ask the operator to run");
  });
});
