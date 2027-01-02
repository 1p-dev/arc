import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { playerOneWorkspaceStatePath } from "../../canon/paths.js";
import { setOnboardingDone } from "../../infra/boot-state.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../../platform/onboarding-constants.js";
import { promptFileRun } from "./file-blocks.js";
import {
  buildOnboardingGreetingPrompt,
  isOnboardingGreetingPromptTurn,
  ONBOARDING_GREETING_FALLBACK,
} from "./onboarding-greeting-prompt.js";
import { FIRST_RUN_GREETING_SKILL, renderOnboardingSkill, resetOnboardingSkillsForTest } from "./onboarding-skills.js";

describe("slim onboarding greeting prompt (T-1208)", () => {
  const tempDirs: string[] = [];

  function makeWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-greeting-prompt-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    setOnboardingDone(false);
    vi.unstubAllEnvs();
    resetOnboardingSkillsForTest();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches only the onboarding-kickoff turn on agent:main:aa:onboarding while onboarded === false", () => {
    const workspaceDir = makeWorkspace();

    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
        workspaceDir,
      }),
    ).toBe(true);

    // Turn 2 (operator reply, no inputSystemEntryType) returns false so full prompt runs.
    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: undefined,
        workspaceDir,
      }),
    ).toBe(false);

    // Other sessions or system entry types return false.
    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: "agent:main:main",
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
        workspaceDir,
      }),
    ).toBe(false);
    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: "timer-callback",
        workspaceDir,
      }),
    ).toBe(false);

    // Once workspace-state.json records setupCompletedAt, returns false.
    const statePath = playerOneWorkspaceStatePath(workspaceDir);
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify({ setupCompletedAt: "2026-12-09T18:00:00.000Z" }), "utf8");
    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
        workspaceDir,
      }),
    ).toBe(false);
  });

  it("returns false when boot-state already marks onboarding done", () => {
    const workspaceDir = makeWorkspace();
    setOnboardingDone(true);

    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
        workspaceDir,
      }),
    ).toBe(false);
  });

  const build = () =>
    buildOnboardingGreetingPrompt({
      hostRulesRun: promptFileRun("## nano-guard/SKILL.md\n\nGuard rules."),
      agentId: "main",
      promptSource: "webchat",
      channel: "webchat",
      operatorTimeZoneLine: "Please use local times for the operator: Europe/Rome (hint)",
    });

  it("carries the host rules, the shipped greeting skill and the runtime footer, and stays small", () => {
    const result = build();
    const skill = renderOnboardingSkill(FIRST_RUN_GREETING_SKILL);

    expect(skill).toContain("## first-run-greeting/SKILL.md");
    expect(result.systemPrompt).toContain("## nano-guard/SKILL.md");
    expect(result.systemPrompt).toContain(skill);
    // The skill's frontmatter is for the skill lists, not for the model.
    expect(result.systemPrompt).not.toContain("disable-model-invocation");
    expect(result.systemPrompt).not.toContain(ONBOARDING_GREETING_FALLBACK);
    expect(result.systemPrompt).not.toContain("tools_load");
    expect(result.systemPrompt.length).toBeLessThan(2048);

    expect(result.appendFinalSystemContext).toContain("## Runtime");
    expect(result.appendFinalSystemContext).toContain("agent=`main`");
    // It has no name yet, and the placeholder must not pass for one.
    expect(result.systemPrompt + result.appendFinalSystemContext).not.toContain("Ready");
    expect(result.appendFinalSystemContext).toContain("Europe/Rome");
  });

  it("falls back to the skill's own opening, word for word", () => {
    const skill = renderOnboardingSkill(FIRST_RUN_GREETING_SKILL) ?? "";
    const opening = skill.slice(skill.indexOf("Hi, amongst"), skill.indexOf("\n\n- **If the kickoff"));
    // One question, alone on the last line.
    expect(opening.endsWith("\n\nWhat should I call you?")).toBe(true);
    expect(opening.split("?")).toHaveLength(2);
    expect(ONBOARDING_GREETING_FALLBACK).toContain(opening);
  });

  it("still asks for a greeting when the image's skill cannot be read", () => {
    const empty = makeWorkspace();
    vi.stubEnv("PLAYER_ONE_BUNDLED_SKILLS_DIR", join(empty, "skills"));
    resetOnboardingSkillsForTest();

    const result = build();
    expect(result.systemPrompt).toContain("## nano-guard/SKILL.md");
    expect(result.systemPrompt).toContain(ONBOARDING_GREETING_FALLBACK);
    expect(result.systemPrompt).not.toContain("first-run-greeting/SKILL.md");
  });
});
