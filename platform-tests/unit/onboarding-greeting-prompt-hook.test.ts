import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// A chat somebody on another instance started, as `onboarding-complete-tool.test.ts` doubles it.
vi.mock("../../runtime/src/a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import { setOnboardingDone } from "../../runtime/src/infra/boot-state.js";
import {
  ONBOARDING_KICKOFF_TYPE,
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
      "# BOOTSTRAP.md\n\nSetup is not finished: the setup marker of this test.\n",
      "utf8",
    );
    // A workspace copy of either skill must never stand in for Arc's own.
    for (const name of ["first-run-greeting", "first-run-setup"]) {
      mkdirSync(join(dir, "skills", name), { recursive: true });
      writeFileSync(
        join(dir, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: "A copy."\n---\n\nThe workspace's own copy.\n`,
        "utf8",
      );
    }
    return dir;
  }

  afterEach(() => {
    setOnboardingDone(false);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHookHandler() {
    let handler: ((event: unknown, ctx: unknown) => Promise<Record<string, unknown>>) | undefined;
    const api = {
      config: {
        agents: {
          list: [
            { id: "main", default: true, name: "Ready" },
            { id: "helper", name: "Helper" },
            { id: "jailbot", name: "Jailbot", sandbox: { mode: "all" } },
          ],
        },
      },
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

  it("gives the greeting turn its own skill, every later turn the setup skill, and neither once setup is saved", async () => {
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
    expect(turn1System).toContain("## first-run-greeting/SKILL.md");
    expect(turn1System).not.toContain("first-run-setup/SKILL.md");
    expect(turn1System).not.toContain("The workspace's own copy.");
    expect(turn1System).not.toContain("the setup marker of this test");
    expect(turn1Final).toContain("## Runtime");
    expect(turn1Final).not.toContain("BOOTSTRAP.md");
    expect(turn1.appendTrailingModelContext).toBeUndefined();
    expect(turn1System.length + turn1Final.length).toBeLessThan(4096);

    // Turn 2: operator reply (no inputSystemEntryType) -> full main prompt including BOOTSTRAP.md.
    const turn2 = await hook(
      {
        phase: "context",
        prompt: "I'll call you Nova",
        messages: [{ role: "assistant", content: "Hello, what would you like to call me?" }],
      },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
      },
    );

    const turn2System = String(turn2.systemPrompt ?? "");
    const turn2Final = String(turn2.appendFinalSystemContext ?? "");
    expect(turn2System + turn2Final).not.toContain("first-run-greeting/SKILL.md");
    expect(turn2Final).toContain("## BOOTSTRAP.md");
    // Nobody loaded it: the runtime puts it beside the file, from the image.
    expect(turn2Final).toContain("## first-run-setup/SKILL.md");
    expect(turn2Final.split("## first-run-setup/SKILL.md")).toHaveLength(2);
    expect(turn2Final).not.toContain("The workspace's own copy.");
    expect(turn2System.length + turn2Final.length).toBeGreaterThan(turn1System.length + turn1Final.length);

    // A later setup turn carries the same bytes, so the cached prompt holds.
    const turn3 = await hook(
      { phase: "context", prompt: "Anna", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir },
    );
    expect(String(turn3.appendFinalSystemContext ?? "")).toBe(turn2Final);

    // Saving setup removes BOOTSTRAP.md, and the setup skill goes with it.
    rmSync(join(workspaceDir, "BOOTSTRAP.md"));
    const afterSave = await hook(
      { phase: "context", prompt: "Thanks", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir },
    );
    const afterSaveText = `${String(afterSave.systemPrompt ?? "")}${String(afterSave.appendFinalSystemContext ?? "")}`;
    expect(afterSaveText).not.toContain("## BOOTSTRAP.md");
    expect(afterSaveText).not.toContain("first-run-setup/SKILL.md");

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
    expect(String(afterDone.systemPrompt ?? "")).not.toContain("first-run-greeting/SKILL.md");
  });

  it("gives the setup skill to the main agent in its operator's own chat, and to nobody else", async () => {
    const hook = createHookHandler();
    const promptFor = async (agentId: string, sessionKey: string) => {
      const built = await hook(
        { phase: "context", prompt: "Hello", messages: [] },
        { agentId, sessionKey, workspaceDir: makeWorkspace() },
      );
      return `${String(built.systemPrompt ?? "")}${String(built.appendFinalSystemContext ?? "")}`;
    };
    expect(await promptFor("main", ONBOARDING_SESSION_KEY)).toContain("## first-run-setup/SKILL.md");
    // Each of these has a BOOTSTRAP.md in its workspace all the same.
    expect(await promptFor("helper", "agent:helper:aa:1"), "another agent").not.toContain("first-run-setup/SKILL.md");
    expect(await promptFor("jailbot", "agent:jailbot:aa:1"), "a sandboxed agent").not.toContain("first-run-setup/SKILL.md");
    expect(await promptFor("main", "agent:main:a2a:abc-123"), "a chat from another instance").not.toContain("first-run-setup/SKILL.md");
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
