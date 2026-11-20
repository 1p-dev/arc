import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompactionTriggerSetting } from "../../../config/compaction-settings.js";
import { resolveCompactionBoundaries } from "../../compaction-boundaries.js";
import {
  createPlayerOneCompactionScheduler,
  isPlayerOneCompactionSafeSeamPause,
  type PlayerOneCompactionRequest,
} from "../../compaction-scheduler.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import { derivePromptTokens } from "../../usage.js";
import { installToolResultContextGuard } from "../tool-result-context-guard.js";
import {
  createAttemptCompactionThreshold,
  createCompactionTriggerObservers,
  isEndOfTurnTrigger,
} from "./compaction-trigger.js";

/**
 * The session's trigger against a real pi session
 * (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md):
 * the attempt's two observation points wired as attempt.ts wires them, the
 * seam in the context guard's transformContext and the reply at message_end.
 * At 50% of a 200,000-token window over the default 20,000-token base the
 * threshold is 110,000. Mid-turn, a reply measured over it stops the turn
 * before its next model call, after the tool batch is done; on the turn's last
 * reply the turn ends with the reply on the transcript and the compaction
 * pending, for the run to queue after the turn; an estimate over it starts
 * nothing.
 */

const WINDOW = 200_000;

const model: Model<"openai-completions"> = {
  id: "trigger-model",
  name: "Trigger model",
  api: "openai-completions",
  provider: "trigger-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: WINDOW,
  maxTokens: 4_096,
};

type Step = { content: AssistantMessage["content"]; promptTokens: number };

const lookup = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    type: "toolCall" as const,
    id: `lookup-${index}`,
    name: "lookup",
    arguments: {},
  }));
const answer = (text: string) => [{ type: "text" as const, text }];

function reply(step: Step): AssistantMessage {
  const stopReason = step.content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
  return {
    role: "assistant",
    content: step.content,
    stopReason,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: step.promptTokens, // secret-scan-ok -- token count
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: step.promptTokens + 10, // secret-scan-ok -- token count
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

const sessions: AgentSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) {
    session.dispose();
  }
});

async function createTurn(params: { steps: Step[]; toolResultChars?: number; trigger: CompactionTriggerSetting }) {
  let calls = 0;
  const streamFn: StreamFn = () => {
    const step = params.steps[calls] ?? { content: answer("unexpected call"), promptTokens: 1 };
    calls += 1;
    const message = reply(step);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end();
    return stream;
  };
  const lookupTool = {
    name: "lookup",
    label: "lookup",
    description: "Return a document",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text" as const, text: "x".repeat(params.toolResultChars ?? 100) }],
      details: {},
    }),
  } satisfies ToolDefinition;
  // Pi's own compaction off, as safeguard mode has it: Player One compacts.
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  const sessionManager = SessionManager.inMemory("compaction-trigger");
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    noTools: "builtin",
    customTools: [lookupTool],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  session.agent.streamFunction = streamFn;
  sessions.push(session);

  // As attempt.ts wires it.
  const threshold = createAttemptCompactionThreshold({
    trigger: params.trigger,
    contextWindowTokens: WINDOW,
    base: { state: "unmeasured" },
    baseRecorded: false,
    runsOn: { provider: model.provider, id: model.id },
    charsPerToken: () => 4,
    recordBase: vi.fn(),
  });
  const boundaries = resolveCompactionBoundaries({
    cfg: undefined,
    provider: model.provider,
    model: model.id,
    modelContextWindow: WINDOW,
    effectiveContextWindowTokens: WINDOW,
    compactionReserveTokens: 0,
    managedCompaction: true,
    estimatedImmutablePromptTokens: 5_000,
    compactionKeepRecentTokens: 20_000,
    compactionTriggerTokens: /* secret-scan-ok -- token count */ threshold.triggerTokens(),
  });
  const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: params.trigger !== "full" });
  let paused: PlayerOneCompactionRequest | undefined;
  const estimatedTokens: number[] = [];
  const observers = createCompactionTriggerObservers({
    scheduler: () => scheduler,
    boundaries: () => boundaries,
    threshold: () => threshold,
    onThresholdMoved: () => undefined,
    onPause: (pause) => {
      paused = pause.request;
    },
  });
  installToolResultContextGuard({
    agent: session.agent,
    contextWindowTokens: WINDOW,
    onContextEstimate: ({ estimatedContextChars }) => {
      estimatedTokens.push(Math.ceil(estimatedContextChars / 4));
      observers.atSeam();
    },
  });
  session.agent.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const promptTokens = /* secret-scan-ok -- token count */ derivePromptTokens(event.message.usage);
      if (promptTokens !== undefined) {
        observers.atReply(promptTokens);
      }
    }
  });

  const run = async (prompt: string) => {
    await session.prompt(prompt).catch((error: unknown) => {
      if (!isPlayerOneCompactionSafeSeamPause(error)) {
        throw error;
      }
    });
  };
  return {
    session,
    sessionManager,
    boundaries,
    scheduler,
    run,
    calls: () => calls,
    paused: () => paused,
    estimatedTokens,
  };
}

