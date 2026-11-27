import { describe, expect, it } from "vitest";
import type { AuthProfileStore, MachineSignInCredential } from "../../../agents/auth-profiles/types.js";
import type { MachineRecord } from "../../../machines/types.js";
import { antigravityUsageEntries, type AntigravityUsageDeps } from "./usage.js";

/**
 * The status corner's tile for each Antigravity CLI sign-in: one entry per harness agent on Antigravity CLI with a
 * paired computer. Google shares no quota left, so an entry has no windows; its plan, status and rest come from the
 * account Arc keeps for the sign-in, the rest being that account's own usage cooldown.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const ID = "google-antigravity:node-pc";

const MACHINES: Record<string, MachineRecord> = {
  pc: { name: "pc", kind: "sidekick", nodeId: "node-pc" } as MachineRecord,
  mac: { name: "mac", kind: "sidekick", nodeId: "node-mac" } as MachineRecord,
  box: { name: "box", kind: "ssh" } as MachineRecord,
};

function account(
  status: MachineSignInCredential["status"],
  metadata?: Record<string, string>,
  email?: string,
): MachineSignInCredential {
  return {
    type: "machine",
    provider: "google-antigravity",
    nodeId: "node-pc",
    status,
    statusAt: NOW,
    ...(email ? { email } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function deps(params: {
  agents: Array<{ agentId: string; harness: string; machine: string | null }>;
  store?: AuthProfileStore;
}): AntigravityUsageDeps {
  return {
    agents: () => params.agents as ReturnType<AntigravityUsageDeps["agents"]>,
    readMachine: (name) => MACHINES[name],
    store: () => params.store ?? { version: 1, profiles: {} },
    now: () => NOW,
  };
}

const ON_PC = [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }];

describe("Antigravity CLI usage entries", () => {
  it("gives one entry per paired computer an Antigravity agent runs on, shared by the agents there, and none to others", () => {
    const entries = antigravityUsageEntries(
      deps({
        agents: [
          { agentId: "agy-pc", harness: "antigravity", machine: "pc" },
          { agentId: "agy-pc-2", harness: "antigravity", machine: "pc" },
          { agentId: "agy-mac", harness: "antigravity", machine: "mac" },
          { agentId: "agy-here", harness: "antigravity", machine: null },
          { agentId: "agy-ssh", harness: "antigravity", machine: "box" },
          { agentId: "agy-gone", harness: "antigravity", machine: "unpaired" },
          { agentId: "coder", harness: "claude", machine: "pc" },
        ],
      }),
    );
    expect(entries.map((entry) => entry.signIn)).toEqual([
      { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc", "agy-pc-2"] },
      { harness: "antigravity", nodeId: "node-mac", computerName: "mac", agentIds: ["agy-mac"] },
    ]);
    // Keyed by the account Arc keeps for the sign-in on each computer, so a screen matches it to the account's row.
    expect(entries.map((entry) => entry.profileId)).toEqual([
      "google-antigravity:node-pc",
      "google-antigravity:node-mac",
    ]);
  });

  it("names the tile by the computer, with no windows, no plan and no rest before its account exists", () => {
    const [entry] = antigravityUsageEntries(
      deps({ agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }] }),
    );
    expect(entry).toEqual({
      provider: "antigravity",
      displayName: "Google · pc",
      windows: [],
      profileId: "google-antigravity:node-pc",
      signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
    });
  });

  it("names the plan the account holds, the one a session named, with no windows: Google shares none", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [ID]: account("signed-in", { plan: "Google AI Ultra" }) },
    };
    const [entry] = antigravityUsageEntries(deps({ agents: ON_PC, store }));
    expect(entry.plan).toBe("Google AI Ultra");
    expect(entry.windows).toEqual([]);
    expect(entry).not.toHaveProperty("lastSuccessAt");
  });

  it("rests while the account's usage cooldown runs, and not after", () => {
    const until = NOW + 15 * 60_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [ID]: account("signed-in") },
      usageStats: { [ID]: { usageCooldownUntil: until, usageCooldownReason: "limit" } },
    };
    expect(antigravityUsageEntries(deps({ agents: ON_PC, store }))[0].resting).toEqual({ until, reason: "limit" });
    const ended = { ...store, usageStats: { [ID]: { usageCooldownUntil: NOW - 1, usageCooldownReason: "limit" } } };
    expect(antigravityUsageEntries(deps({ agents: ON_PC, store: ended }))[0]).not.toHaveProperty("resting");
  });

  it("carries its account's status and email, marked when the email was only told", () => {
    const told = antigravityUsageEntries(
      deps({
        agents: ON_PC,
        store: { version: 1, profiles: { [ID]: account("expired", { emailTold: "1" }, "sam@example.com") } },
      }),
    )[0];
    expect(told.profileId).toBe(ID);
    expect(told.signIn).toMatchObject({ status: "expired", email: "sam@example.com", emailTold: true });
    const checked = antigravityUsageEntries(
      deps({
        agents: ON_PC,
        store: { version: 1, profiles: { [ID]: account("signed-in", undefined, "sam@example.com") } },
      }),
    )[0];
    expect(checked.signIn).toMatchObject({ status: "signed-in", email: "sam@example.com" });
    expect(checked.signIn).not.toHaveProperty("emailTold");
  });
});
