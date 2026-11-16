import { describe, expect, it } from "vitest";
import { normalizeToolName } from "../tool-policy-shared.js";
import { resolveTools } from "../tools/policy/agent-groups.js";
import {
  planCreationProfile,
  planProfiledCreation,
  profileDefaultDomain,
  profiledCreationResult,
  profiledToolPolicy,
} from "./creation.js";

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
    // The group's own teammate_send (2026-11-11), not one the profile added.
    expect(profiledToolPolicy(plan).alsoAllow).toEqual(worker.alsoAllow!.filter((name) => name !== "teammate"));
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

describe("what a creation with a chosen profile reports", () => {
  const chosen = () => planProfiledCreation({ profile: "worker", deny: ["exec"] });

  it("is the profile and its tools, with what could not be stored only when there is something to say", () => {
    const notStored = ["The worker profile could not be recorded (injected)."];
    expect(profiledCreationResult(chosen(), notStored)).toEqual({
      profile: "worker",
      tools: { group: "worker", deny: ["exec"] },
      profileNotes: notStored,
    });
    expect(profiledCreationResult(chosen(), [])).toEqual({
      profile: "worker",
      tools: { group: "worker", deny: ["exec"] },
    });
  });
});

describe("the domain of an agent whose creator names none", () => {
  it("is the coding profile's own, and no other profile's: those need the creator's", () => {
    expect(profileDefaultDomain("coding")).toBe("coding");
    for (const profile of ["worker", "public", "main", "coordinator", undefined, "no-such-profile", 7]) {
      expect(profileDefaultDomain(profile), String(profile)).toBeUndefined();
    }
  });
});
