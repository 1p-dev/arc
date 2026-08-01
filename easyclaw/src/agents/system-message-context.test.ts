import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { hideAssistantMessageForInternalTurn } from "../sessions/message-display.js";
import {
  finalizeSystemMessagesForModel,
  prepareSystemMessagesForModel,
  SYSTEM_ENTRY_WIRE_STAMP,
  SYSTEM_MESSAGE_MODEL_EXPLANATION,
  SYSTEM_MESSAGE_MODEL_PREFIX,
  TEAM_CHAT_GUIDANCE_WIRE_STAMP,
} from "./system-message-context.js";

function systemMessage(params: {
  text: string;
  role?: "user" | "assistant";
  forwardToModel?: boolean;
  type?: "mode-change" | "system-notice" | "team-chat-guidance";
  data?: Record<string, unknown>;
  rollupKey?: string;
  modelContextLimit?: number;
}): AgentMessage {
  const role = params.role ?? "user";
  return {
    role,
    content: role === "assistant" ? [{ type: "text", text: params.text }] : params.text,
    timestamp: 1,
    provenance: { kind: "internal_system" },
    openclawSystem: {
      type: params.type ?? "system-notice",
      severity: "info",
      forwardToModel: params.forwardToModel ?? true,
      ...(params.data ? { data: params.data } : {}),
      ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
      ...(params.modelContextLimit !== undefined
        ? { modelContextLimit: params.modelContextLimit }
        : {}),
    },
  } as unknown as AgentMessage;
}

function messageText(message: AgentMessage): string {
  const content = (message as unknown as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block): block is { type: "text"; text: string } =>
      Boolean(
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
      ),
    )
    .map((block) => block.text)
    .join("\n");
}

function hiddenInternalAssistant(text: string): AgentMessage {
  return hideAssistantMessageForInternalTurn({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: 1,
  } as AgentMessage);
}

