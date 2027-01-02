import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const agentCardNames = vi.hoisted(() => new Map<string, string>());
const sandboxedAgents = vi.hoisted(() => new Set<string>(["jailbot"]));
vi.mock("../../runtime/src/flowdown/runtime/agent-card-names.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/flowdown/runtime/agent-card-names.js")>()),
  readAgentCardName: (agentId: string) => {
    const name = agentCardNames.get(agentId);
    return name ? { contactId: `contact_${agentId}`, name } : undefined;
  },
}));

// A chat somebody on another instance started, as `onboarding-complete-tool.test.ts` doubles it.
vi.mock("../../runtime/src/a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string) => sandboxedAgents.has(agentId),
  readAgentJailStatus: (agentId: string) => (sandboxedAgents.has(agentId) ? "jailed" : "not_jailed"),
  resolveAgentLocalResourcePrincipal: (agentId: string) => (sandboxedAgents.has(agentId) ? "sandboxed" : "local"),
}));

import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";
import { setOnboardingDone } from "../../runtime/src/infra/boot-state.js";
import {
  registerOperatorCardFacts,
  resetOperatorCardFactsForTests,
} from "../../runtime/src/infra/operator-card-facts.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../../runtime/src/platform/onboarding-constants.js";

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
    agentCardNames.clear();
    sandboxedAgents.clear();
    sandboxedAgents.add("jailbot");
    resetOperatorCardFactsForTests();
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
    expect(await promptFor("jailbot", "agent:jailbot:aa:1"), "a sandboxed agent").not.toContain(
      "first-run-setup/SKILL.md",
    );
    expect(await promptFor("main", "agent:main:a2a:abc-123"), "a chat from another instance").not.toContain(
      "first-run-setup/SKILL.md",
    );
  });

  it("moves operator block and Runtime name= onto the quoted tail during first-run setup only, returning both once BOOTSTRAP.md is removed", async () => {
    const workspaceDir = makeWorkspace();
    const hook = createHookHandler();

    let operatorName: string | undefined;
    let operatorNotes: string | undefined;
    registerOperatorCardFacts(() => ({
      ...(operatorName ? { name: operatorName } : {}),
      ...(operatorNotes ? { agentNotes: operatorNotes } : {}),
      language: "en",
    }));

    // Turn 1: unnamed main ("Ready") and unnamed operator while BOOTSTRAP.md is on disk.
    const turn1 = await hook(
      { phase: "context", prompt: "Call yourself Nova and call me Alex", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir, senderIsOwner: true },
    );
    const turn1System = String(turn1.systemPrompt ?? "");
    const turn1Final = String(turn1.appendFinalSystemContext ?? "");
    const turn1Quoted = String(turn1.appendTrailingQuotedContext ?? "");

    expect(turn1Final).toContain("## BOOTSTRAP.md");
    expect(turn1Final).not.toContain("## About the operator");
    expect(turn1Final).not.toContain("## Runtime\nname=");
    expect(turn1Final).not.toContain("name=`Ready`");
    expect(turn1Final).toContain("## Runtime\nagent=`main` | ws=`");
    expect(turn1Quoted).toContain("## About the operator");
    expect(turn1Quoted).toContain("Player One");
    expect(turn1Quoted).toContain("## Runtime\nname=`Ready`");

    // Turn 2: both names saved while BOOTSTRAP.md is still on disk -> cached system prompt is byte-identical.
    agentCardNames.set("main", "Nova");
    operatorName = "Alex";
    const turn2 = await hook(
      { phase: "context", prompt: "Save setup now", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir, senderIsOwner: true },
    );
    expect(String(turn2.systemPrompt ?? "")).toBe(turn1System);
    expect(String(turn2.appendFinalSystemContext ?? "")).toBe(turn1Final);
    const turn2Quoted = String(turn2.appendTrailingQuotedContext ?? "");
    expect(turn2Quoted).toContain("## Runtime\nname=`Nova`");
    expect(turn2Quoted).toContain("## About the operator");
    expect(turn2Quoted).toContain("The operator is Alex.");

    // Turn 3: onboarding_complete removes BOOTSTRAP.md and fills operator notes -> both return to system prompt.
    rmSync(join(workspaceDir, "BOOTSTRAP.md"));
    operatorNotes = "Prefers short answers.";
    const turn3 = await hook(
      { phase: "context", prompt: "What next?", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir, senderIsOwner: true },
    );
    const turn3Final = String(turn3.appendFinalSystemContext ?? "");
    const turn3Quoted = String(turn3.appendTrailingQuotedContext ?? "");
    expect(turn3Final).not.toContain("## BOOTSTRAP.md");
    expect(turn3Final).toContain("## Runtime\nname=`Nova` | agent=`main` | ws=`");
    expect(turn3Final).toContain("## About the operator");
    expect(turn3Final).toContain("The operator is Alex.");
    expect(turn3Final).toContain("Prefers short answers.");
    expect(turn3Quoted).not.toContain("## About the operator");
    expect(turn3Quoted).not.toContain("name=`Nova`");
  });

  it("keeps today's bytes for an ordinary chat and a sandboxed agent even when BOOTSTRAP.md exists", async () => {
    const workspaceDir = makeWorkspace();
    const hook = createHookHandler();
    agentCardNames.set("main", "Nova");
    agentCardNames.set("jailbot", "Jailbot");
    registerOperatorCardFacts(() => ({ name: "Alex", agentNotes: "Private note.", language: "en" }));

    const ordinary = await hook(
      { phase: "context", prompt: "Hello", messages: [] },
      { agentId: "main", sessionKey: "agent:main:aa:ordinary", workspaceDir, senderIsOwner: true },
    );
    expect(String(ordinary.appendFinalSystemContext ?? "")).toContain("## Runtime\nname=`Nova` | agent=`main` | ws=`");
    expect(String(ordinary.appendFinalSystemContext ?? "")).toContain("## About the operator");
    expect(String(ordinary.appendTrailingQuotedContext ?? "")).not.toContain("## About the operator");
    expect(String(ordinary.appendTrailingQuotedContext ?? "")).not.toContain("name=`Nova`");

    const sandboxed = await hook(
      { phase: "context", prompt: "Hello", messages: [] },
      { agentId: "jailbot", sessionKey: "agent:jailbot:aa:1", workspaceDir, senderIsOwner: true },
    );
    expect(String(sandboxed.appendFinalSystemContext ?? "")).toContain(
      "## Runtime\nname=`Jailbot` | agent=`jailbot` | ws=`",
    );
    expect(String(sandboxed.appendFinalSystemContext ?? "")).toContain(
      "## Operator\n\nThe operator of this instance is Alex.",
    );
    expect(String(sandboxed.appendFinalSystemContext ?? "")).not.toContain("Private note.");
    expect(String(sandboxed.appendTrailingQuotedContext ?? "")).not.toContain("The operator of this instance");
    expect(String(sandboxed.appendTrailingQuotedContext ?? "")).not.toContain("name=`Jailbot`");

    // Even on ONBOARDING_SESSION_KEY, a sandboxed default agent keeps its Runtime name and Operator block in the system prompt.
    sandboxedAgents.add("main");
    const sandboxedOnboarding = await hook(
      { phase: "context", prompt: "Hello", messages: [] },
      { agentId: "main", sessionKey: ONBOARDING_SESSION_KEY, workspaceDir, senderIsOwner: true },
    );
    expect(String(sandboxedOnboarding.appendFinalSystemContext ?? "")).toContain(
      "## Runtime\nname=`Nova` | agent=`main` | ws=`",
    );
    expect(String(sandboxedOnboarding.appendFinalSystemContext ?? "")).toContain(
      "## Operator\n\nThe operator of this instance is Alex.",
    );
    expect(String(sandboxedOnboarding.appendTrailingQuotedContext ?? "")).not.toContain(
      "The operator of this instance",
    );
    expect(String(sandboxedOnboarding.appendTrailingQuotedContext ?? "")).not.toContain("name=`Nova`");
  });

  it("leaves a withheld or empty operator block out of both the system prompt and the tail during first-run setup", async () => {
    const workspaceDir = makeWorkspace();
    const hook = createHookHandler();

    // Withheld turn with unnamed operator -> buildOperatorPromptBlock("name-only") returns "": in neither place.
    registerOperatorCardFacts(() => ({ agentNotes: "Private note.", language: "en" }));
    const emptyWithheld = await hook(
      { phase: "context", prompt: "Hello", messages: [] },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
        telephonyTurn: true,
        senderIsOwner: false,
      },
    );
    const emptyCombined = `${String(emptyWithheld.systemPrompt ?? "")}\n${String(emptyWithheld.appendFinalSystemContext ?? "")}\n${String(emptyWithheld.appendTrailingQuotedContext ?? "")}\n${String(emptyWithheld.appendTrailingModelContext ?? "")}`;
    expect(emptyCombined).not.toContain("## About the operator");
    expect(emptyCombined).not.toContain("## Operator");
    expect(emptyCombined).not.toContain("Private note.");

    // Withheld turn with named operator -> name-only block rides on the tail, never the withheld notes.
    registerOperatorCardFacts(() => ({ name: "Alex", agentNotes: "Private note.", language: "en" }));
    const namedWithheld = await hook(
      { phase: "context", prompt: "Hello", messages: [] },
      {
        agentId: "main",
        sessionKey: ONBOARDING_SESSION_KEY,
        workspaceDir,
        telephonyTurn: true,
        senderIsOwner: false,
      },
    );
    expect(String(namedWithheld.appendFinalSystemContext ?? "")).not.toContain("## Operator");
    expect(String(namedWithheld.appendFinalSystemContext ?? "")).not.toContain("Private note.");
    expect(String(namedWithheld.appendTrailingQuotedContext ?? "")).toContain(
      "## Operator\n\nThe operator of this instance is Alex.",
    );
    expect(String(namedWithheld.appendTrailingQuotedContext ?? "")).not.toContain("Private note.");
    expect(String(namedWithheld.appendTrailingQuotedContext ?? "")).not.toContain("## About the operator");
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
