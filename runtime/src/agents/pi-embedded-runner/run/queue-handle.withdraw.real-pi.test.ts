import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
} from "../../steering-pending.js";
import { steerIntoActiveRun, withdrawMidTurnSteer } from "../../steering.js";
import { createTestModelRuntime } from "../../test-helpers/pi-test-model-runtime.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { __testing, clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../runs.js";
import { createEmbeddedRunQueueHandle, stopEmbeddedRun } from "./queue-handle.js";
import { guardStreamAfterRunAbort } from "./run-abort-stream-guard.js";
import { unsteerFromSession } from "./unsteer.js";

/**
 * A person's Remove on a message delivering into the running turn (#20).
 *
 * A webchat message sent while a turn runs waits on pi's steering queue until
 * the next tool-call seam, where pi drains it into the model's context. Up to
 * that drain it can be taken back; from it on, the agent has read it. These
 * drive the real pi session, the handle the attempt registers, the run
 * registry and the pending-steer registry, so a pi that moves its queue, or
 * drains it some other way, fails them.
 */

const SESSION_ID = "session-withdraw";
const SESSION_KEY = "agent:main:main";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "withdraw-model",
  name: "Withdraw model",
  api: "openai-completions",
  provider: "withdraw-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    stopReason,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: 3,
  };
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
    .join("\n");
}

/**
 * A turn whose first model call runs a tool that holds until released; the
 * second call answers. `beforeToolResult` runs inside the tool as it returns:
 * the last moment before the seam at which pi drains its queue.
 */
function createToolTurn() {
  let markToolStarted!: () => void;
  let releaseTool!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    markToolStarted = resolve;
  });
  const toolCanFinish = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  const hooks: { beforeToolResult?: () => void } = {};
  const probeTool = {
    name: "probe",
    label: "probe",
    description: "Return a deterministic probe result",
    parameters: Type.Object({}),
    execute: async () => {
      markToolStarted();
      await toolCanFinish;
      hooks.beforeToolResult?.();
      return { content: [{ type: "text" as const, text: "PROBE_OK" }], details: {} };
    },
  } satisfies ToolDefinition;
  const calls: string[][] = [];
  const streamFn: StreamFn = (_model, context) => {
    calls.push(context.messages.map(messageText));
    const message =
      calls.length === 1
        ? assistant([{ type: "toolCall", id: "probe-call", name: "probe", arguments: {} }], "toolUse")
        : assistant([{ type: "text", text: "FINAL_OK" }], "stop");
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end();
    return stream;
  };
  return { probeTool, streamFn, toolStarted, releaseTool, calls, hooks };
}

const sessions: AgentSession[] = [];

/**
 * Start an ordinary prompt run the way the attempt does: the handle
 * registered, drains reported from `message_end` as the run's subscriber does,
 * the stream behind the attempt's abort guard. `teardown` is the attempt's.
 */
async function startRun(turn: ReturnType<typeof createToolTurn>) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const sessionManager = SessionManager.inMemory("queue-handle-withdraw");
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    noTools: "builtin",
    customTools: [turn.probeTool],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  sessions.push(session);
  const runAbortController = new AbortController();
  session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, runAbortController.signal);
  session.agent.steeringMode = "all";
  const handle = createEmbeddedRunQueueHandle({
    session,
    isCompacting: () => false,
    abort: () => {},
    origin: { provider: "webchat" },
    runAbortSignal: runAbortController.signal,
    // As the attempt names its run (`attempt.ts`), whose operator origin the run holds before pi starts it (`run.ts`,
    // `holdRunTurnOrigin`): the push-time steer check reads it (T-inside-rule).
    runId: "run-withdraw-operator",
  });
  const releaseOrigin = holdRunTurnOrigin(
    "run-withdraw-operator",
    { origin: "operator", passedOn: false },
    SESSION_KEY,
  );
  setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "main");
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_end") {
      const message = event.message;
      queueMicrotask(() => notifyMidTurnSteerDrained(message));
    }
  });
  const run = session.prompt("original task");
  return {
    session,
    run,
    stop: () => stopEmbeddedRun({ session, runAbortController, reason: new Error("stopped") }),
    teardown: () => {
      unsubscribe();
      releaseOrigin();
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
      flushPendingMidTurnSteersForSession(
        SESSION_ID,
        (ref) => session.messages.includes(ref as (typeof session.messages)[number]),
        runAbortController.signal.aborted,
      );
    },
    /** Anywhere a later model call or a reader could find it: pi's context or the transcript. */
    traceOf: (text: string) =>
      session.messages.some((message) => messageText(message).includes(text)) ||
      JSON.stringify(sessionManager.getEntries()).includes(text),
  };
}

/** A webchat message accepted mid-turn, as chat.send steers it: how it settled goes onto `settled`. */
function sendWebchatMessage(text: string, settled: string[]): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "user",
    steerId: `user-${text}`,
    displayText: text,
    // The operator's own message, stamped by agent-runner through the owner check (`steer-origin.ts`).
    inputProvenance: { kind: "external_user", origin: "operator" },
    origin: { provider: "webchat" },
    sessionKey: SESSION_KEY,
    onDrained: () => {
      settled.push("drained");
    },
    onLost: (reason) => {
      settled.push(`lost:${reason}`);
    },
    onWithdrawn: () => {
      settled.push("withdrawn");
    },
  });
}

afterEach(() => {
  resetRunTurnOriginsForTest();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  for (const session of sessions.splice(0)) {
    session.dispose();
  }
});

