import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, OPENCODE_HARNESS } from "../../canon/harnesses/index.js";
import { checkHarnessComputer, type HarnessComputerPlan } from "./computer.js";

const LINUX = { connected: true, platform: "linux", displayName: "Sam's server" };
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

  it("refuses Windows, where an adapter starts through cmd.exe, whatever the reach", () => {
    for (const platform of ["win32", "Windows 11"]) {
      const verdict = check({ computer, facts: { ...LINUX, platform } });
      expect(verdict.ok).toBe(false);
      expect(!verdict.ok && verdict.error).toContain("cmd.exe");
    }
  });

  it("refuses a computer that is not connected, by its shown name", () => {
    const verdict = check({ facts: { connected: false } });
    expect(!verdict.ok && verdict.error).toMatch(/^sams-server is not connected/u);
  });
});
