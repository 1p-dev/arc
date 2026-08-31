import { describe, expect, it } from "vitest";

import { getAgentProfile } from "../../easyclaw/src/agents/registry/profiles.js";
import {
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  inferPromptConfigRoleHint,
  inferSkillsRoleHint,
} from "../../easyclaw/src/agents/prompt-config/config.js";
import { resolveRoleHint, resolveSkillsRoleHint } from "../../easyclaw/src/agents/prompt-config/roles.js";

/**
 * CHUNK 13 PIN -- the two role resolvers, which had no direct coverage: three
 * suites doubled them and none exercised them.
 *
 * They are four lines each and that is the point. Everything that reads a
 * per-agent prompt default -- `prompt-config.get`, `prompt-config.defaults`,
 * `prompt-config.skill-defaults`, the bootstrap hook, the prompt builder --
 * goes through one of them, and each is just "look the agent up in the profile
 * registry, then infer". The behaviour worth pinning is the JOIN: an agent with
 * a registered profile must be resolved from that profile's domain, name and
 * strengths, and an agent with none must still resolve rather than throw. A
 * resolver that quietly stopped consulting the registry would produce the
 * generic default for every named specialist and nothing would fail.
 *
 * `resolveRoleHint` collapses onto the six prompt roles, `resolveSkillsRoleHint`
 * keeps the wider skills taxonomy. Conflating them is how a coder agent gets
 * main's skill list.
 */
describe("resolveRoleHint", () => {
  it("resolves the reserved agents to their own roles", () => {
    expect(resolveRoleHint("engram")).toBe("engram");
    expect(resolveRoleHint("passthrough")).toBe("passthrough");
    expect(resolveRoleHint("coordinator")).toBe("coordinator");
    expect(resolveRoleHint("main")).toBe("main");
  });

  it("collapses every ordinary role onto worker", () => {
    // The prompt-config taxonomy has six roles; the skills taxonomy has twelve.
    for (const agentId of ["general", "some-forged-agent", "ada"]) {
      expect(resolveRoleHint(agentId)).toBe("worker");
    }
  });

  it("agrees with the underlying inference for an agent with no profile", () => {
    const unknown = "zz-no-such-agent-lane13";
    expect(getAgentProfile(unknown)).toBeFalsy();
    expect(resolveRoleHint(unknown)).toBe(inferPromptConfigRoleHint({ agentId: unknown }));
  });

  it("feeds the registered profile's fields into the inference, not just the id", () => {
    // The join is the whole function. A profile-backed agent must resolve the
    // same way the raw inference does when handed that profile's fields -- if
    // the registry lookup were dropped, this would still pass for `engram` (a
    // known id) and silently change for every Forge-named specialist.
    const profile = getAgentProfile("engram");
    expect(profile).toBeTruthy();
    expect(resolveRoleHint("engram")).toBe(
      inferPromptConfigRoleHint({
        agentId: "engram",
        domain: profile?.domain,
        title: profile?.name,
        description: profile?.strengths,
      }),
    );
  });
});

describe("resolveSkillsRoleHint", () => {
  it("keeps the wider skills taxonomy rather than collapsing to worker", () => {
    expect(resolveSkillsRoleHint("general")).toBe("general");
    expect(resolveSkillsRoleHint("coder")).toBe("coder");
    expect(resolveSkillsRoleHint("writer")).toBe("writer");
    expect(resolveSkillsRoleHint("engram")).toBe("engram");
  });

  it("is what `prompt-config.skill-defaults` resolves its lists through", () => {
    // The RPC answers with getDefaultForceLoadedSkills(resolveSkillsRoleHint(id)),
    // so a resolver that returned "worker" for a coder would hand the UI the
    // fallback list and the operator would see the wrong "reset to defaults".
    const role = resolveSkillsRoleHint("coder");
    expect(getDefaultForceLoadedSkills(role)).toContain("job-worker-code");
    expect(getDefaultHintedSkills(role)).toEqual([]);
  });

  it("agrees with the underlying inference for an agent with no profile", () => {
    const unknown = "zz-no-such-agent-lane13";
    expect(resolveSkillsRoleHint(unknown)).toBe(inferSkillsRoleHint({ agentId: unknown }));
  });

  it("CONTROL: the two resolvers genuinely disagree somewhere", () => {
    // Without this, both describe blocks would pass against one resolver
    // aliased to the other.
    expect(resolveSkillsRoleHint("coder")).not.toBe(resolveRoleHint("coder"));
  });
});