function roles(messages: readonly AgentMessage[]): string[] {
  return messages.map((message) => message.role);
}

function lastAssistantText(sessionManager: SessionManager): string | undefined {
  const entry = sessionManager
    .getBranch()
    .toReversed()
    .find((candidate) => candidate.type === "message" && candidate.message.role === "assistant");
  if (entry?.type !== "message" || entry.message.role !== "assistant") {
    return undefined;
  }
  return entry.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe("the session's trigger on a real pi session, at 50% of a 200,000-token window", () => {
  it("is 110,000 tokens over the default base, through the boundary resolver", async () => {
    const turn = await createTurn({ steps: [], trigger: { percent: 50 } });

    expect(turn.boundaries.compactionTriggerTokens).toBe(110_000);
    expect(turn.boundaries.warningBoundaryTokens).toBe(106_700);
  });

  it("crossed mid-turn, stops the turn after the tool batch and before the next model call", async () => {
    const turn = await createTurn({
      steps: [
        { content: lookup(1), promptTokens: 112_000 },
        { content: answer("never sent"), promptTokens: 113_000 },
      ],
      trigger: { percent: 50 },
    });

    await turn.run("look it up");

    expect(turn.calls()).toBe(1);
    expect(turn.paused()).toMatchObject({
      cause: "measured_threshold",
      measuredPromptTokens: 112_000,
      boundaries: { compactionTriggerTokens: 110_000 },
    });
    // The tool batch the crossing reply asked for is done and on the session.
    expect(roles(turn.session.agent.state.messages)).toContain("toolResult");
  });

  it("crossed on the turn's last reply, ends the turn with the reply on the transcript and the compaction pending", async () => {
    const turn = await createTurn({
      steps: [
        { content: lookup(1), promptTokens: 90_000 },
        { content: answer("Here is what I found."), promptTokens: 111_000 },
      ],
      trigger: { percent: 50 },
    });

    await turn.run("look it up");

    expect(turn.calls()).toBe(2);
    // No seam follows the last reply: the run queues a compaction after the
    // turn, and the attempt makes no call for it.
    expect(turn.paused()).toBeUndefined();
    expect(turn.scheduler.getPendingRequest()).toMatchObject({
      cause: "measured_threshold",
      measuredPromptTokens: 111_000,
    });
    expect(
      isEndOfTurnTrigger({
        request: turn.scheduler.getPendingRequest(),
        paused: turn.paused() !== undefined,
        sessionKey: "agent:main:main",
      }),
    ).toBe(true);
    expect(lastAssistantText(turn.sessionManager)).toBe("Here is what I found.");
  });

  it("starts nothing on an estimate over the threshold: only a reply's measured size counts", async () => {
    const turn = await createTurn({
      steps: [
        // Three results the context guard keeps at 200,000 characters each.
        { content: lookup(3), promptTokens: 30_000 },
        { content: answer("Read them all."), promptTokens: 60_000 },
      ],
      toolResultChars: 200_000,
      trigger: { percent: 50 },
    });

    await turn.run("read the three documents");

    expect(Math.max(...turn.estimatedTokens)).toBeGreaterThan(110_000);
    expect(turn.calls()).toBe(2);
    expect(turn.paused()).toBeUndefined();
    expect(turn.scheduler.getPendingRequest()).toBeUndefined();
  });

  it('under "full", a reply near the window starts nothing, as before', async () => {
    const turn = await createTurn({
      steps: [
        { content: lookup(1), promptTokens: 195_000 },
        { content: answer("Done."), promptTokens: 196_000 },
      ],
      trigger: "full",
    });

    await turn.run("look it up");

    expect(turn.boundaries.compactionTriggerTokens).toBe(WINDOW);
    expect(turn.calls()).toBe(2);
    expect(turn.scheduler.getPendingRequest()).toBeUndefined();
  });
});
