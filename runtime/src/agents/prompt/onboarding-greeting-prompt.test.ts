import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceStatePath } from "../../canon/paths.js";
import { resetBootStateForTests, setOnboardingDone } from "../../infra/boot-state.js";
import {
  ONBOARDING_KICKOFF_TYPE,
  ONBOARDING_OPENING_LINE,
  ONBOARDING_SESSION_KEY,
} from "../../platform/onboarding-constants.js";
import { promptFileRun } from "./file-blocks.js";
import { buildOnboardingGreetingPrompt, isOnboardingGreetingPromptTurn } from "./onboarding-greeting-prompt.js";

describe("slim onboarding greeting prompt (T-1208)", () => {
  const tempDirs: string[] = [];

  function makeWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-greeting-prompt-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    resetBootStateForTests();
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

  it("builds a slim greeting prompt carrying host rules, opening line, and runtime footer without warm-up or full-agent bloat", () => {
    const result = buildOnboardingGreetingPrompt({
      hostRulesRun: promptFileRun("## nano-guard/SKILL.md\n\nGuard rules."),
      agentFriendlyName: "Ready",
      agentId: "main",
      promptSource: "webchat",
      channel: "webchat",
      operatorTimeZoneLine: "Please use local times for the operator: Europe/Rome (hint)",
    });

    expect(result.systemPrompt).toContain("## nano-guard/SKILL.md");
    expect(result.systemPrompt).toContain(ONBOARDING_OPENING_LINE);
    expect(result.systemPrompt).toContain("Do not attempt any tool calls or warm-up steps on this turn.");
    expect(result.systemPrompt).not.toContain("web-ui-pages");
    expect(result.systemPrompt).not.toContain("tools_load");
    expect(result.systemPrompt.length).toBeLessThan(2048);

    expect(result.appendFinalSystemContext).toContain("## Runtime");
    expect(result.appendFinalSystemContext).toContain("name=`Ready`");
    expect(result.appendFinalSystemContext).toContain("Europe/Rome");
  });
});
