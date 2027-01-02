/**
 * The runtime's note about a tool result rides beside the result, never in it.
 *
 * Driven through the real writers and readers: the `before_message_write` hook
 * (`installAssistantImagesHook`) behind the real tool-result guard on a real
 * in-memory SessionManager, the failure ledger the hint reads, the replay seam
 * the model reads (`sanitizeSessionHistory`), and the card rebuild that parses
 * a `ui_show` result on the server. Only the hook API's `on` is a stand-in.
 *
 * Pins that failed with the note put in front of the first text block: the
 * success after a failure keeps its bytes, the UI-shaped join parses, the
 * rebuild finds the card, and the model reads the note in its own block.
 * Controls that pass either way: a plain success, and a failure's own text.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearFailures,
  recordToolFailure,
  TOOL_FAILURE_INLINE_HINT,
  TOOL_SUCCESS_AFTER_FAILURE_HINT,
} from "../agents/memory/turn-failures.js";
import { sanitizeSessionHistory } from "../agents/pi-embedded-runner/google.js";
import { installToolResultContextGuard } from "../agents/pi-embedded-runner/tool-result-context-guard.js";
import { installSessionToolResultGuard } from "../agents/session-tool-result-guard.js";
import { resetFailureLoop } from "../agents/tools/policy/failure-loop-tracker.js";
import type { CardBuildDeps } from "../ui-cards/build.js";
import { rebuildSessionCards, type TranscriptEntry } from "../ui-cards/rebuild.js";
import type { CardSpec } from "../ui-cards/types.js";
import { installAssistantImagesHook } from "./assistant-images-hooks.js";
import { readToolResultNote, TOOL_RESULT_NOTE_FIELD, toolResultNotesForModel } from "./tool-result-note.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";
const SHOW_ARGS: Record<string, unknown> = {
  title: "Send the report?",
  components: [
    { id: "root", component: "Column", children: ["body", "yes", "no"] },
    { id: "body", component: "Text", text: { path: "/body" } },
    { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
    { id: "no", component: "Button", label: "Cancel", action: { event: { name: "cancel" } } },
  ],
  data: { body: "Send it?" },
  finalActions: ["confirm", "cancel"],
};
const SHOW_RESULT_TEXT = JSON.stringify({
  uiId: UI_ID,
  status: "waiting",
  actions: [],
  final: ["confirm", "cancel"],
  message: "Card shown.",
});

const cardDeps: CardBuildDeps = {
  validate: (input) => ({ ok: true, card: { ...(input as CardSpec), version: "v0.9.1" } }),
  limits: {
    maxComponents: 120,
    maxDepth: 12,
    maxRenderedNodes: 400,
    maxListItems: 100,
    maxVaultFields: 8,
    maxActionNames: 20,
    maxDataBytes: 32768,
    maxTextChars: 4000,
    maxLabelChars: 80,
    maxFieldLabelChars: 400,
  },
  catalogue: "player-one-chat@1",
};

type Handler = (event: unknown, ctx: unknown) => unknown;
type AppendMessage = Parameters<SessionManager["appendMessage"]>[0];

let session: SessionManager;

beforeEach(() => {
  clearFailures(SESSION);
  resetFailureLoop(SESSION);
  const handlers: Record<string, Handler> = {};
  installAssistantImagesHook({
    logger: { info: () => {}, warn: () => {} },
    on: (event: string, fn: Handler) => {
      handlers[event] = fn;
    },
  } as never);
  session = SessionManager.inMemory();
  installSessionToolResultGuard(session, {
    sessionKey: SESSION,
    beforeMessageWriteHook: (event) =>
      handlers.before_message_write(event, { sessionKey: SESSION, agentId: "main" }) as never,
  });
});

function append(message: Record<string, unknown>): void {
  session.appendMessage(message as unknown as AppendMessage);
}

/** One tool call and the tool's own result, as pi hands them to the session. */
function callAndResult(
  id: string,
  name: string,
  args: unknown,
  result: Record<string, unknown>,
): Record<string, unknown> {
  append({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
  const toolResult: Record<string, unknown> = {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    timestamp: 1,
    ...result,
  };
  append(toolResult);
  return toolResult;
}

function showCard() {
  return callAndResult("call_show", "ui_show", SHOW_ARGS, {
    isError: false,
    content: [{ type: "text", text: SHOW_RESULT_TEXT }],
  });
}

function persisted(): Array<Record<string, unknown>> {
  return session
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => (entry as unknown as { message: Record<string, unknown> }).message);
}

function persistedResult(toolCallId: string): Record<string, unknown> {
  const found = persisted().find((message) => message.role === "toolResult" && message.toolCallId === toolCallId);
  expect(found).toBeDefined();
  return found as Record<string, unknown>;
}

/** What the chat's readers parse: every text block of the result, joined by a newline (ui message-converter). */
function joinedText(message: Record<string, unknown>): string {
  return (message.content as Array<{ type: string; text?: string }>)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function modelView(): Promise<Array<Record<string, unknown>>> {
  const out = await sanitizeSessionHistory({
    messages: persisted() as unknown as AgentMessage[],
    modelApi: "anthropic-messages",
    provider: "anthropic",
    modelId: "claude-opus-4-5",
    sessionManager: SessionManager.inMemory(),
    sessionId: "tool-result-note",
  });
  return out as unknown as Array<Record<string, unknown>>;
}

describe("a plain success", () => {
  it("is written byte for byte as the tool returned it, with no note", () => {
    const tool = showCard();
    const written = persistedResult("call_show");
    expect(JSON.stringify(written.content)).toBe(JSON.stringify(tool.content));
    expect(written).not.toHaveProperty(TOOL_RESULT_NOTE_FIELD);
  });
});

describe("the first success after a failure", () => {
  beforeEach(() => {
    // The ledger the success hint reads (the hook's own outcome call feeds the loop tracker, a different store).
    recordToolFailure(SESSION, "sessions_send", new Error("teammate is offline"));
  });

  it("keeps the tool's bytes and carries the success note beside them", () => {
    const tool = showCard();
    const written = persistedResult("call_show");
    expect(JSON.stringify(written.content)).toBe(JSON.stringify(tool.content));
    expect(readToolResultNote(written)).toBe(TOOL_SUCCESS_AFTER_FAILURE_HINT);
  });

  it("parses whole for a reader that joins the text blocks, as the chat does", () => {
    showCard();
    expect(JSON.parse(joinedText(persistedResult("call_show")))).toMatchObject({ uiId: UI_ID, status: "waiting" });
  });

  it("leaves the server's card rebuild able to read the uiId", () => {
    showCard();
    const entries = session.getEntries() as unknown as TranscriptEntry[];
    const cards = rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps: cardDeps });
    expect(cards.map((card) => card.uiId)).toEqual([UI_ID]);
  });

  it("is read by the model as a block of its own in front of the result", async () => {
    showCard();
    const toModel = (await modelView()).find((message) => message.role === "toolResult");
    expect(toModel).toBeDefined();
    expect(toModel).not.toHaveProperty(TOOL_RESULT_NOTE_FIELD);
    expect(toModel?.content).toEqual([
      { type: "text", text: TOOL_SUCCESS_AFTER_FAILURE_HINT.trimEnd() },
      { type: "text", text: SHOW_RESULT_TEXT },
    ]);
  });

  it("is noted once per failure cluster: the next success carries nothing", () => {
    showCard();
    callAndResult("call_next", "read", { path: "a.txt" }, { isError: false, content: [{ type: "text", text: "ok" }] });
    expect(readToolResultNote(persistedResult("call_show"))).toBe(TOOL_SUCCESS_AFTER_FAILURE_HINT);
    expect(persistedResult("call_next")).not.toHaveProperty(TOOL_RESULT_NOTE_FIELD);
  });
});

