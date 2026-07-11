/**
 * Acceptance-only team chat -- live agent-level test.
 *
 * A real operator turn asks main to contact a teammate. The test verifies the
 * agent chooses team chat, the tool returns on acceptance without embedding the
 * reply, and the teammate's later typed reply starts an ordinary queued turn in
 * the sender session.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
} from "openclaw-test";

type TeamChatMeta = {
  direction?: string;
  runId?: string;
  fromAgentId?: string;
  toAgentId?: string;
};

type HistoryMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  toolName?: string;
  teamChat?: TeamChatMeta;
};

type HistoryResponse = {
  messages?: HistoryMessage[];
};

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (ctx) {
    await teardownTestContext(ctx);
  }
});

function messageText(message: HistoryMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .map((block) => {
      if (!block || typeof block !== "object") {
        return "";
      }
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function isAgentChatToolName(toolName: unknown): boolean {
  return toolName === "oc_agent_chat" || toolName === "agent_chat";
}

function acceptedHistoryResult(messages: HistoryMessage[]): string {
  const message = messages.find(
    (candidate) =>
      candidate.role === "toolResult" &&
      isAgentChatToolName(candidate.toolName) &&
      /"status"\s*:\s*"accepted"/.test(messageText(candidate)),
  );
  expect(message, "main should persist an oc_agent_chat tool result").toBeDefined();
  const text = messageText(message!);
  expect(text).toMatch(/"status"\s*:\s*"accepted"/);
  expect(text).not.toMatch(/"reply"\s*:/);
  return text;
}

function targetSessionKeyFromResult(resultText: string): string {
  const match = resultText.match(/"sessionKey"\s*:\s*"([^"]+)"/);
  expect(match?.[1], "accepted team-chat result should identify the target session").toBeTruthy();
  return match![1];
}

async function readHistory(sessionKey: string): Promise<HistoryMessage[]> {
  const history = await ctx.client.request<HistoryResponse>("chat.history", {
    sessionKey,
    limit: 200,
  });
  return Array.isArray(history.messages) ? history.messages : [];
}

async function waitForHistory(
  sessionKey: string,
  predicate: (messages: HistoryMessage[]) => boolean,
  deadline: number,
): Promise<HistoryMessage[]> {
  let messages: HistoryMessage[] = [];
  while (Date.now() < deadline) {
    messages = await readHistory(sessionKey);
    if (predicate(messages)) {
      return messages;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(
    `Timed out waiting for team-chat history in ${sessionKey}; roles=${messages.map((message) => message.role).join(",")}`,
  );
}

describe("acceptance-only team chat callback", () => {
  it(
    "returns on acceptance and processes the teammate reply as a later queued turn",
    async () => {
      const deadline = Date.now() + 540_000;
      const suffix = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
      const marker = `TEAM_CHAT_CALLBACK_${suffix}`;
      const sourceSessionKey = `agent:main:aa:${randomUUID()}`;
      const targetAgentId = process.env.TEAM_CHAT_TARGET_AGENT ?? "researcher";

      ctx.collector.collect(sourceSessionKey);
      await ctx.client.sendMessage(
        sourceSessionKey,
        [
          `Use oc_agent_chat to ask agent ${targetAgentId} this exact question:`,
          `"This is a live callback test. Reply with exactly ${marker} and nothing else."`,
          "Use a normal send, not an interrupt, sessions_send, subagent or job.",
          "Do not answer the question yourself. When the teammate's reply later arrives, report its exact marker to me.",
        ].join("\n"),
        "main",
      );

      const firstHistory = await waitForHistory(
        sourceSessionKey,
        (messages) =>
          messages.some(
            (message) =>
              message.role === "toolResult" &&
              isAgentChatToolName(message.toolName) &&
              /"status"\s*:\s*"accepted"/.test(messageText(message)),
          ),
        deadline,
      );
      const acceptedText = acceptedHistoryResult(firstHistory);
      const targetSessionKey = targetSessionKeyFromResult(acceptedText);
      const trace = ctx.collector.getTrace();
      const toolCall = trace?.events.find(
        (event) => event.type === "tool_call" && isAgentChatToolName(event.toolName),
      );
      expect(toolCall, "main should choose oc_agent_chat").toBeDefined();
      expect(toolCall?.toolArgs).toMatchObject({
        action: "send",
        agentId: targetAgentId,
      });

      const [sourceMessages, targetMessages] = await Promise.all([
        waitForHistory(sourceSessionKey, (messages) => {
          const incomingIndex = messages.findIndex(
            (message) =>
              message.role === "user" &&
              message.teamChat?.direction === "incoming" &&
              messageText(message).includes(marker),
          );
          return (
            incomingIndex >= 0 &&
            messages
              .slice(incomingIndex + 1)
              .some((message) => message.role === "assistant" && messageText(message).includes(marker))
          );
        }, deadline),
        waitForHistory(
          targetSessionKey,
          (messages) =>
            messages.some(
              (message) =>
                message.role === "assistant" &&
                message.teamChat?.direction === "outgoing" &&
                messageText(message).includes(marker),
            ),
          deadline,
        ),
      ]);

      const sourceIncomingIndex = sourceMessages.findIndex(
        (message) =>
          message.role === "user" &&
          message.teamChat?.direction === "incoming" &&
          messageText(message).includes(marker),
      );
      const acceptedIndex = sourceMessages.findIndex(
        (message) =>
          message.role === "toolResult" &&
          isAgentChatToolName(message.toolName) &&
          /"status"\s*:\s*"accepted"/.test(messageText(message)),
      );
      expect(sourceIncomingIndex).toBeGreaterThan(acceptedIndex);
      const sourceIncoming = sourceMessages[sourceIncomingIndex];
      expect(sourceIncoming.teamChat).toMatchObject({
        direction: "incoming",
        fromAgentId: targetAgentId,
        toAgentId: "main",
      });
      const targetOutgoing = targetMessages.find(
        (message) =>
          message.role === "assistant" &&
          message.teamChat?.direction === "outgoing" &&
          messageText(message).includes(marker),
      );
      expect(targetOutgoing?.teamChat?.runId).toBe(sourceIncoming.teamChat?.runId);
    },
    600_000,
  );
});
