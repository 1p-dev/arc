import { describe, expect, it } from "vitest";
import type { MachineRecord } from "../../machines/types.js";
import { sameAccountSignIns, storedSignInHomes } from "../auth-profiles/machine-sign-in-credential.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import {
  buildMachineSignInUsageEntries,
  listHarnessSidekickComputers,
  type MachineSignInUsageDeps,
} from "./machine-sign-in-usage.js";

/**
 * The status corner's tile for a vendor CLI's own sign-in: one entry per harness agent on that harness with a
 * paired Sidekick computer. When the provider shares no quota left, an entry has no windows; its plan, status and
 * rest come from the account Arc keeps for the sign-in, the rest being that account's own usage cooldown.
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
  provider = "google-antigravity",
): MachineSignInCredential {
  return {
    type: "machine",
    provider,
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
}): MachineSignInUsageDeps {
  return {
    agents: () => params.agents as ReturnType<MachineSignInUsageDeps["agents"]>,
    readMachine: (name) => MACHINES[name],
    store: () => params.store ?? { version: 1, profiles: {} },
    now: () => NOW,
  };
}

const ON_PC = [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }];

const agyEntries = (d: MachineSignInUsageDeps) =>
  buildMachineSignInUsageEntries(
    {
      provider: "google-antigravity",
      harness: "antigravity",
      displayName: (name) => `Google · ${name}`,
    },
    d,
  );

describe("machine sign-in CLI usage entries", () => {
  it("gives one entry per paired computer a harness agent runs on, shared by the agents there, and none to others", () => {
    const entries = agyEntries(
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
    const [entry] = agyEntries(deps({ agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }] }));
    expect(entry).toEqual({
      provider: "antigravity",
      displayName: "Google · pc",
      windows: [],
      profileId: "google-antigravity:node-pc",
      signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
    });
  });

  it("names the plan the account holds, the one a session named, with no windows", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [ID]: account("signed-in", { plan: "Google AI Ultra" }) },
    };
    const [entry] = agyEntries(deps({ agents: ON_PC, store }));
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
    expect(agyEntries(deps({ agents: ON_PC, store }))[0].resting).toEqual({ until, reason: "limit" });
    const ended = { ...store, usageStats: { [ID]: { usageCooldownUntil: NOW - 1, usageCooldownReason: "limit" } } };
    expect(agyEntries(deps({ agents: ON_PC, store: ended }))[0]).not.toHaveProperty("resting");
  });

  it("carries its account's status and email, marked when the email was only told", () => {
    const told = agyEntries(
      deps({
        agents: ON_PC,
        store: { version: 1, profiles: { [ID]: account("expired", { emailTold: "1" }, "sam@example.com") } },
      }),
    )[0];
    expect(told.profileId).toBe(ID);
    expect(told.signIn).toMatchObject({ status: "expired", email: "sam@example.com", emailTold: true });
    const checked = agyEntries(
      deps({
        agents: ON_PC,
        store: { version: 1, profiles: { [ID]: account("signed-in", undefined, "sam@example.com") } },
      }),
    )[0];
    expect(checked.signIn).toMatchObject({ status: "signed-in", email: "sam@example.com" });
    expect(checked.signIn).not.toHaveProperty("emailTold");
  });

  it("carries the operator-defined displayName on signIn.customName and omits it when unset", () => {
    const named = agyEntries(
      deps({
        agents: ON_PC,
        store: {
          version: 1,
          profiles: {
            [ID]: account("signed-in", { displayName: "Antigravity d1", plan: "Google AI Ultra" }, "sam@example.com"),
          },
        },
      }),
    )[0];
    expect(named.signIn.customName).toBe("Antigravity d1");
    expect(named.displayName).toBe("Google · pc");

    const unnamed = agyEntries(
      deps({
        agents: ON_PC,
        store: {
          version: 1,
          profiles: { [ID]: account("signed-in", { plan: "Google AI Ultra" }, "sam@example.com") },
        },
      }),
    )[0];
    expect(unnamed.signIn).not.toHaveProperty("customName");
  });
});

describe("sign-in homes kept on their own", () => {
  const machine: MachineRecord = { name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" };
  const home = (nodeId: string, h: string, seenEmail?: string): MachineSignInCredential => ({
    type: "machine",
    provider: "google-antigravity",
    nodeId,
    home: h,
    status: "signed-in",
    statusAt: 1,
    ...(seenEmail ? { metadata: { seenEmail } } : {}),
  });

  it("lists a stored home with no agent beside the agents' own, once each", () => {
    const listed = listHarnessSidekickComputers("antigravity", {
      agents: () => [
        { agentId: "agy-a", harness: "antigravity", machine: "dev-wsl", signInHome: null },
        { agentId: "agy-b", harness: "antigravity", machine: "dev-wsl", signInHome: "agy2-home" },
      ],
      readMachine: (name) => (name === "dev-wsl" ? machine : undefined),
      storedHomes: () => [
        { name: "dev-wsl", nodeId: "node-wsl", home: "agy2-home" },
        { name: "dev-wsl", nodeId: "node-wsl", home: "agy3-home" },
      ],
    });
    expect(listed).toEqual([
      { harness: "antigravity", computer: { name: "dev-wsl", nodeId: "node-wsl" }, agentIds: ["agy-a"] },
      {
        harness: "antigravity",
        computer: { name: "dev-wsl", nodeId: "node-wsl", home: "agy2-home" },
        agentIds: ["agy-b"],
      },
      { harness: "antigravity", computer: { name: "dev-wsl", nodeId: "node-wsl", home: "agy3-home" }, agentIds: [] },
    ]);
  });

  it("reads stored homes only from machine entries of the provider whose id matches", () => {
    const store: Pick<AuthProfileStore, "profiles"> = {
      profiles: {
        "google-antigravity:node-wsl~agy3-home": home("node-wsl", "agy3-home"),
        "google-antigravity:node-wsl~wrong-home": home("node-wsl", "agy4-home"),
        "google-antigravity:node-wsl": { ...home("node-wsl", "x"), home: undefined },
        "other:node-wsl~agy5-home": { ...home("node-wsl", "agy5-home"), provider: "other" },
      },
    };
    expect(storedSignInHomes(store, "google-antigravity")).toEqual([{ nodeId: "node-wsl", home: "agy3-home" }]);
  });

  it("pairs sign-ins of one account by the seen email only, in any case", () => {
    const store: Pick<AuthProfileStore, "profiles"> = {
      profiles: {
        "google-antigravity:node-wsl~agy2-home": home("node-wsl", "agy2-home", "Coder@example.test"), // pii-ok
        "google-antigravity:node-wsl~agy3-home": home("node-wsl", "agy3-home", "coder@example.test"), // pii-ok
        "google-antigravity:node-wsl~agy4-home": {
          ...home("node-wsl", "agy4-home"),
          email: "coder@example.test", // pii-ok
        },
      },
    };
    expect(sameAccountSignIns(store, "google-antigravity:node-wsl~agy2-home").map((s) => s.profileId)).toEqual([
      "google-antigravity:node-wsl~agy3-home",
    ]);
    expect(sameAccountSignIns(store, "google-antigravity:node-wsl~agy4-home")).toEqual([]);
  });
});

const EXPECTED_EMAIL = "frank-coder@example.test"; // pii-ok: fake address

describe("a sign-in's identity on Accounts", () => {
  const signIn = (metadata: Record<string, string>, email = EXPECTED_EMAIL): MachineSignInCredential => ({
    // pii-ok: fake address
    type: "machine",
    provider: "google-antigravity",
    nodeId: "node-wsl",
    status: "signed-in",
    statusAt: 1,
    email, // pii-ok
    metadata,
  });
  const entryFor = (account: MachineSignInCredential) =>
    buildMachineSignInUsageEntries(
      { provider: "google-antigravity", harness: "antigravity", displayName: (name) => name },
      {
        agents: () => [{ agentId: "agy-a", harness: "antigravity", machine: "dev-wsl", signInHome: null }],
        readMachine: () => ({ name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" }),
        store: () => ({ version: 1, profiles: { "google-antigravity:node-wsl": account } }),
        now: () => 2,
      },
    )[0]?.signIn;

  it("carries the check mark, the drift with both emails and its time, and the restore recheck", () => {
    expect(
      entryFor(
        signIn({
          identityCheck: "1",
          identityDriftAt: "1700",
          seenEmail: "someone-else@example.test", // pii-ok
          identityRecheckDue: "1",
        }),
      ),
    ).toMatchObject({
      identityCheck: true,
      identityDrift: {
        expected: "frank-coder@example.test", // pii-ok
        seen: "someone-else@example.test", // pii-ok
        since: 1700,
      },
      identityRecheckDue: true,
    });
  });

  it("carries none of them on a settled account", () => {
    const fields = entryFor(signIn({ identityAnchored: "1", seenEmail: "frank-coder@example.test" })); // pii-ok
    expect(fields?.identityCheck).toBeUndefined();
    expect(fields?.identityDrift).toBeUndefined();
    expect(fields?.identityRecheckDue).toBeUndefined();
  });
});
