/**
 * A harness agent's hand-over leads its session's first prompt
 * (`withHarnessFirstPromptBrief`), ahead of every line about its manager, its
 * keys and how it reports: its own instructions come first, until the ACP
 * client carries them in the system prompt.
 */

import { describe, expect, it } from "vitest";
import {
  HARNESS_JOURNAL_SEARCH_BRIEF,
  HARNESS_TURN_ENDS_BRIEF,
  harnessManagerBrief,
  MANAGER_RESPOND_BRIEF,
  NO_MANAGER_MCP_BRIEF,
  NO_PLAYER_ONE_MCP_BRIEF,
  OPERATOR_MAY_NOT_BE_WATCHING_BRIEF,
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
      arcSkill: "# Working in an arc, as a harness",
    });
    expect(prompt.startsWith(HAND_OVER)).toBe(true);
    // The skill itself, carried: no path to read on a disk the harness may not share.
    expect(prompt).toContain("<arc-harness skill>\n# Working in an arc, as a harness\n</arc-harness skill>");
    expect(prompt).not.toContain("SKILL.md");
  });

  it("leads a chat with no manager too, ahead of that a turn is its whole run and that it has no one to report to", () => {
    expect(
      withHarnessFirstPromptBrief("Hello.", { handOver: HAND_OVER, managerName: undefined, connected: true }),
    ).toBe(
      `${HAND_OVER}\n${HARNESS_TURN_ENDS_BRIEF}\n${NO_MANAGER_MCP_BRIEF}\n${HARNESS_JOURNAL_SEARCH_BRIEF}\n\nHello.`,
    );
    // Not connected: nothing about the MCP's tools, and that its reply is its report.
    expect(
      withHarnessFirstPromptBrief("Hello.", { handOver: HAND_OVER, managerName: undefined, connected: false }),
    ).toBe(`${HAND_OVER}\n${HARNESS_TURN_ENDS_BRIEF}\n${NO_PLAYER_ONE_MCP_BRIEF}\n\nHello.`);
  });

  it("tells a connected session how to report and journal, and one without the MCP that its reply is its report", () => {
    expect(MANAGER_RESPOND_BRIEF).toContain("`manager_respond`");
    expect(HARNESS_JOURNAL_SEARCH_BRIEF).toContain("`journal`");
    expect(HARNESS_JOURNAL_SEARCH_BRIEF).toContain("`context_search`");
    // Said once, after how to report.
    const connected = withHarnessFirstPromptBrief("Fix it.", { managerName: "lc-manager", connected: true });
    expect(connected.split(HARNESS_JOURNAL_SEARCH_BRIEF)).toHaveLength(2);
    expect(connected.indexOf(MANAGER_RESPOND_BRIEF)).toBeLessThan(connected.indexOf(HARNESS_JOURNAL_SEARCH_BRIEF));
    const without = withHarnessFirstPromptBrief("Fix it.", { managerName: "lc-manager", connected: false });
    expect(without).toBe(`${harnessManagerBrief("lc-manager")}\n${NO_PLAYER_ONE_MCP_BRIEF}\n\nFix it.`);
    for (const tool of ["manager_respond", "journal", "context_search", "teammate"]) {
      expect(without).not.toContain(tool);
    }
  });

  // Live on host.example.com, 22 Nov 2026: a harness another session started should know the operator may not be watching.
  it("tells a harness another session started that the operator may not be watching, and to ask its manager", () => {
    for (const connected of [true, false]) {
      const prompt = withHarnessFirstPromptBrief("Fix it.", { managerName: "main", connected });
      expect(prompt).toContain(OPERATOR_MAY_NOT_BE_WATCHING_BRIEF);
      // The way to reach the manager follows it: the MCP's report tool, or the reply without the MCP.
      expect(prompt.indexOf(OPERATOR_MAY_NOT_BE_WATCHING_BRIEF)).toBeLessThan(
        prompt.indexOf(connected ? MANAGER_RESPOND_BRIEF : NO_PLAYER_ONE_MCP_BRIEF),
      );
    }
    // A chat the operator opened with the agent has the operator in it.
    expect(withHarnessFirstPromptBrief("Hello.", { managerName: undefined, connected: true })).not.toContain(
      OPERATOR_MAY_NOT_BE_WATCHING_BRIEF,
    );
  });

  it("is unchanged without one, and a blank one counts as none", () => {
    const params = { managerName: "lc-manager", connected: true };
    const without = withHarnessFirstPromptBrief("Fix the parser.", params);
    expect(withHarnessFirstPromptBrief("Fix the parser.", { ...params, handOver: "  " })).toBe(without);
    expect(without.startsWith("Your manager is")).toBe(true);
  });
});
