import { describe, expect, it } from "vitest";
import { chosenPlaceRefusal, passedOverHarnessNote } from "./passed-over-harness.js";

const notAllowed = {
  harness: "claude" as const,
  code: "pool_harness_not_allowed",
  reason: 'Account pool "Team" does not allow Claude Code (it allows Arc). Nothing was started.',
};

describe("passedOverHarnessNote", () => {
  it("says where the chat runs, why not on the entry's harness, and how to change it", () => {
    expect(passedOverHarnessNote("arc", [notAllowed])).toBe(
      'This chat runs on Arc: Account pool "Team" does not allow Claude Code (it allows Arc). ' +
        "To run on Claude Code in a new chat, change the pool's allowed harnesses or pick another pool.",
    );
    expect(passedOverHarnessNote("codex", [notAllowed], true)).toMatch(/^The new chat runs on Codex: /);
  });

  it("names the model that runs and that the chat stays there, for a harness at its limit", () => {
    const resting = { harness: "antigravity" as const, code: "pool_sign_in_resting", reason: "It is at its limit." };
    expect(passedOverHarnessNote("arc", [resting], false, "Claude Sonnet")).toMatch(
      /^This chat runs on Arc with Claude Sonnet, and stays there: It is at its limit\. To run on .* in a new chat, wait until/,
    );
  });

  it("tells the first harness passed over, and nothing when none was", () => {
    const later = { harness: "codex" as const, code: "acp_disabled", reason: "ACP is disabled." };
    expect(passedOverHarnessNote("arc", [notAllowed, later])).toContain("does not allow Claude Code");
    expect(passedOverHarnessNote("arc", [])).toBeUndefined();
    // Another entry for the harness the chat did get.
    expect(passedOverHarnessNote("claude", [notAllowed])).toBeUndefined();
  });

  it("does not advise the harness the chat already runs on, when Arc was passed over for a read-only agent", () => {
    const reason = "coder is set to change nothing (read-only), so it cannot run on Arc. Choose Claude Code instead.";
    expect(passedOverHarnessNote("claude", [{ harness: "arc", code: "harness_read_only_unsupported", reason }])).toBe(
      "This chat runs on Claude Code: the agent is set to change nothing (read-only), so it cannot run on Arc. " +
        `To run on Arc in a new chat, change "What it may change" on the agent's page.`,
    );
  });

  it.each([
    ["acp_disabled", "ACP is disabled.", "turn on `acp.enabled` in this installation's settings."],
    ["acp_harness_not_allowed", "Not allowed.", "add it to `acp.allowedAgents` in this installation's settings."],
    ["pool_sign_in_none_usable", "No sign-in (box: computer is offline).", "bring its computer online."],
    ["pool_sign_in_none_usable", "No sign-in (box: not signed in).", "check the pool's accounts on Accounts & Pools."],
    ["pool_sign_in_resting", "It is held for its quota.", "wait until the sign-in is free again."],
  ])("advises what changes %s: %s", (code, reason, fix) => {
    expect(passedOverHarnessNote("arc", [{ harness: "codex", code, reason }])).toBe(
      `This chat runs on Arc: ${reason} To run on Codex in a new chat, ${fix}`,
    );
  });

  it.each(["claude_sign_in_no_extra_usage", "harness_settings_unreadable", "own_sign_in_taken_out", "pool_unreadable"])(
    "adds no advice to a refusal that gives its own (%s)",
    (code) => {
      const entry = { harness: "opencode" as const, code, reason: "Turn it on." };
      expect(passedOverHarnessNote("arc", [entry])).toBe("This chat runs on Arc: Turn it on.");
    },
  );

  it("adds no advice to a harness's refusal for want of an account, and does to Arc's, which gives none", () => {
    const refused = {
      code: "pool_no_usable_account",
      reason: "No usable account. Ask the operator. Nothing was started.",
    };
    expect(chosenPlaceRefusal({ harness: "claude", ...refused })).toBe(refused.reason);
    expect(passedOverHarnessNote("arc", [{ harness: "claude", ...refused }])).toBe(
      "This chat runs on Arc: No usable account. Ask the operator.",
    );
    expect(passedOverHarnessNote("claude", [{ ...refused, harness: "arc" }])).toContain("check the pool's accounts");
  });

  it("sends an agent that can never run on the harness to the ones it can", () => {
    const reason = "Nova can run only on Claude Code, Codex or Antigravity. Nothing was started.";
    expect(chosenPlaceRefusal({ harness: "kimi", code: "ordinary_agent_harness_unsupported", reason })).toBe(
      "Nova can run only on Claude Code, Codex or Antigravity. Choose one of them, or Arc, under Run on. Nothing was started.",
    );
  });

  it("names no account when the reason was a removed one", () => {
    const note = passedOverHarnessNote("arc", [
      { harness: "claude", code: "removed_account", reason: "It runs on anthropic:work, which was removed." },
    ]);
    expect(note).toContain("an account Claude Code would run on was removed.");
    expect(note).not.toContain("anthropic:work");
  });

  it("omits operator settings advice from chosenPlaceRefusal when sign-in locations are redacted", () => {
    const cases: Array<[string, string, string]> = [
      ["acp_disabled", "ACP is disabled.", "acp.enabled"],
      ["acp_harness_not_allowed", "Not allowed.", "acp.allowedAgents"],
      ["pool_harness_not_allowed", 'Account pool "Team" does not allow Claude Code.', "allowed harnesses"],
      ["pool_sign_in_none_usable", "No sign-in available.", "Accounts & Pools"],
      ["harness_model_wire_unsupported", "Cannot reach model through Arc's endpoint.", "routing entry"],
      ["ordinary_agent_harness_unsupported", "Nova can run only on Claude Code, Codex or Antigravity.", "Run on"],
    ];
    for (const [code, reason, settingsText] of cases) {
      const entry = { harness: "claude" as const, code, reason };
      expect(chosenPlaceRefusal(entry)).toContain(settingsText);
      const redacted = chosenPlaceRefusal(entry, { redactSignInLocations: true });
      expect(redacted).toBe(`${reason} Nothing was started.`);
      expect(redacted).not.toContain(settingsText);
    }
  });

  it("omits fallback model names and settings advice from passedOverHarnessNote when sign-in locations are redacted", () => {
    const resting = { harness: "antigravity" as const, code: "pool_sign_in_resting", reason: "It is at its limit." };
    expect(passedOverHarnessNote("arc", [resting], true, "Claude Sonnet", { redactSignInLocations: true })).toBe(
      "The new chat runs on Arc: It is at its limit.",
    );
    expect(passedOverHarnessNote("arc", [notAllowed], true, undefined, { redactSignInLocations: true })).toBe(
      'The new chat runs on Arc: Account pool "Team" does not allow Claude Code (it allows Arc).',
    );
  });
});