describe("system message model context", () => {
  it("keeps legacy false entries and labels every system message", () => {
    const ordinary = { role: "user", content: "operator message", timestamp: 2 } as AgentMessage;
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({ text: "[system] First notice", forwardToModel: false }),
        ordinary,
        systemMessage({ text: "Second notice" }),
      ]),
    );

    expect(result).toHaveLength(3);
    expect(result[0]?.role).toBe("user");
    expect(result[0]).not.toHaveProperty("openclawSystem");
    expect(messageText(result[0]!)).toBe(
      `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\nFirst notice`,
    );
    expect(result[1]).toBe(ordinary);
    expect(messageText(result[2]!)).toBe(`${SYSTEM_MESSAGE_MODEL_PREFIX}\n\nSecond notice`);
  });

  it("presents team-chat guidance as plain user-role prose", () => {
    const [result] = finalizeSystemMessagesForModel([
      systemMessage({
        type: "team-chat-guidance",
        text: "[system] Use teammate to reply to me. I and anyone watching this chat will see it.",
      }),
    ]);

    expect(result?.role).toBe("user");
    expect(messageText(result!)).toBe(
      "Use teammate to reply to me. I and anyone watching this chat will see it.",
    );
    expect(messageText(result!)).not.toContain("[System message]");
    expect(messageText(result!)).not.toContain("[system]");
    expect(result).toHaveProperty(SYSTEM_ENTRY_WIRE_STAMP, true);
    expect(result).toHaveProperty(TEAM_CHAT_GUIDANCE_WIRE_STAMP, true);
  });

  it("omits the duplicate voice-interruption entry from model context", () => {
    const callerTurn = {
      role: "user",
      content:
        '[[e:voice-interrupt]] The user interrupted while you were saying: "One moment."\n\nPlease continue.',
      timestamp: 2,
    } as AgentMessage;
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: 'Caller interrupted the assistant while it was saying: "One moment."',
        data: { source: "voice", event: "interrupted" },
      }),
      callerTurn,
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(callerTurn);
    expect(messageText(result[0]!)).toContain("[[e:voice-interrupt]]");
    expect(messageText(result[0]!)).not.toContain(SYSTEM_MESSAGE_MODEL_PREFIX);
  });

  it("converts legacy assistant-role system entries into user context", () => {
    const [result] = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({ text: "[Response interrupted by user]", role: "assistant" }),
      ]),
    );

    expect(result?.role).toBe("user");
    expect(result).not.toHaveProperty("api");
    expect(messageText(result!)).toContain("[Response interrupted by user]");
  });

  it("rolls up only keys that opt into a model context limit", () => {
    const ordinary = { role: "user", content: "operator message", timestamp: 2 } as AgentMessage;

    const result = finalizeSystemMessagesForModel([
      systemMessage({ text: "Old configured state", rollupKey: "custom:state" }),
      systemMessage({ text: "Old audit event", rollupKey: "custom:audit" }),
      systemMessage({ text: "Unkeyed notice" }),
      ordinary,
      systemMessage({
        text: "Latest configured state",
        rollupKey: "custom:state",
        modelContextLimit: 1,
      }),
      systemMessage({ text: "Latest audit event", rollupKey: "custom:audit" }),
    ]);
    const texts = result.map(messageText);

    expect(result).toHaveLength(5);
    expect(texts.some((text) => text.includes("Old configured state"))).toBe(false);
    expect(texts.some((text) => text.includes("Old audit event"))).toBe(true);
    expect(texts.some((text) => text.includes("Latest audit event"))).toBe(true);
    expect(texts.some((text) => text.includes("Unkeyed notice"))).toBe(true);
    expect(texts.some((text) => text.includes("Latest configured state"))).toBe(true);
    expect(result[2]).toBe(ordinary);
  });

  it("rolls legacy start/end keys into one latest live-voice state", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({ text: "Old Speak-back state", rollupKey: "mode:speak-back" }),
      systemMessage({ text: "Old voice start", rollupKey: "voice:call-started" }),
      systemMessage({ text: "Old voice end", rollupKey: "voice:call-ended" }),
      systemMessage({ text: "Latest Speak-back state", rollupKey: "mode:speak-back" }),
      systemMessage({ text: "Latest voice start", rollupKey: "voice:call-started" }),
      systemMessage({ text: "Latest voice end", rollupKey: "voice:call-ended" }),
    ]);
    const texts = result.map(messageText);

    expect(result).toHaveLength(2);
    expect(texts.some((text) => text.includes("Old Speak-back state"))).toBe(false);
    expect(texts.some((text) => text.includes("Old voice start"))).toBe(false);
    expect(texts.some((text) => text.includes("Old voice end"))).toBe(false);
    expect(texts[0]).toContain("Latest Speak-back state");
    expect(texts.some((text) => text.includes("Latest voice start"))).toBe(false);
    expect(texts[1]).toContain("Latest voice end");
  });

  it("removes the hidden assistant paired with a superseded voice start", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: "Superseded voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Superseded hidden prime reply"),
      systemMessage({
        text: "Current voice end",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(messageText(result[0]!)).toContain("Current voice end");
    expect(result.some((message) => messageText(message).includes("Superseded"))).toBe(false);
  });

  it("retains the hidden assistant paired with the current voice start", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: "Superseded voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Superseded hidden prime reply"),
      systemMessage({
        text: "Current voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Current hidden prime reply"),
    ]);

    expect(result).toHaveLength(2);
    expect(messageText(result[0]!)).toContain("Current voice start");
    expect(messageText(result[1]!)).toBe("Current hidden prime reply");
    expect(result[1]).not.toHaveProperty("openclawDisplay");
  });

  it("explains the first surviving message after history limiting", () => {
    const prepared = prepareSystemMessagesForModel([
      systemMessage({ text: "Old notice" }),
      systemMessage({ text: "Surviving notice" }),
    ]);
    const result = finalizeSystemMessagesForModel(prepared.slice(1));

    expect(messageText(result[0]!)).toBe(
      `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\nSurviving notice`,
    );
  });

  it("repeats the explanation after each compaction boundary", () => {
    const compaction = {
      role: "compactionSummary",
      summary: "Earlier context",
      tokensBefore: 100,
      timestamp: 3,
    } as unknown as AgentMessage;
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({ text: "Before compaction" }),
        systemMessage({ text: "Still before compaction" }),
        compaction,
        systemMessage({ text: "After compaction" }),
        systemMessage({ text: "Still after compaction" }),
      ]),
    );
    const texts = result.filter((message) => message.role === "user").map(messageText);

    expect(texts.filter((text) => text.includes(SYSTEM_MESSAGE_MODEL_EXPLANATION))).toHaveLength(2);
    expect(texts[0]).toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[1]).not.toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[2]).toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[3]).not.toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
  });

  it("does not reinterpret operator text that resembles the label", () => {
    const message = {
      role: "user",
      content: `${SYSTEM_MESSAGE_MODEL_PREFIX} ordinary operator text`,
      timestamp: 1,
    } as AgentMessage;

    expect(finalizeSystemMessagesForModel([message])).toEqual([message]);
  });
});
