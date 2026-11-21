/**
 * A harness agent's hand-over leads its session's first prompt
 * (`withHarnessFirstPromptBrief`), ahead of every line about its manager, its
 * keys and how it reports: its own instructions come first, until the ACP
 * client carries them in the system prompt.
 */

import { describe, expect, it } from "vitest";
import {
  HARNESS_TURN_ENDS_BRIEF,
  MANAGER_RESPOND_BRIEF,
  NO_MANAGER_MCP_BRIEF,
  withHarnessFirstPromptBrief,
} from "./harness-mcp.js";

const HAND_OVER = "You are Robin. Your home is /home/node/.1p/workspaces/robin; read its AGENTS.md.";
const KEY = { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" };

describe("a harness session's first prompt", () => {
  it("leads with the hand-over, then the manager, the keys and the report line, then the task", () => {
    const prompt = withHarnessFirstPromptBrief("Fix the parser.", {
      handOver: HAND_OVER,
      managerName: "lc-manager",
      connected: true,
      keys: [KEY],
    });
    const at = (text: string) => prompt.indexOf(text);
    expect(at(HAND_OVER)).toBe(0);
    expect(at(HAND_OVER)).toBeLessThan(at("Your manager is"));
    expect(at("Your manager is")).toBeLessThan(at("P1_KEY_FILE_DEPLOY_TOKEN"));
    expect(at("P1_KEY_FILE_DEPLOY_TOKEN")).toBeLessThan(at(MANAGER_RESPOND_BRIEF));
    expect(prompt.endsWith("\n\nFix the parser.")).toBe(true);
  });

  it("leads an arc harness's lines with it too", () => {
    const prompt = withHarnessFirstPromptBrief("Fix the parser.", {
      handOver: HAND_OVER,
      managerName: "lc-manager",
      connected: true,
      arcSkillPath: "/home/node/.1p/skill-data/arc-harness/SKILL.md",
    });
    expect(prompt.startsWith(HAND_OVER)).toBe(true);
    expect(prompt).toContain("arc-harness/SKILL.md");
  });

  it("leads a chat with no manager too, ahead of that a turn is its whole run and that it has no one to report to", () => {
    expect(
      withHarnessFirstPromptBrief("Hello.", { handOver: HAND_OVER, managerName: undefined, connected: true }),
    ).toBe(`${HAND_OVER}\n${HARNESS_TURN_ENDS_BRIEF}\n${NO_MANAGER_MCP_BRIEF}\n\nHello.`);
    // Not connected: nothing about the MCP's tools.
    expect(
      withHarnessFirstPromptBrief("Hello.", { handOver: HAND_OVER, managerName: undefined, connected: false }),
    ).toBe(`${HAND_OVER}\n${HARNESS_TURN_ENDS_BRIEF}\n\nHello.`);
  });

  it("is unchanged without one, and a blank one counts as none", () => {
    const params = { managerName: "lc-manager", connected: true };
    const without = withHarnessFirstPromptBrief("Fix the parser.", params);
    expect(withHarnessFirstPromptBrief("Fix the parser.", { ...params, handOver: "  " })).toBe(without);
    expect(without.startsWith("Your manager is")).toBe(true);
  });
});
