import { describe, expect, it } from "vitest";
import type { AgySignInRecord } from "../acp/harness-client/antigravity-quota-store.js";
import type { AgyQuota, AgyResting } from "../acp/harness-client/antigravity-quota.js";
import type { MachineSignInCredential } from "../agents/auth-profiles/types.js";
import type { MachineRecord } from "../machines/types.js";
import {
  ANTIGRAVITY_PLAN_HIGH,
  ANTIGRAVITY_PLAN_LOW,
  antigravityUsageEntries,
  type AntigravityUsageDeps,
} from "./antigravity-usage.js";

/**
 * The status corner's tile for each Antigravity CLI sign-in: one entry per harness agent on Antigravity CLI with a
 * paired computer, drawn from the stored reads only.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const READ_AT = NOW - 5 * 60_000;
const WEEK_RESET = Date.parse("2026-12-03T21:17:23Z");
const FIVE_H_RESET = Date.parse("2026-11-27T01:00:00Z");

const QUOTA: AgyQuota = {
  readAt: READ_AT,
  groups: [
    {
      name: "Gemini Models",
      models: ["Gemini 3.8 Flash"],
      buckets: [
        { id: "gemini-weekly", window: "weekly", remainingFraction: 0.45, resetsAt: WEEK_RESET },
        { id: "gemini-5h", window: "5h", remainingFraction: 0.9, resetsAt: FIVE_H_RESET },
      ],
    },
    {
      name: "Claude and GPT models",
      models: [],
      buckets: [
        { id: "3p-weekly", window: "weekly", remainingFraction: 1 },
        { id: "3p-5h", window: "5h", remainingFraction: 0, resetsAt: FIVE_H_RESET },
      ],
    },
  ],
};

const MACHINES: Record<string, MachineRecord> = {
  pc: { name: "pc", kind: "sidekick", nodeId: "node-pc" } as MachineRecord,
  mac: { name: "mac", kind: "sidekick", nodeId: "node-mac" } as MachineRecord,
  box: { name: "box", kind: "ssh" } as MachineRecord,
};

function deps(params: {
  agents: Array<{ agentId: string; harness: string; machine: string | null }>;
  records?: Record<string, AgySignInRecord>;
  resting?: Record<string, AgyResting>;
  accounts?: Record<string, MachineSignInCredential>;
}): AntigravityUsageDeps {
  return {
    agents: () => params.agents as ReturnType<AntigravityUsageDeps["agents"]>,
    readMachine: (name) => MACHINES[name],
    readSignIn: ({ nodeId }) => params.records?.[nodeId],
    resting: ({ nodeId }) => params.resting?.[nodeId],
    account: (nodeId) => params.accounts?.[nodeId],
    now: () => NOW,
  };
}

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

  it("names the tile by the computer and says the sign-in was not read yet, with no windows and no read time", () => {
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

  it("maps each group's buckets to windows with their reset times, the read time and the inferred plan", () => {
    const [entry] = antigravityUsageEntries(
      deps({
        agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
        records: { "node-pc": { nodeId: "node-pc", quota: QUOTA } },
      }),
    );
    expect(entry.windows).toEqual([
      { label: "Gemini Models · Week", usedPercent: 55, resetAt: WEEK_RESET, accountWide: false },
      { label: "Gemini Models · 5h", usedPercent: 10, resetAt: FIVE_H_RESET, accountWide: false },
      { label: "Claude and GPT models · Week", usedPercent: 0, accountWide: false },
      { label: "Claude and GPT models · 5h", usedPercent: 100, resetAt: FIVE_H_RESET, accountWide: false },
    ]);
    expect(entry.lastSuccessAt).toBe(READ_AT);
    expect(entry.observedAt).toBe(READ_AT);
    expect(entry.plan).toBe(ANTIGRAVITY_PLAN_HIGH);
    expect(entry.resting).toBeUndefined();
  });

  it("infers the lower pair of plans from a weekly-only Gemini group, and none without a Gemini group", () => {
    const weeklyOnly: AgyQuota = { ...QUOTA, groups: [{ ...QUOTA.groups[0], buckets: [QUOTA.groups[0].buckets[0]] }] };
    const noGemini: AgyQuota = { ...QUOTA, groups: [QUOTA.groups[1]] };
    const plans = [weeklyOnly, noGemini].map(
      (quota) =>
        antigravityUsageEntries(
          deps({
            agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
            records: { "node-pc": { nodeId: "node-pc", quota } },
          }),
        )[0].plan,
    );
    expect(plans).toEqual([ANTIGRAVITY_PLAN_LOW, undefined]);
  });

  it("names the plan a session of the sign-in named, in place of the inferred pair, read or not", () => {
    const plan = { name: "Google AI Ultra", seenAt: READ_AT };
    const entries = [
      { nodeId: "node-pc", quota: QUOTA, plan },
      { nodeId: "node-pc", plan },
    ].map(
      (record) =>
        antigravityUsageEntries(
          deps({
            agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
            records: { "node-pc": record },
          }),
        )[0],
    );
    expect(entries.map((entry) => entry.plan)).toEqual(["Google AI Ultra", "Google AI Ultra"]);
    expect(entries[1].windows).toEqual([]);
  });

  it("carries the resting state, for the tile's Paused and the time it is back", () => {
    const resting = { until: FIVE_H_RESET, reason: "5h-limit" };
    const [entry] = antigravityUsageEntries(
      deps({
        agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
        records: { "node-pc": { nodeId: "node-pc", quota: QUOTA, resting } },
        resting: { "node-pc": resting },
      }),
    );
    expect(entry.resting).toEqual(resting);
  });

  it("carries its account's status and email, marked when the email was only told, and reads no agy", () => {
    const account = (status: MachineSignInCredential["status"], told: boolean): MachineSignInCredential => ({
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      status,
      statusAt: NOW,
      email: "sam@example.com",
      ...(told ? { metadata: { emailTold: "1" } } : {}),
    });
    const told = antigravityUsageEntries(
      deps({
        agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
        records: { "node-pc": { nodeId: "node-pc", quota: QUOTA } },
        accounts: { "node-pc": account("expired", true) },
      }),
    )[0];
    expect(told.profileId).toBe("google-antigravity:node-pc");
    expect(told.signIn).toMatchObject({ status: "expired", email: "sam@example.com", emailTold: true });
    // The last stored read and its age stay on the tile.
    expect(told.lastSuccessAt).toBe(READ_AT);
    const checked = antigravityUsageEntries(
      deps({
        agents: [{ agentId: "agy-pc", harness: "antigravity", machine: "pc" }],
        accounts: { "node-pc": account("signed-in", false) },
      }),
    )[0];
    expect(checked.signIn).toMatchObject({ status: "signed-in", email: "sam@example.com" });
    expect(checked.signIn).not.toHaveProperty("emailTold");
  });
});
