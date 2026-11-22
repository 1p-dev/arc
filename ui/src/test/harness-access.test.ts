import { describe, expect, it } from "vitest";
import { accessColumns, HARNESS_ACCESS_OPTIONS, harnessAccessLine } from "@/lib/harness-access";
import { harnessSettingsDraft, harnessSettingsPatch } from "@/lib/harness-agent-features";
import { HARNESS_ACCESS, type AgentHarness } from "@/lib/harness-agents";

/**
 * What a harness agent may change: three choices in the runtime's words, sent as `mayChange` and never as the columns
 * (`reach`, `readOnly`) they are stored in, so the two cannot disagree on the wire.
 */

const HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null,
  account: "arc",
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

describe("the three choices", () => {
  it("are the runtime's values, in order, with plain labels", () => {
    expect(HARNESS_ACCESS_OPTIONS.map((option) => option.value)).toEqual([...HARNESS_ACCESS]);
    expect(HARNESS_ACCESS_OPTIONS.map((option) => option.label)).toEqual(["Nothing (read only)", "Its folder", "Anything"]);
  });

  it("are stored in the columns the plan names: read-only, folder reach, and the computer's own reach", () => {
    expect(accessColumns("nothing")).toEqual({ readOnly: true, reach: "folder" });
    expect(accessColumns("folder")).toEqual({ readOnly: false, reach: "folder" });
    expect(accessColumns("anything")).toEqual({ readOnly: false, reach: "computer" });
  });
});

describe("the sentence under the choice", () => {
  it("says the container is the limit on Arc's own computer, and the folder is on a paired one", () => {
    expect(harnessAccessLine("folder", null)).toContain("the container is the limit");
    expect(harnessAccessLine("folder", null)).toContain("The folder limit holds on a paired computer.");
    const paired = harnessAccessLine("folder", "runner-host");
    expect(paired).toContain("runner-host");
    expect(paired).not.toContain("container");
  });

  it("names the computer for anything, and says the sandbox is off", () => {
    expect(harnessAccessLine("anything", "runner-host")).toContain("any file on runner-host");
    expect(harnessAccessLine("anything", "runner-host")).toContain("sandbox off");
    expect(harnessAccessLine("anything", null)).toContain("sandbox off");
    // Who may choose it is the runtime's rule (an agent's wider choice waits on a card), not a claim of the page's.
    expect(harnessAccessLine("anything", null)).not.toContain("Only you");
  });

  it("says nothing changes for read only", () => {
    expect(harnessAccessLine("nothing", null)).toContain("read files");
  });
});

describe("the patch the page sends", () => {
  it("names what it may change and never the columns it is stored in", () => {
    for (const mayChange of HARNESS_ACCESS) {
      const patch = harnessSettingsPatch({ ...HARNESS, mayChange: mayChange === "folder" ? "nothing" : "folder" }, { ...harnessSettingsDraft(HARNESS), mayChange });
      expect(patch).toEqual({ mayChange });
      expect(patch).not.toHaveProperty("reach");
      expect(patch).not.toHaveProperty("readOnly");
    }
  });

  it("is empty for a row stored some other way that nobody changed: an older build's read-only with computer reach reads as nothing and is never rewritten", () => {
    const stored = { ...HARNESS, mayChange: "nothing" as const, readOnly: true, reach: "computer" as const };

    expect(harnessSettingsPatch(stored, harnessSettingsDraft(stored))).toBeNull();
  });
});