describe("the run that made a noted result", () => {
  /** The messages of the run's next request, from the objects it holds itself. */
  async function nextRequest(messages: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    const agent: { transformContext?: (messages: AgentMessage[], signal: AbortSignal) => unknown } = {};
    installToolResultContextGuard({ agent: agent as never, contextWindowTokens: 200_000 });
    const sent = await agent.transformContext!(messages as unknown as AgentMessage[], new AbortController().signal);
    return sent as Array<Record<string, unknown>>;
  }

  it("sends the result as every later turn replays it, so the cached prompt still matches", async () => {
    const failed = callAndResult(
      "call_exec",
      "exec",
      { command: "cat /srv/locked.conf" },
      { isError: true, content: [{ type: "text", text: "EACCES: permission denied" }] },
    );
    const [sent] = await nextRequest([failed]);
    const replayed = (await modelView()).find((message) => message.role === "toolResult");
    expect(sent?.content).toEqual(replayed?.content);
    expect(sent?.content).toEqual([
      { type: "text", text: TOOL_FAILURE_INLINE_HINT.trimEnd() },
      { type: "text", text: "EACCES: permission denied" },
    ]);
    expect(sent).not.toHaveProperty(TOOL_RESULT_NOTE_FIELD);
  });

  it("sends a result with no note as the tool returned it", async () => {
    const plain = showCard();
    const [sent] = await nextRequest([plain]);
    expect(sent?.content).toEqual([{ type: "text", text: SHOW_RESULT_TEXT }]);
  });
});

