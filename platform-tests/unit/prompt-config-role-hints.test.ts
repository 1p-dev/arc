import { describe, expect, it } from "vitest";

import {
  DEPRECATED_HINTED_SKILLS,
  RETIRED_HINTED_SKILLS,
  buildForgedSkillsConfig,
  getCacheSharedSkillNames,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  getDefaultConfig,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  inferPromptConfigRoleHint,
  inferSkillsRoleHint,
} from "../../runtime/src/agents/prompt-config/config.js";

describe("prompt-config role inference", () => {
  it("maps blank Forge frontend roles to coder defaults", () => {
    expect(
      inferSkillsRoleHint({
        title: "Frontend Developer",
        domain: "general",
        description: "Builds responsive React apps.",
      }),
    ).toBe("coder");

    expect(
      inferPromptConfigRoleHint({
        title: "Frontend Developer",
        domain: "general",
        description: "Builds responsive React apps.",
      }),
    ).toBe("worker");
  });

  it("maps writer-like roles from natural language, not only exact ids", () => {
    expect(
      inferSkillsRoleHint({
        title: "Blog Writer",
        domain: "general",
        description: "Writes SEO articles and content briefs.",
      }),
    ).toBe("writer");
  });

  it("builds forged configs with role defaults even when the draft had no explicit skills", () => {
    const config = buildForgedSkillsConfig({
      title: "Frontend Developer",
      domain: "general",
      description: "Builds responsive React apps.",
      forceLoaded: [],
      hinted: [],
    });

    expect(config.forceLoaded).toContain("job-worker-code");
    // A coder's only domain hint used to be git-workspace. That skill is gone,
    // so the role now contributes nothing beyond its force-loaded set.
    expect(config.hinted).toEqual([]);
  });

  it("keeps passthrough skill defaults empty", () => {
    expect(inferSkillsRoleHint({ agentId: "passthrough" })).toBe("passthrough");
    expect(getDefaultForceLoadedSkills("passthrough")).toEqual([]);
    expect(getDefaultHintedSkills("passthrough")).toEqual([]);
  });

  it("never makes an agent a debugger from the words on its card", () => {
    // "testing", "qa", "bug" and the rest used to mean debugger, so a QA tester
    // or a throwaway test agent was given the skill for inspecting Player One
    // jobs (operator, 2026-11-11). Only the built-in Debugger is one, by its id.
    for (const words of [
      { title: "QA Tester", description: "Testing the checkout flow and filing each bug." },
      { title: "Pip", description: "A throwaway agent for testing a restricted tool policy." },
      { title: "Incident Responder", description: "Troubleshoot outages." },
      { title: "Debugger", description: "Finds the bug." },
    ]) {
      const hint = inferSkillsRoleHint({ domain: "general", ...words });
      expect(hint, words.title).not.toBe("debugger");
      expect(buildForgedSkillsConfig({ domain: "general", ...words }).forceLoaded, words.title).not.toContain(
        "job-debugger",
      );
    }
    expect(inferSkillsRoleHint({ title: "Test Engineer", description: "Automates browser tests." })).toBe("coder");
    expect(inferSkillsRoleHint({ agentId: "debugger" })).toBe("debugger");
    expect(getDefaultForceLoadedSkills("debugger")).toContain("job-debugger");
  });

  it("gives job-debugger to no agent but the Debugger the operator asks for", () => {
    // "Nothing should add that debugger thing, it should be done manually"
    // (operator, 2026-11-11). The one holder is the agent the /debug command
    // makes on demand; a job test that needs the skill brings it and takes it
    // away again (dev-skills/testing-live).
    for (const id of [
      "main",
      "coordinator",
      "general",
      "coder",
      "writer",
      "designer",
      "researcher",
      "sysadmin",
      "flowdown-compiler",
      "a-forged-agent",
    ]) {
      expect(getDefaultForceLoadedSkills(id), id).not.toContain("job-debugger");
      expect(getDefaultHintedSkills(id), id).not.toContain("job-debugger");
    }
  });

  it("keeps Engram outside ordinary skill and tool defaults", () => {
    expect(inferSkillsRoleHint({ agentId: "engram" })).toBe("engram");
    expect(inferPromptConfigRoleHint({ agentId: "engram" })).toBe("engram");
    expect(getDefaultForceLoadedSkills("engram")).toEqual([]);
    expect(getDefaultHintedSkills("engram")).toEqual([]);
    const configured = {
      version: 2 as const,
      skills: { forceLoaded: ["nano-loop"], hinted: ["agent-memory"] },
      tools: { forceLoaded: ["exec", "tools_load"], hinted: ["skills_load"] },
    } as Parameters<typeof getEffectiveToolsConfig>[0];
    expect(getEffectiveToolsConfig(configured, "engram", false)).toEqual({
      forceLoaded: [],
      hinted: [],
    });
  });

  it("loads the loop, jobs and TODO skills for ordinary roles, with only TODO kept in sandbox", () => {
    for (const role of ["main", "coordinator", "coder", "general"]) {
      const skills = getDefaultForceLoadedSkills(role);
      expect(skills).toContain("nano-loop");
      // nano-jobs is state-bound since 2026-11-11: no role force-loads it.
      expect(skills).not.toContain("nano-jobs");
      expect(skills).toContain("nano-todo");
    }

    expect(getDefaultForceLoadedSkills("sandbox")).toContain("nano-todo");
    expect(getDefaultForceLoadedSkills("sandbox")).not.toContain("nano-loop");
    expect(getDefaultForceLoadedSkills("sandbox")).not.toContain("nano-jobs");
    expect(getDefaultForceLoadedSkills("engram")).not.toContain("nano-jobs");
    expect(getDefaultForceLoadedSkills("passthrough")).not.toContain("nano-jobs");
  });

  it("force-loads direct saving guidance for main and every non-sandbox worker role", () => {
    for (const role of [
      "main",
      "coordinator",
      "coder",
      "writer",
      "designer",
      "researcher",
      "sysadmin",
      "debugger",
      "general",
      "flowdown-compiler",
      "custom-worker",
    ]) {
      expect(getDefaultForceLoadedSkills(role)).toContain("nano-saving-memory");
    }

    expect(getDefaultForceLoadedSkills("sandbox")).not.toContain("nano-saving-memory");
    expect(getDefaultForceLoadedSkills("engram")).not.toContain("nano-saving-memory");
    expect(getDefaultForceLoadedSkills("passthrough")).not.toContain("nano-saving-memory");
  });

  it("force-loads the install guard for ordinary active roles only", () => {
    for (const role of ["main", "coordinator", "coder", "writer", "general", "sandbox"]) {
      expect(getDefaultForceLoadedSkills(role)).toContain("nano-guard");
    }
    expect(getDefaultForceLoadedSkills("passthrough")).toEqual([]);
    expect(getDefaultForceLoadedSkills("engram")).toEqual([]);
  });

  it("adds the TODO skill and tool to existing persisted overrides", () => {
    // A whole persisted config with the overrides on top, rather than the three
    // keys the function happens to read: a PromptConfig is what it is handed.
    const config = {
      ...getDefaultConfig("main"),
      skills: { forceLoaded: ["sandbox-agent-core"], hinted: [] },
      tools: { forceLoaded: ["read"], hinted: [] },
    };
    expect(getEffectiveSkillsConfig(config, "support-bot", true).forceLoaded).toContain("nano-todo");
    expect(getEffectiveSkillsConfig(config, "support-bot", true).forceLoaded).toContain("nano-guard");
    expect(getEffectiveSkillsConfig(config, "main", false).forceLoaded).toContain("nano-guard");
    expect(getEffectiveSkillsConfig(config, "main", false).forceLoaded).toContain(
      "nano-saving-memory",
    );
    expect(getEffectiveSkillsConfig(config, "main", false).forceLoaded).toContain(
      "nano-agent-security",
    );
    expect(getEffectiveSkillsConfig(config, "support-bot", true).forceLoaded).not.toContain(
      "nano-agent-security",
    );
    expect(getEffectiveSkillsConfig(config, "passthrough", false).forceLoaded).toEqual([]);
    expect(getEffectiveToolsConfig(config, "support-bot", true).forceLoaded).toContain("todo");
    // An active agent's lean kernel adds nothing to an operator's own list
    // (Frank, 2026-11-07): todo loads by name, named in nano-tool-list.
    expect(getEffectiveToolsConfig(config, "main", false).forceLoaded).toEqual(["read"]);
    expect(getEffectiveSkillsConfig(config, "main", false).forceLoaded).toContain("nano-tool-list");
  });

  it("gives workers lean domain hints, not memory or the legacy meta tail", () => {
    expect(getDefaultHintedSkills("general")).toEqual([]);
    const coder = getDefaultHintedSkills("coder");
    expect(coder).toEqual([]);
    expect(coder).not.toContain("agent-memory");
    expect(coder).not.toContain("work-router");
    expect(coder).not.toContain("things-we-can-do");
  });

  it("keeps main on the META catalogue alone; every other bundled skill is found by search", () => {
    const main = getDefaultHintedSkills("main");
    expect(main).toEqual(["things-we-can-do"]);
    expect(getDefaultHintedSkills("coordinator")).not.toContain("work-router");
  });

  it("filters retired router names from persisted prompt overrides", () => {
    const config = {
      ...getDefaultConfig("main"),
      skills: {
        forceLoaded: ["context-search", "work-router"],
        hinted: ["context-search", "work-router", "agent-memory"],
      },
      tools: { forceLoaded: [], hinted: [] },
    };

    const effective = getEffectiveSkillsConfig(config, "main", false);
    expect(effective.forceLoaded).not.toContain("context-search");
    expect(effective.forceLoaded).not.toContain("work-router");
    expect(effective.hinted).toEqual([]);
  });

  it("derives the cross-role cache prefix from the ordinary role defaults", () => {
    const shared = getCacheSharedSkillNames();

    expect([...shared.forceLoaded]).toContain("nano-loop");
    expect([...shared.forceLoaded]).toContain("nano-saving-memory");
    expect([...shared.forceLoaded]).toContain("nano-agent-security");
    expect([...shared.forceLoaded]).not.toContain("nano-main-identity");
    expect([...shared.forceLoaded]).not.toContain("nano-worker-responsibilities");
    expect([...shared.hinted]).toEqual([]);
  });

  it("retires the old memory hint while preserving worker domain hints", () => {
    expect(RETIRED_HINTED_SKILLS).toContain("agent-memory");
    for (const kept of ["editing-documents", "laws-of-ux", "job-debugger"]) {
      expect(DEPRECATED_HINTED_SKILLS).not.toContain(kept);
      expect(RETIRED_HINTED_SKILLS).not.toContain(kept);
    }
  });
});
