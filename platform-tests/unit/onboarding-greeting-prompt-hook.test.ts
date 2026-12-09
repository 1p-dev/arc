import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resetBootStateForTests, setOnboardingDone } from "../../runtime/src/infra/boot-state.js";
import {
  ONBOARDING_KICKOFF_TYPE,
  ONBOARDING_OPENING_LINE,
  ONBOARDING_SESSION_KEY,
} from "../../runtime/src/platform/onboarding-constants.js";
import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";

describe("before_prompt_build slim onboarding greeting hook & wiring (T-1208)", () => {
  const tempDirs: string[] = [];

  function makeWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-prompt-hook-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "BOOTSTRAP.md"),
      "# BOOTSTRAP.md\n\n**First, before your first message, silently load what this flow needs:** `web-ui-pages`, `tools_load`, `operator_notes`.\n",
      "utf8",
    );
    return dir;
  }

  afterEach(() => {
    resetBootStateForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHookHandler() {
    let handler: ((event: unknown, ctx: unknown) => Promise<Record<string, unknown>>) | undefined;
    const api = {
      config: { agents: { list: [{ id: "main", default: true, name: "Ready" }] } },
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<Record<string, unknown>>) => {
        if (name === "before_prompt_build") {
          handler = fn;
        }
      },
    };
    installPromptBuilderHook(api as never);
    if (!handler) {
      throw new Error("before_prompt_build hook was not registered");
    }
    return handler;
  }

  it("returns the slim prompt on Turn 1 (onboarding-kickoff while onboarded=false) and full prompt + BOOTSTRAP.md on Turn 2", async () => {
    const workspaceDir = makeWorkspace();
    const hook = createHookHandler();

    // Turn 1: onboarding-kickoff while onboarded=false -> slim greeting prompt.
    const turn1 = await hook(
      { phase: "context", prompt: "kickoff", messages: [] },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
      },
    );

    const turn1System = String(turn1.systemPrompt ?? "");
    const turn1Final = String(turn1.appendFinalSystemContext ?? "");
    expect(turn1System).toContain("## First-run welcome");
    expect(turn1System).toContain(ONBOARDING_OPENING_LINE);
    expect(turn1System).not.toContain("web-ui-pages");
    expect(turn1System).not.toContain("silently load what this flow needs");
    expect(turn1Final).toContain("## Runtime");
    expect(turn1Final).not.toContain("BOOTSTRAP.md");
    expect(turn1.appendTrailingModelContext).toBeUndefined();
    expect(turn1System.length + turn1Final.length).toBeLessThan(4096);

    // Turn 2: operator reply (no inputSystemEntryType) -> full main prompt including BOOTSTRAP.md.
    const turn2 = await hook(
      { phase: "context", prompt: "Call me Nova", messages: [{ role: "assistant", content: ONBOARDING_OPENING_LINE }] },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
      },
    );

    const turn2System = String(turn2.systemPrompt ?? "");
    const turn2Final = String(turn2.appendFinalSystemContext ?? "");
    expect(turn2System).not.toContain("## First-run welcome");
    expect(turn2Final).toContain("## BOOTSTRAP.md");
    expect(turn2System.length + turn2Final.length).toBeGreaterThan(turn1System.length + turn1Final.length);

    // After onboarding completes, even an onboarding-kickoff entry would never take the slim branch.
    setOnboardingDone(true);
    const afterDone = await hook(
      { phase: "context", prompt: "kickoff", messages: [] },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
        inputSystemEntryType: ONBOARDING_KICKOFF_TYPE,
      },
    );
    expect(String(afterDone.systemPrompt ?? "")).not.toContain("## First-run welcome");
  });

  it("wires kickoff routing, effort fallback, and promptHookCtx.inputSystemEntryType in runtime sources", () => {
    const agentSource = readFileSync(join(__dirname, "../../runtime/src/commands/agent.ts"), "utf8");
    expect(agentSource).toContain("applyOnboardingKickoffRouting(");
    expect(agentSource).toContain("resolveOnboardingKickoffThinkingOnce(");

    const attemptSource = readFileSync(
      join(__dirname, "../../runtime/src/agents/pi-embedded-runner/run/attempt.ts"),
      "utf8",
    );
    expect(attemptSource).toContain("inputSystemEntryType: params.inputSystemEntry.type");
  });
});
