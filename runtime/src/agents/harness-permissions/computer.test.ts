import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_HARNESS,
  CLAUDE_HARNESS,
  HARNESS_IDS,
  HARNESSES,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import { checkHarnessComputer, type HarnessComputerPlan } from "./computer.js";

const LINUX = { connected: true, platform: "linux", displayName: "Sam's server", relay: true };
const folder: HarnessComputerPlan = { name: "sams-server", nodeId: "n1", reach: "folder" };
const computer: HarnessComputerPlan = { ...folder, reach: "computer" };

function check(params: Partial<Parameters<typeof checkHarnessComputer>[0]>) {
  return checkHarnessComputer({
    definition: CLAUDE_HARNESS,
    computer: folder,
    facts: LINUX,
    agentId: "robin",
    ...params,
  });
}

describe("whether a harness agent's session can run on its paired computer", () => {
  it("runs Claude Code with folder reach in its own sandbox on Linux and macOS", () => {
    expect(check({})).toEqual({ ok: true, reach: "folder" });
    expect(check({ facts: { ...LINUX, platform: "darwin" } })).toEqual({ ok: true, reach: "folder" });
  });

  it("runs with computer reach, the operator's yes, without asking for a sandbox", () => {
    expect(check({ definition: OPENCODE_HARNESS, computer })).toEqual({ ok: true, reach: "computer" });
    expect(check({ computer, facts: { ...LINUX, platform: "freebsd" } })).toEqual({ ok: true, reach: "computer" });
  });

  // Frank, 21 Nov 2026: "they should ALL be working the same way or they're not working". A bridged harness runs there
  // only with Arc's MCP, which needs Sidekick to carry its relay socket.
  it("refuses a bridged harness on a Sidekick that carries no relay, and says to update it, whatever the reach", () => {
    for (const id of HARNESS_IDS.filter((harness) => HARNESSES[harness].mcp.arcMcp === "stdio-bridge")) {
      for (const verdict of [
        check({ definition: HARNESSES[id], computer, facts: { ...LINUX, relay: false } }),
        check({ definition: HARNESSES[id], computer, facts: { ...LINUX, relay: undefined } }),
      ]) {
        expect(verdict.ok, id).toBe(false);
        expect(!verdict.ok && verdict.error, id).toContain("Update Sidekick on Sam's server");
      }
      expect(check({ definition: HARNESSES[id], computer }), id).toEqual({ ok: true, reach: "computer" });
    }
    // Claude Code takes Arc's MCP inside its ACP connection, which needs no relay.
    expect(check({ facts: { ...LINUX, relay: false } })).toEqual({ ok: true, reach: "folder" });
  });

  it("refuses folder reach where the harness has no sandbox, and says the operator can let it change anything", () => {
    for (const verdict of [
      check({ definition: OPENCODE_HARNESS }),
      check({ facts: { ...LINUX, platform: "freebsd" } }),
      check({ facts: { ...LINUX, platform: undefined } }),
    ]) {
      expect(verdict.ok).toBe(false);
      expect(!verdict.ok && verdict.error).toContain("let robin change anything");
      expect(!verdict.ok && verdict.error).toContain("robin");
    }
  });

  it("refuses folder reach for an ordinary agent without naming a non-existent agent-page toggle", () => {
    const verdict = check({
      definition: ANTIGRAVITY_HARNESS,
      computer: { ...folder, ordinaryAgent: true },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.error).toContain("without a sandbox");
      expect(verdict.error).toContain("Ask another agent in one of your chats");
      expect(verdict.error).toContain("approve the access card there once");
      expect(verdict.error).not.toContain("on its page");
    }
  });

  it("refuses Windows for harnesses that do not run on Windows yet, whatever the reach", () => {
    for (const platform of ["win32", "Windows 11"]) {
      const verdict = check({ computer, facts: { ...LINUX, platform } });
      expect(verdict.ok).toBe(false);
      expect(!verdict.ok && verdict.error).toContain("cmd.exe");
    }
  });

  it("refuses bridged Windows harnesses until Sidekick carries the Windows relay, naming the Sidekick version", () => {
    const noRelay = check({
      definition: ANTIGRAVITY_HARNESS,
      computer,
      facts: {
        connected: true,
        platform: "win32",
        displayName: "WORKSTATION1",
        relay: false,
        sidekickVersion: "1.2.0",
      },
    });
    expect(noRelay).toEqual({
      ok: false,
      error:
        "Antigravity CLI needs a Sidekick with the Windows relay, newer than 1.2.0, on WORKSTATION1. Update Sidekick on WORKSTATION1, then send again.",
    });

    const noVersion = check({
      definition: ANTIGRAVITY_HARNESS,
      computer,
      facts: { connected: true, platform: "win32", displayName: "WORKSTATION1", relay: false },
    });
    expect(noVersion).toEqual({
      ok: false,
      error:
        "Antigravity CLI needs a newer Sidekick with the Windows relay on WORKSTATION1. Update Sidekick on WORKSTATION1, then send again.",
    });

    // With the Windows relay cap present, computer reach runs; folder reach still needs a sandbox.
    expect(
      check({
        definition: ANTIGRAVITY_HARNESS,
        computer,
        facts: {
          connected: true,
          platform: "win32",
          displayName: "WORKSTATION1",
          relay: true,
          sidekickVersion: "1.3.0",
        },
      }),
    ).toEqual({ ok: true, reach: "computer" });
    expect(
      check({
        definition: ANTIGRAVITY_HARNESS,
        computer: folder,
        facts: { connected: true, platform: "win32", displayName: "WORKSTATION1", relay: true },
      }).ok,
    ).toBe(false);

    // An over-acp harness that supports Windows is not refused by the relay check.
    const claudeWin = {
      ...CLAUDE_HARNESS,
      runsOn: ["linux", "macos", "windows"] as const,
      acp: { ...CLAUDE_HARNESS.acp, windows: { command: "claude.exe", args: ["acp"] } },
    };
    expect(
      check({
        definition: claudeWin,
        computer,
        facts: {
          connected: true,
          platform: "win32",
          displayName: "WORKSTATION1",
          relay: false,
          sidekickVersion: "1.2.0",
        },
      }),
    ).toEqual({ ok: true, reach: "computer" });
  });

  it("refuses a computer that is not connected, by its shown name", () => {
    const verdict = check({ facts: { connected: false } });
    expect(!verdict.ok && verdict.error).toMatch(/^sams-server is not connected/u);
  });
});
