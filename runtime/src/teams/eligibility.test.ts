import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateAgentLocalResourcePrincipalCache,
  readAgentJailStatus,
} from "../agents/policy/local-resource-principal.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { liveTeamAgentFacts, teamMemberAgentRefusal, type TeamAgentFacts } from "./eligibility.js";
import { registerAgentsForTeamsTest } from "./registration.test-helpers.js";

function facts(registered: string[], jailed: string[] = [], unknown: string[] = []): TeamAgentFacts {
  return {
    isRegistered: (agentId) => registered.includes(agentId),
    jailStatus: (agentId) =>
      jailed.includes(agentId) ? "jailed" : unknown.includes(agentId) ? "unknown" : "not_jailed",
  };
}

describe("which agents may be team members", () => {
  it("a registered agent may, the main agent among them", () => {
    expect(teamMemberAgentRefusal("scout", facts(["main", "scout"]))).toBeNull();
    expect(teamMemberAgentRefusal("main", facts(["main", "scout"]))).toBeNull();
  });

  it("an agent id that is not registered is refused", () => {
    expect(teamMemberAgentRefusal("ghost", facts(["main"]))).toMatchObject({
      ok: false,
      code: "team_agent_not_registered",
    });
  });

  it.each(["engram", "passthrough"])("the system agent %s is refused even though it is registered", (agentId) => {
    expect(teamMemberAgentRefusal(agentId, facts(["main", agentId]))).toMatchObject({
      ok: false,
      code: "team_agent_not_eligible",
    });
  });

  it("a sandboxed agent is refused, and one whose jail cannot be read is refused too", () => {
    expect(teamMemberAgentRefusal("kiosk", facts(["kiosk"], ["kiosk"]))).toMatchObject({
      code: "team_agent_not_eligible",
    });
    expect(teamMemberAgentRefusal("blur", facts(["blur"], [], ["blur"]))).toMatchObject({
      code: "team_agent_not_eligible",
    });
  });
});

describe("the live facts read the composed registration", () => {
  let directory = "";

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "player-one-teams-eligibility-"));
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    invalidateAgentLocalResourcePrincipalCache();
    rmSync(directory, { recursive: true, force: true });
  });

  it("an agent on a connected instance may be a member; a sandboxed one may not", async () => {
    await registerAgentsForTeamsTest(directory, [
      { id: "main", default: true },
      { id: "peer-bot", runtime: { type: "a2a" } },
      { id: "kiosk", sandbox: { mode: "all" } },
    ]);
    // The fixture is what it says: the jail projection sees the sandbox.
    expect(readAgentJailStatus("kiosk")).toBe("jailed");
    const live = liveTeamAgentFacts();
    expect(teamMemberAgentRefusal("peer-bot", live)).toBeNull();
    expect(teamMemberAgentRefusal("kiosk", live)).toMatchObject({ code: "team_agent_not_eligible" });
    expect(teamMemberAgentRefusal("ghost", live)).toMatchObject({ code: "team_agent_not_registered" });
  });
});
