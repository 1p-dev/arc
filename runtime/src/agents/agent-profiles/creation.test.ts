import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storeToolConfig = vi.hoisted(() => vi.fn());
vi.mock("../tools/registry/agent-tool-config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentToolConfig: storeToolConfig,
}));

import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { normalizeToolName } from "../tool-policy-shared.js";
import { resolveTools } from "../tools/policy/agent-groups.js";
import {
  planCreationProfile,
  planProfiledCreation,
  profiledCreationResult,
  profiledToolPolicy,
  settleProfiledCreation,
} from "./creation.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "./store.js";

/**
 * What a creation with a chosen profile stores: the profile's tool group, less
 * the tools its creator took away, and nothing more than the group gives.
 */

const worker = resolveTools("worker");

describe("a creation with a lean profile", () => {
  it("stores the profile's group with the creator's deny, and adds nothing", () => {
    expect(planProfiledCreation({ profile: "worker", deny: ["exec"] })).toEqual({
      profile: "worker",
      toolConfig: { group: "worker", deny: ["exec"] },
    });
  });

  it("registers the group's own policy, less the denied tools: never a tool the group does not give", () => {
    const policy = profiledToolPolicy(planProfiledCreation({ profile: "worker", deny: ["audio_say", "exec"] }));
    expect(policy.profile).toBe(worker.profile);
    expect(policy.deny).toEqual(["audio_say", "exec"]);
    expect(worker.alsoAllow).toContain("audio_say");
    expect(policy.alsoAllow).toEqual(worker.alsoAllow!.filter((name) => name !== "audio_say" && name !== "exec"));
    // With nothing denied it is the group's template, as the boot sweep resolves it.
    expect(profiledToolPolicy(planProfiledCreation({ profile: "worker", deny: [] }))).toEqual(worker);
  });

  it("adds no tool for a profile that holds none in place of another: the stored override has no allow", () => {
    const plan = planProfiledCreation({ profile: "worker", deny: ["teammate"] });
    expect(plan.toolConfig).toEqual({ group: "worker", deny: ["teammate"] });
    expect(profiledToolPolicy(plan).alsoAllow).not.toContain("teammate_send");
  });

  it("denies a tool under every spelling the group writes it in, so no list still shows it", () => {
    // The group's lists are filtered by exact name; the policy matches a deny
    // by the normalised one.
    const prefixed = worker.alsoAllow!.find((name) => name.startsWith("oc_"))!;
    const plain = normalizeToolName(prefixed);
    expect(plain).not.toBe(prefixed);

    const plan = planProfiledCreation({ profile: "worker", deny: [plain] });
    expect(plan.toolConfig.deny).toEqual([plain, prefixed].toSorted());
    expect(profiledToolPolicy(plan).alsoAllow).not.toContain(prefixed);
  });
});

describe("a creation on an instance that jails every new agent", () => {
  const jailed = { jailsNewAgents: () => true };
  const open = { jailsNewAgents: () => false };

  it("refuses a lean profile or tools, so the jail's own prompt is never replaced", () => {
    for (const input of [
      { profile: "worker" },
      { profile: "worker", tools: { deny: ["exec"] } },
      { profile: "worker", tools: { deny: [] } },
    ]) {
      const result = planCreationProfile(input, jailed);
      expect(result, JSON.stringify(input)).toMatchObject({ ok: false, error: "profile_under_default_jail" });
    }
    expect(planCreationProfile({ profile: "worker" }, open)).toMatchObject({ ok: true, plan: { profile: "worker" } });
  });

  it("leaves creation without a profile, and a sandboxed agent's own rules, as they were", () => {
    expect(planCreationProfile({}, jailed)).toEqual({ ok: true });
    expect(planCreationProfile({ profile: "public", sandbox: true }, jailed)).toEqual({ ok: true });
  });
});

describe("what a new agent keeps of its creation", () => {
  beforeEach(() => {
    closePlayerOneDb();
    storeToolConfig.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    closePlayerOneDb();
  });

  const chosen = () => planProfiledCreation({ profile: "worker", deny: ["exec"] });

  it("is its tool override and its chosen row, over whatever row an earlier agent of the id left", async () => {
    await recordChosenAgentProfile({ agentId: "atlas", profile: "main" });
    expect(await settleProfiledCreation("atlas", chosen())).toEqual([]);
    expect(storeToolConfig).toHaveBeenCalledWith("atlas", { group: "worker", deny: ["exec"] });
    expect(readAgentProfileRow("atlas")).toEqual({ agentId: "atlas", profile: "worker", provenance: "chosen" });
  });

  it("is a guessed row for an agent created without a profile, never the row an earlier agent of the id left", async () => {
    await recordChosenAgentProfile({ agentId: "atlas", profile: "main" });
    expect(await settleProfiledCreation("atlas", undefined)).toEqual([]);
    // Written now, as the boot's fill would write it, and it decides nothing.
    expect(readAgentProfileRow("atlas")?.provenance).toBe("guessed");
    expect(storeToolConfig).not.toHaveBeenCalled();
  });

  it("never fails a creation that is already registered: what could not be stored is said to the creator", async () => {
    storeToolConfig.mockRejectedValue(new Error("injected write failure"));
    const overrideLost = await settleProfiledCreation("atlas", chosen());
    expect(overrideLost).toHaveLength(1);
    expect(overrideLost[0]).toContain("tool override could not be stored (injected write failure)");
    // The row is still recorded.
    expect(readAgentProfileRow("atlas")?.provenance).toBe("chosen");

    storeToolConfig.mockResolvedValue(undefined);
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    expect(await settleProfiledCreation("atlas", undefined)).toEqual([]);
    const rowLost = await settleProfiledCreation("atlas", chosen());
    expect(rowLost).toHaveLength(1);
    expect(rowLost[0]).toContain("profile could not be recorded");
    // An exact profile's sentence promises no recovery: nothing writes the row
    // later, and the next boot's fill gives the agent a guessed one.
    const codingRowLost = await settleProfiledCreation("kit", planProfiledCreation({ profile: "coding", deny: [] }));
    expect(codingRowLost).toHaveLength(1);
    expect(codingRowLost[0]).toContain("nothing records it later");
    expect(codingRowLost[0]).not.toContain("until");

    expect(profiledCreationResult(chosen(), rowLost)).toEqual({
      profile: "worker",
      tools: { group: "worker", deny: ["exec"] },
      profileNotes: rowLost,
    });
    expect(profiledCreationResult(chosen(), [])).toEqual({
      profile: "worker",
      tools: { group: "worker", deny: ["exec"] },
    });
  });
});
