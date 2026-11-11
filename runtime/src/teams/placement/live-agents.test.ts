/**
 * The agents placement may choose, read with the live facts: the composed
 * registration, the jail projection and the connected-instance check, not a
 * stand-in (`placement.test-helpers.ts` stands in for them everywhere else).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentProfileFactsCache } from "../../agents/agent-profiles/guess.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { clearRuntimeConfigSnapshot } from "../../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { registerAgentsForTeamsTest } from "../registration.test-helpers.js";
import { liveAgents } from "./live-agents.js";
import { teamOf } from "./placement.test-helpers.js";
import { placementScope } from "./scope.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-placement-agents-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  invalidateAgentProfileFactsCache();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const AGENTS = ["main", "lex", "kiosk", "engram", "peer-bot"];

describe("placement never considers, by the live facts", () => {
  it("a sandboxed agent, a system agent or an agent on a connected instance; the local agent beside them, it does", async () => {
    await registerAgentsForTeamsTest(directory, [
      { id: "main", default: true },
      { id: "lex" },
      { id: "kiosk", sandbox: { mode: "all" } },
      { id: "engram" },
      { id: "peer-bot", runtime: { type: "a2a" } },
    ]);
    const read = liveAgents({ agentId: "main" });
    const facts = {
      callerAgentId: "main",
      projectAgents: new Set(AGENTS),
      choosable: (agentId: string) => read(agentId).choosable,
    };

    const any = placementScope({ among: "any" }, { ...facts, teams: [] });
    expect(any.ok && any.scope.candidates.map((candidate) => candidate.agentId)).toEqual(["lex"]);

    // Members of a team are read the same way: a team that holds them all considers lex alone.
    const mixed = teamOf(
      "0a1b2c3d-0000-4000-8000-0000000000aa",
      "Mixed",
      AGENTS.map((agentId) => ({ agentId })),
    );
    const members = placementScope({ team: "Mixed" }, { ...facts, teams: [mixed] });
    expect(members.ok && members.scope.candidates.map((candidate) => candidate.agentId)).toEqual(["lex"]);
  });
});