describe("a failure", () => {
  it("keeps the tool's own error text and carries the save-the-lesson note beside it", async () => {
    const tool = callAndResult(
      "call_exec",
      "exec",
      { command: "cat /srv/locked.conf" },
      {
        isError: true,
        content: [{ type: "text", text: "EACCES: permission denied, open '/srv/locked.conf'" }],
        details: { status: "error", exitCode: 13 },
      },
    );
    const written = persistedResult("call_exec");
    expect(JSON.stringify(written.content)).toBe(JSON.stringify(tool.content));
    expect(readToolResultNote(written)).toBe(TOOL_FAILURE_INLINE_HINT);

    const toModel = (await modelView()).find((message) => message.role === "toolResult");
    expect(toModel?.content).toEqual([
      { type: "text", text: TOOL_FAILURE_INLINE_HINT.trimEnd() },
      { type: "text", text: "EACCES: permission denied, open '/srv/locked.conf'" },
    ]);
  });
});

describe("toolResultNotesForModel", () => {
  it("adds the note once: a second pass over its own output changes nothing", () => {
    const noted = [
      { role: "toolResult", content: [{ type: "text", text: "{}" }], [TOOL_RESULT_NOTE_FIELD]: "Note.\n" },
    ];
    const once = toolResultNotesForModel(noted);
    expect(once[0]).toEqual({
      role: "toolResult",
      content: [
        { type: "text", text: "Note." },
        { type: "text", text: "{}" },
      ],
    });
    expect(toolResultNotesForModel(once)).toBe(once);
  });

  it("returns the same history when nothing carries a note, and ignores the field off a tool result", () => {
    const history = [
      { role: "user", content: "hello", [TOOL_RESULT_NOTE_FIELD]: "not for a user row" },
      { role: "toolResult", content: [{ type: "text", text: "{}" }] },
    ];
    expect(toolResultNotesForModel(history)).toBe(history);
  });

  it("puts a string result in a block of its own behind the note", () => {
    const [out] = toolResultNotesForModel([
      { role: "toolResult", content: "plain", [TOOL_RESULT_NOTE_FIELD]: "Note." },
    ]);
    expect(out).toEqual({
      role: "toolResult",
      content: [
        { type: "text", text: "Note." },
        { type: "text", text: "plain" },
      ],
    });
  });
});
