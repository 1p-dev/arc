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
import { clearRuntimeConfigSnapshot, type PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { registerAgentsForTeamsTest } from "../registration.test-helpers.js";
import { liveAgents } from "./live-agents.js";
import { teamOf } from "./placement.test-helpers.js";
import { placementScope } from "./scope.js";

// The routing store is read for real elsewhere; here a model is set for an agent by name, so one
// that runs on a fixture provider needs no rule written for it.
const routed = vi.hoisted(() => ({ primary: new Map<string, string>() }));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../agents/agent-scope.js")>();
  return {
    ...original,
    resolveAgentEffectiveModelPrimary: (cfg: PlayerOneConfig, agentId: string) =>
      routed.primary.get(agentId) ?? original.resolveAgentEffectiveModelPrimary(cfg, agentId),
  };
});

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-placement-agents-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  routed.primary.clear();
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

// Protocol test 5b: a manager's `among "any"` placed four workers on `dev-fake-*` stubs on the dev
// host, and every one failed. A stub answers with canned text, so no real work goes to one.
describe("placement never offers a test stub, however it is asked", () => {
  it("a dev-fake agent, or an agent routed to a fixture provider; the real agents beside them it does", async () => {
    await registerAgentsForTeamsTest(directory, [
      { id: "main", default: true },
      { id: "lex" },
      { id: "opal" },
      { id: "dev-fake-16k" },
      { id: "dev-fake-tool-128k" },
      { id: "harness-bot" },
      { id: "fake-routed" },
    ]);
    routed.primary.set("harness-bot", "player-one-test-harness/responses-16k");
    routed.primary.set("fake-routed", "player-one-dev-fake/echo-32k");
    routed.primary.set("opal", "anthropic/claude-sonnet-5-5");
    const everyone = ["main", "lex", "opal", "dev-fake-16k", "dev-fake-tool-128k", "harness-bot", "fake-routed"];
    const read = liveAgents({ agentId: "main" });
    const facts = {
      callerAgentId: "main",
      projectAgents: new Set(everyone),
      choosable: (agentId: string) => read(agentId).choosable,
    };

    const any = placementScope({ among: "any" }, { ...facts, teams: [] });
    expect(any.ok && any.scope.candidates.map((candidate) => candidate.agentId)).toEqual(["lex", "opal"]);

    // A team that holds the stubs considers the real members alone, as it does for any agent it may not choose.
    const mixed = teamOf(
      "0a1b2c3d-0000-4000-8000-0000000000bb",
      "Stubs",
      everyone.map((agentId) => ({ agentId })),
    );
    const members = placementScope({ team: "Stubs" }, { ...facts, teams: [mixed] });
    expect(members.ok && members.scope.candidates.map((candidate) => candidate.agentId)).toEqual(["lex", "opal"]);

    // The reader says so for a stub itself, and still says yes for a real agent.
    expect(read("dev-fake-16k").choosable).toBe(false);
    expect(read("lex").choosable).toBe(true);
  });
});
