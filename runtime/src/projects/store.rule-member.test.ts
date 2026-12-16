import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { isRuleMemberAgent, setSystemAgentIds } from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-rule-member-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("isRuleMemberAgent", () => {
  it("is true for the primary agent, System agents and General", () => {
    setSystemAgentIds(["coordinator"]);
    expect(isRuleMemberAgent("main")).toBe(true);
    expect(isRuleMemberAgent("coordinator")).toBe(true);
    expect(isRuleMemberAgent("engram")).toBe(true);
    expect(isRuleMemberAgent("passthrough")).toBe(true);
    expect(isRuleMemberAgent("general")).toBe(true);
  });

  it("is true for a seeded harness agent only once its harness row is seeded", async () => {
    expect(isRuleMemberAgent("claude")).toBe(false);
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    expect(isRuleMemberAgent("claude")).toBe(true);
    // A harness agent somebody made is an ordinary member.
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(isRuleMemberAgent("robin")).toBe(false);
  });

  it("is false for an ordinary agent", () => {
    setSystemAgentIds(["coordinator"]);
    expect(isRuleMemberAgent("team-agent")).toBe(false);
    expect(isRuleMemberAgent("shared-runner")).toBe(false);
  });
});
