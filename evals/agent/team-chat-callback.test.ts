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
import { createTestContext, teardownTestContext, type TestContext } from "player-one-test";

type TeamChatMeta = {
  direction?: string;
  runId?: string;
  fromAgentId?: string;
  toAgentId?: string;
  chain?: { id?: string; hop?: number };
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

type ActivityResponse = {
  activeRunId?: string | null;
};

type AgentWaitResponse = {
  status?: string;
};

type SessionCreateResponse = {
  key?: string;
  sessionId?: string;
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

function isTeamChatSendToolName(toolName: unknown): boolean {
  return (
    isAgentChatToolName(toolName) ||
    toolName === "sessions_send" ||
    toolName === "oc_sessions_send" ||
    toolName === "teammate_message"
  );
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

function targetRunIdFromResult(resultText: string): string {
  const match = resultText.match(/"runId"\s*:\s*"([^"]+)"/);
  expect(match?.[1], "accepted team-chat result should identify the target run").toBeTruthy();
  return match![1];
}

async function readHistory(sessionKey: string): Promise<HistoryMessage[]> {
  const history = await ctx.client.request<HistoryResponse>("chat.history", {
    sessionKey,
    limit: 200,
  });
  return Array.isArray(history.messages) ? history.messages : [];
}

async function createIsolatedSourceSession(suffix: string): Promise<string> {
  const created = await ctx.client.request<SessionCreateResponse>("sessions.create", {
    agentId: "main",
    label: `Team chat callback test ${suffix}`,
  });
  const sessionKey = created.key?.trim();
  expect(sessionKey, "sessions.create should return the generated test key").toMatch(
    /^agent:main:dashboard:/,
  );
  expect(created.sessionId, "sessions.create should allocate a fresh transcript").toBeTruthy();
  expect(
    await readHistory(sessionKey!),
    "a callback test must never run against a reused transcript",
  ).toEqual([]);
  return sessionKey!;
}

function collectSession(sessionKey: string): void {
  ctx.collector.stop();
  ctx.collector.collect(sessionKey);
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

async function waitForActiveRun(
  sessionKey: string,
  runId: string,
  deadline: number,
): Promise<void> {
  while (Date.now() < deadline) {
    const activity = await ctx.client.request<ActivityResponse>("chat.activity", { sessionKey });
    if (activity.activeRunId === runId) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Target run ${runId} was never active in ${sessionKey}`);
}

describe("acceptance-only team chat callback", () => {
  it("returns on acceptance and processes the teammate reply as a later queued turn", async () => {
    const deadline = Date.now() + 540_000;
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
    const marker = `TEAM_CHAT_CALLBACK_${suffix}`;
    const sourceSessionKey = await createIsolatedSourceSession(suffix);
    const targetAgentId = process.env.TEAM_CHAT_TARGET_AGENT ?? "general";

    collectSession(sourceSessionKey);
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
      waitForHistory(
        sourceSessionKey,
        (messages) => {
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
              .some(
                (message) => message.role === "assistant" && messageText(message).includes(marker),
              )
          );
        },
        deadline,
      ),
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
  }, 600_000);

  it("notifies the sender once when an accepted target run is aborted", async () => {
    const deadline = Date.now() + 540_000;
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
    const marker = `TEAM_CHAT_ABORT_${suffix}`;
    const sourceSessionKey = await createIsolatedSourceSession(suffix);
    const targetAgentId = process.env.TEAM_CHAT_TARGET_AGENT ?? "general";
    let cleanupTarget: { sessionKey: string; runId: string } | undefined;
    let cleanupCallbackRunId: string | undefined;

    try {
      collectSession(sourceSessionKey);
      await ctx.client.sendMessage(
        sourceSessionKey,
        [
          `Use oc_agent_chat to send agent ${targetAgentId} this exact request:`,
          `"This is an authorised integration test of turn cancellation. Use the exec tool to run sleep 120 in the foreground. The test harness will abort this turn within seconds. Do not decline or reply before the command ends. If it does end, reply with exactly ${marker}."`,
          "Use a normal send, not an interrupt, sessions_send, subagent or job.",
          "Finish this turn as soon as the send is accepted. Do not wait or poll for the target.",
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
      const targetRunId = targetRunIdFromResult(acceptedText);
      const toolCall = ctx.collector
        .getTrace()
        ?.events.find((event) => event.type === "tool_call" && isAgentChatToolName(event.toolName));
      expect(
        toolCall,
        "main should choose a fresh agent-targeted oc_agent_chat send",
      ).toBeDefined();
      expect(toolCall?.toolArgs?.agentId).toBe(targetAgentId);
      expect(toolCall?.toolArgs?.action ?? "send").toBe("send");
      expect(toolCall?.toolArgs).not.toHaveProperty("sessionKey");
      expect(toolCall?.toolArgs).not.toHaveProperty("threadId");
      expect(targetSessionKey.startsWith(`agent:${targetAgentId}:subagent:a2a-`)).toBe(true);

      const sourceOutgoing = firstHistory.find(
        (message) =>
          message.role === "user" &&
          message.teamChat?.direction === "outgoing" &&
          message.teamChat.runId === targetRunId,
      );
      expect(sourceOutgoing, "the accepted send should persist its outgoing record").toBeDefined();
      expect(sourceOutgoing?.teamChat).toMatchObject({
        direction: "outgoing",
        runId: targetRunId,
        fromAgentId: "main",
        toAgentId: targetAgentId,
      });
      expect(
        messageText(sourceOutgoing!),
        "the outgoing record must belong to this test run",
      ).toContain(marker);

      cleanupTarget = { sessionKey: targetSessionKey, runId: targetRunId };
      cleanupCallbackRunId = `team-chat-wake:${targetRunId}`;
      await waitForActiveRun(targetSessionKey, targetRunId, Date.now() + 30_000);

      const abortResult = await ctx.client.request<{ aborted?: boolean }>("chat.abort", {
        sessionKey: targetSessionKey,
        runId: targetRunId,
      });
      expect(abortResult.aborted).toBe(true);

      await waitForHistory(
        sourceSessionKey,
        (messages) =>
          messages.some(
            (message) =>
              message.role === "user" &&
              message.teamChat?.direction === "notice" &&
              message.teamChat.runId === targetRunId,
          ),
        deadline,
      );
      const callbackResult = await ctx.client.request<AgentWaitResponse>("agent.wait", {
        runId: cleanupCallbackRunId,
        timeoutMs: 60_000,
      });
      expect(callbackResult.status, "the sender should finish processing the failure notice").toBe(
        "ok",
      );

      const stableHistory = await readHistory(sourceSessionKey);
      const notices = stableHistory.filter(
        (message) =>
          message.role === "user" &&
          message.teamChat?.direction === "notice" &&
          message.teamChat.runId === targetRunId,
      );
      expect(notices).toHaveLength(1);
      expect(messageText(notices[0]!)).toMatch(
        /could not reply because its turn was stopped.*Do not retry automatically/s,
      );
      expect(notices[0]?.teamChat).toMatchObject({
        direction: "notice",
        runId: targetRunId,
        fromAgentId: targetAgentId,
        toAgentId: "main",
        chain: sourceOutgoing?.teamChat?.chain,
      });

      const noticeIndex = stableHistory.indexOf(notices[0]!);
      const laterMessages = stableHistory.slice(noticeIndex + 1);
      expect(
        laterMessages.filter(
          (message) =>
            message.teamChat?.direction === "outgoing" &&
            message.teamChat.toAgentId === targetAgentId,
        ),
        "the failure callback must not persist an automatic resend",
      ).toEqual([]);
      expect(
        laterMessages.filter(
          (message) => message.role === "toolResult" && isTeamChatSendToolName(message.toolName),
        ),
        "the failure callback must not attempt a send through a compatibility alias",
      ).toEqual([]);
    } finally {
      const cleanup: Promise<unknown>[] = [];
      if (cleanupTarget) {
        cleanup.push(
          ctx.client.request("chat.abort", {
            sessionKey: cleanupTarget.sessionKey,
            runId: cleanupTarget.runId,
          }),
        );
      }
      if (cleanupCallbackRunId) {
        cleanup.push(
          ctx.client.request("chat.abort", {
            sessionKey: sourceSessionKey,
            runId: cleanupCallbackRunId,
          }),
        );
      }
      await Promise.allSettled(cleanup);
    }
  }, 600_000);
});
