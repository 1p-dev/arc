import { describe, expect, it } from "vitest";
import type { OnboardStatus, ProviderInfo } from "../../agents/auth-profiles/onboard-status.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { agentUseSetterName, withAgentUse } from "./onboard-agent-use.js";

// Who set an account's "Let my agents use it" switch, as its Accounts row names them (A-1127-11): the operator is
// "you" in the UI, and an agent is its name, else its id. Never the session key an agent's setting is stored with,
// and never the why after it (Frank, 27 Nov 2026: no ids in what he sees).

const AT = "2026-11-27T11:45:57.000Z";
const MAI_KEY = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const WHY = "Frank's decision in his own chat";
const NAMES: Record<string, string> = { main: "Mai" };
const agentName = (agentId: string) => NAMES[agentId] ?? agentId;

function store(by: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "google-antigravity:node-1": {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      },
    },
    agentUse: { "google-antigravity:node-1": { allowed: true, by, at: AT } },
  };
}

const row: ProviderInfo = {
  id: "google-antigravity:node-1",
  provider: "google-antigravity",
  source: "profile",
  providerSwitchedOff: false,
};
const status: OnboardStatus = { hasCredentials: true, sources: [], providers: [row] };

function agentUseOfRow(by: string) {
  const held = store(by);
  const shown = withAgentUse(status, {
    store: () => held,
    harnessAccounts: () => new Set([row.id]),
    agentName,
  });
  return shown.providers[0]?.agentUse;
}

describe("who set an account's agent-use switch, as its row names them", () => {
  it("an agent's setting, stored as its session key and why, names the agent and shows neither", () => {
    const agentUse = agentUseOfRow(`${MAI_KEY}: ${WHY}`);
    expect(agentUse?.setterName).toBe("Mai");
    expect(agentUse?.allowed).toBe(true);
    expect(agentUseSetterName(`${MAI_KEY}: ${WHY}`, agentName)).toBe("Mai");
  });

  it("the operator's setting has no name: the row says you", () => {
    const agentUse = agentUseOfRow("operator");
    expect(agentUse?.setting?.by).toBe("operator");
    expect(agentUse).not.toHaveProperty("setterName");
  });

  it("the upgrade's setting names nobody: never the main agent (the row says set by the upgrade)", () => {
    expect(agentUseSetterName("upgrade", agentName)).toBeUndefined();
    const agentUse = agentUseOfRow("upgrade");
    expect(agentUse?.setting?.by).toBe("upgrade");
    expect(agentUse).not.toHaveProperty("setterName");
  });

  it("an agent with no name is shown by its id, not its session key", () => {
    expect(agentUseOfRow(`agent:scout:aa:0b1c: ${WHY}`)?.setterName).toBe("scout");
  });

  it("a setting stored without a why still names the agent", () => {
    expect(agentUseSetterName(MAI_KEY, agentName)).toBe("Mai");
  });

  it("a row nobody set has no setter", () => {
    const held: AuthProfileStore = { ...store("operator"), agentUse: {} };
    const shown = withAgentUse(status, { store: () => held, harnessAccounts: () => new Set([row.id]), agentName });
    expect(shown.providers[0]?.agentUse).not.toHaveProperty("setterName");
    expect(shown.providers[0]?.agentUse).not.toHaveProperty("setting");
  });
});
