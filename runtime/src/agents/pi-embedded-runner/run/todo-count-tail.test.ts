import { Agent, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import type { ConversationTodoItem } from "../../../sessions/todos.js";
import { renderOpenTodosLine } from "../../prompt/todo-count-section.js";
import { isAgentTurnContextMessage } from "../../system-message-context.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";

// The todo list lives on the session row, so a compaction keeps it but takes
// away every `todo` result the model had read. The open count rides the
// trailing context (`agents/prompt/todo-count-section.ts`), built from the
// live list at each run, so it comes back after a compaction, goes once no
// item is open, and is only ever a hidden `agent-turn-context` entry, which
// the chat never shows (`ui/src/test/agent-turn-context-hidden.test.tsx`).
// These drive pi's real agent loop and persist its messages as the session
// does.

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "todo-count-model",
  name: "Todo count model",
  api: "openai-completions",
  provider: "todo-count-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const SURFACE_LINE = "[Active surfaces: webchat]";
const OPEN: ConversationTodoItem[] = [
  { id: "a", text: "Draft the plan", status: "completed" },
  { id: "b", text: "Build it", status: "in_progress" },
  { id: "c", text: "Tell the operator", status: "pending" },
];
const DONE: ConversationTodoItem[] = OPEN.map((item) => ({ ...item, status: "completed" }));
const OPEN_LINE = "Todo: 2 open (1 in progress).";

function answer(text: string) {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

/** The tail `builder-hook.ts` builds for a run: the surfaces, then the count when one is open. */
function tailFor(items: readonly ConversationTodoItem[]): string {
  return [SURFACE_LINE, renderOpenTodosLine(items)].filter(Boolean).join("\n\n");
}

/**
 * One run, its history replayed from the transcript as the session gives it.
 * Returns the messages of its one model call.
 */
async function run(transcript: SessionManager, items: readonly ConversationTodoItem[], prompt: string) {
  const calls: AgentMessage[][] = [];
  const streamFn: StreamFn = (_model, context) => {
    calls.push([...context.messages] as AgentMessage[]);
    return answer("Noted.");
  };
  const agent = new Agent({
    initialState: { model, tools: [], messages: transcript.buildSessionContext().messages },
    streamFn,
  });
  agent.subscribe((event) => {
    if (event.type === "message_end") {
      const role = (event.message as { role?: unknown }).role;
      if (role === "user" || role === "assistant") {
        transcript.appendMessage(event.message as never);
      }
    }
  });
  attachTrailingModelContext(agent, { runId: `run-${prompt}`, trailingModelContext: tailFor(items) });
  await agent.prompt(prompt);
  expect(calls).toHaveLength(1);
  return calls[0] ?? [];
}

const text = (message: unknown) => JSON.stringify(message);
/** The trailing context a call reads: the newest copy in front of it. */
const newestCopy = (messages: readonly AgentMessage[]) => text(messages.findLast(isAgentTurnContextMessage));

describe("the open todo count on the trailing context", () => {
  it("reaches a run with open items, as a hidden agent-turn-context entry and nowhere else", async () => {
    const transcript = SessionManager.inMemory();
    const call = await run(transcript, OPEN, "Carry on.");

    expect(newestCopy(call)).toContain(OPEN_LINE);
    expect(newestCopy(call)).not.toContain("Build it");
    const carriers = transcript
      .getEntries()
      .filter((entry) => entry.type === "message" && text(entry.message).includes(OPEN_LINE));
    expect(carriers).toHaveLength(1);
    expect(carriers.every((entry) => entry.type === "message" && isAgentTurnContextMessage(entry.message))).toBe(true);
  });

  it("comes back after a compaction took the copy that carried it away", async () => {
    const transcript = SessionManager.inMemory();
    await run(transcript, OPEN, "Carry on.");
    // The second run's tail is unchanged, so it writes no copy of its own.
    await run(transcript, OPEN, "And then?");
    const kept = transcript
      .getEntries()
      .find((entry) => entry.type === "message" && text(entry.message).includes("And then?"));
    expect(kept).toBeDefined();
    transcript.appendCompaction("The operator asked for the work to continue.", kept?.id ?? "", 1_000);
    expect(transcript.buildSessionContext().messages.some((message) => text(message).includes(OPEN_LINE))).toBe(
      false,
    );

    const call = await run(transcript, OPEN, "Where were we?");

    expect(newestCopy(call)).toContain(OPEN_LINE);
  });

  it("is gone from the next copy once every item is closed", async () => {
    const transcript = SessionManager.inMemory();
    await run(transcript, OPEN, "Carry on.");

    const call = await run(transcript, DONE, "All done?");

    expect(newestCopy(call)).toContain(SURFACE_LINE);
    expect(newestCopy(call)).not.toContain("Todo:");
  });
});