describe("taking back a message delivering into the running turn, with the real pi session", () => {
  it("withdraws it before the seam with no trace, and leaves the turn and the other queued messages alone", async () => {
    const turn = createToolTurn();
    const run = await startRun(turn);
    await turn.toolStarted;
    const first: string[] = [];
    const second: string[] = [];
    expect(sendWebchatMessage("FIRST_MESSAGE", first)).toBe(true);
    expect(sendWebchatMessage("SECOND_MESSAGE", second)).toBe(true);
    // Another writer on the same queue, untracked: a runtime steer.
    expect(steerIntoActiveRun(SESSION_ID, "RUNTIME_NOTE", { source: "runtime" })).toBe(true);

    expect(withdrawMidTurnSteer("user-FIRST_MESSAGE")).toBe("withdrawn");
    // Gone, and never read: asking again finds nothing to take or to report read.
    expect(withdrawMidTurnSteer("user-FIRST_MESSAGE")).toBe("unknown");

    turn.releaseTool();
    await run.run;
    run.teardown();

    expect(first).toEqual(["withdrawn"]);
    expect(second).toEqual(["drained"]);
    expect(turn.calls).toHaveLength(2);
    const seenAtSeam = turn.calls[1].join("\n");
    expect(seenAtSeam).not.toContain("FIRST_MESSAGE");
    expect(seenAtSeam).toContain("SECOND_MESSAGE");
    expect(seenAtSeam).toContain("RUNTIME_NOTE");
    expect(run.traceOf("FIRST_MESSAGE")).toBe(false);
    expect(run.traceOf("SECOND_MESSAGE")).toBe(true);
    expect(run.session.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
    expect(messageText(run.session.agent.state.messages.at(-1))).toBe("FINAL_OK");
  });

  it.each([
    ["in the tool, the last moment before the seam", "withdrawn"],
    ["as pi drains it at the seam", "read"],
  ] as const)(
    "gives a withdrawal %s exactly one outcome, %s, and the model's context agrees",
    async (moment, expected) => {
      const turn = createToolTurn();
      const run = await startRun(turn);
      await turn.toolStarted;
      const settled: string[] = [];
      expect(sendWebchatMessage("RACED_MESSAGE", settled)).toBe(true);
      let outcome: string | undefined;
      if (moment === "in the tool, the last moment before the seam") {
        turn.hooks.beforeToolResult = () => {
          outcome = withdrawMidTurnSteer("user-RACED_MESSAGE");
        };
      } else {
        // pi has taken it off its queue and is handing it to the run: the
        // first event that carries it.
        run.session.subscribe((event) => {
          if (event.type === "message_start" && messageText(event.message).includes("RACED_MESSAGE")) {
            outcome ??= withdrawMidTurnSteer("user-RACED_MESSAGE");
          }
        });
      }

      turn.releaseTool();
      await run.run;
      run.teardown();

      expect(outcome).toBe(expected);
      const read = expected === "read";
      expect(settled).toEqual([read ? "drained" : "withdrawn"]);
      expect(turn.calls[1].join("\n").includes("RACED_MESSAGE")).toBe(read);
      expect(run.traceOf("RACED_MESSAGE")).toBe(read);
      // Asked again after the run, the answer stands.
      expect(withdrawMidTurnSteer("user-RACED_MESSAGE")).toBe(read ? "read" : "unknown");
    },
  );

  it("refuses once the agent has read it, and says so", async () => {
    const turn = createToolTurn();
    const run = await startRun(turn);
    await turn.toolStarted;
    const settled: string[] = [];
    expect(sendWebchatMessage("READ_MESSAGE", settled)).toBe(true);
    turn.releaseTool();
    await run.run;
    run.teardown();

    expect(settled).toEqual(["drained"]);
    expect(withdrawMidTurnSteer("user-READ_MESSAGE")).toBe("read");
    expect(run.traceOf("READ_MESSAGE")).toBe(true);
  });

  it("says the turn is stopping, not read, for a message Stop took off the queue, and Stop's paused queue gets it back", async () => {
    const turn = createToolTurn();
    const run = await startRun(turn);
    await turn.toolStarted;
    const settled: string[] = [];
    expect(sendWebchatMessage("STOPPED_MESSAGE", settled)).toBe(true);
    expect(run.stop()).toBe(true);

    expect(withdrawMidTurnSteer("user-STOPPED_MESSAGE")).toBe("stopping");
    turn.releaseTool();
    await run.run;
    run.teardown();

    expect(settled).toEqual(["lost:aborted"]);
    expect(run.traceOf("STOPPED_MESSAGE")).toBe(false);
  });
});

describe("unsteerFromSession", () => {
  it("removes nothing and says it cannot tell when pi's queue is not where it reads it", () => {
    const ref = {};
    const agent = { state: { messages: [] }, steer: () => {} };
    expect(
      unsteerFromSession({ agent } as unknown as Pick<AgentSession, "agent">, [ref], new AbortController().signal),
    ).toBe("unavailable");
  });

  it("takes a batch only whole: with part of it read, nothing is removed", () => {
    const read = {};
    const queued = {};
    const queue = { messages: [queued] as unknown[] };
    const agent = { state: { messages: [read] }, steeringQueue: queue };
    expect(
      unsteerFromSession(
        { agent } as unknown as Pick<AgentSession, "agent">,
        [read, queued],
        new AbortController().signal,
      ),
    ).toBe("read");
    expect(queue.messages).toEqual([queued]);
  });
});
