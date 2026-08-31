import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { clearAgentProfileCache, loadAgentRegistry } from "../agent-registry.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "../session-agent-authority.js";
import { createAgentsListTool } from "./agents-list-tool.js";

/**
 * The roster and the dispatch gate are two surfaces answering one question:
 * can this agent be given work. They are implemented separately and they have
 * disagreed in production.
 *
 * On 2026-08-13 `oc_agents_list` listed `passthrough` with `role: worker`
 * while `isAuthorizedSessionAgent` hard-rejected it, so `teammate({ action:
 * "start", agentId: "passthrough" })` failed with `Unknown agent
 * "passthrough". Use oc_agents_list to discover valid targets.` The error sent
 * the coordinator back to the very roster that had mislisted the target. Two
 * independent causes stacked: the authority exclusion, and an operator-editable
 * profile card on disk whose `role: worker` overrode the built-in
 * `role: passthrough` and put the relay into every coordinator's
 * agent-selection block.
 *
 * That was resolved by making the roster honest -- `dispatchable: false` with a
 * reason, keyed on identity rather than on the card. Both halves are covered by
 * their own tests. Neither covers the thing that actually broke, which is the
 * two of them agreeing, so a third kind of agent excluded on only one side
 * reproduces the dead end.
 *
 * The gate compared here is the identity half: registration authority plus
 * sandbox status. Per-session visibility is a different question (who may see
 * whom), not a property of the agent kind, so it is deliberately out of scope.
 *
 * 2026-09-01 (#649): the roster half now runs the REAL registry. It used to
 * be a stand-in that restated the registry's own `!!entry.sandbox`, so the two
 * surfaces were compared through a copy of one of them and the comparison
 * could not see a defect in the registry's classifier. `optedout` below --
 * `sandbox: {mode: "off"}`, the explicit opt-OUT marker -- is exactly the
 * agent kind the two surfaces disagreed on: the gate read the mode and called
 * it dispatchable, the roster read the key's presence and called it sandboxed.
 */

function readJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) throw new Error("agents_list returned no JSON text");
  return JSON.parse(text) as Record<string, unknown>;
}

const cfg = {
  agents: {
    defaults: { subagents: { allowAgents: ["*"] } },
    list: [
      { id: "main", default: true },
      { id: "wanda", name: "Wanda" },
      { id: "passthrough", name: "Passthrough" },
      { id: "engram", name: "Engram" },
      { id: "concierge", name: "Concierge", sandbox: { mode: "all" } },
      { id: "optedout", name: "Opted out", sandbox: { mode: "off" } },
    ],
  },
} as unknown as OpenClawConfig;

const AGENT_IDS = ["main", "wanda", "passthrough", "engram", "concierge", "optedout"] as const;

let stateDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  // The real registry reads profiles from the state dir. Redirecting the
  // directory is a filesystem boundary; the classification under comparison
  // still runs for real.
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-list-agreement-"));
  env = { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_TEST_FAST: "1" };
  clearAgentProfileCache();
  // The card that caused the incident: the relay advertising itself as an
  // ordinary worker. Written to disk now that the real registry reads it, so
  // the reserved-role override is genuinely exercised rather than assumed.
  const profileDir = path.join(stateDir, "agents", "passthrough");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "profile.json"),
    `${JSON.stringify({ agentId: "passthrough", role: "worker", domain: "general" })}\n`,
    "utf-8",
  );
});

afterEach(() => {
  clearAgentProfileCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const deps = {
  loadConfig: () => cfg,
  loadAgentRegistry: (config: OpenClawConfig) => loadAgentRegistry(config, { env }),
  getSessionProjectId: () => "project-a",
  projectMembershipSet: () => new Set<string>(AGENT_IDS),
};

async function rosterVerdicts(): Promise<Map<string, boolean>> {
  const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);
  const payload = readJsonResult(await tool.execute("test", {}));
  const agents = payload.agents as Array<{ id: string; dispatchable: boolean }>;
  return new Map(agents.map((agent) => [agent.id, agent.dispatchable]));
}

/**
 * What the spawn path decides, by identity: the registration-authority gate
 * that `teammate` hits first, then the sandbox exclusion behind it.
 */
function gateAccepts(agentId: string): boolean {
  const sessionKey = `agent:${agentId}:aa:1`;
  if (!isAuthorizedSessionAgent({ cfg, sessionKey })) {
    return false;
  }
  return !resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed;
}

describe("roster dispatchability agrees with the dispatch gate", () => {
  it("lists every agent in the fixture, so no case is silently skipped", async () => {
    expect([...(await rosterVerdicts()).keys()].toSorted()).toEqual([...AGENT_IDS].toSorted());
  });

  it("reaches the same verdict on both surfaces for every agent kind", async () => {
    const roster = await rosterVerdicts();
    const compared = AGENT_IDS.map((agentId) => ({
      agentId,
      roster: roster.get(agentId),
      gate: gateAccepts(agentId),
    }));
    // Written as one comparison rather than a loop of assertions so a failure
    // shows WHICH surface moved, for every agent at once.
    expect(compared).toEqual(
      compared.map((entry) => ({ agentId: entry.agentId, roster: entry.gate, gate: entry.gate })),
    );
  });

  it("keeps both surfaces refusing the relay, the memory agent and a sandboxed one", async () => {
    // Pins the direction too: an agreement test alone would pass if both
    // surfaces started accepting everything, and the sandbox case in
    // particular would pass vacuously if the fixture's sandbox shape were
    // wrong and neither surface saw a sandboxed agent at all.
    const roster = await rosterVerdicts();
    for (const agentId of ["passthrough", "engram", "concierge"]) {
      expect({ agentId, roster: roster.get(agentId), gate: gateAccepts(agentId) }).toEqual({
        agentId,
        roster: false,
        gate: false,
      });
    }
  });

  it("keeps both surfaces accepting an ordinary worker", async () => {
    const roster = await rosterVerdicts();
    expect({ roster: roster.get("wanda"), gate: gateAccepts("wanda") }).toEqual({
      roster: true,
      gate: true,
    });
  });

  it("keeps both surfaces accepting an agent that opted out of the sandbox", async () => {
    // The #649 disagreement, named. The gate reads `mode` and accepts; the
    // roster read the key's presence and refused, so a coordinator was told an
    // ordinary agent could not take delegated work. Fails against the
    // unfixed registry.
    const roster = await rosterVerdicts();
    expect({ roster: roster.get("optedout"), gate: gateAccepts("optedout") }).toEqual({
      roster: true,
      gate: true,
    });
  });

  it("refuses an agent that was never registered", () => {
    // The roster cannot list it at all, so agreement here means the gate says
    // no rather than falling through to a default.
    expect(gateAccepts("not-a-registered-agent")).toBe(false);
  });
});
