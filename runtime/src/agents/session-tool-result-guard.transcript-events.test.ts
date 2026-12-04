import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

const listeners: Array<() => void> = [];
const cleanupPaths: string[] = [];

afterEach(() => {
  while (listeners.length > 0) {
    listeners.pop()?.();
  }
  while (cleanupPaths.length > 0) {
    fs.rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
  }
});

describe("guardSessionManager transcript updates", () => {
  it("includes the session key when broadcasting appended non-tool-result messages", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const sm = SessionManager.inMemory();
    const sessionFile = "/tmp/player-one-session-message-events.jsonl";
    Object.assign(sm, {
      getSessionFile: () => sessionFile,
    });

    const guarded = guardSessionManager(sm, {
      agentId: "main",
      sessionKey: "agent:main:worker",
    });
    const appendMessage = guarded.appendMessage.bind(guarded) as unknown as (message: AgentMessage) => void;

    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hello from subagent" }],
      timestamp: Date.now(),
    } as AgentMessage);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      sessionFile,
      sessionKey: "agent:main:worker",
      message: {
        role: "assistant",
      },
    });
    expect(updates[0]).not.toHaveProperty("messageSeq");
  });

  it("persists hidden assistant metadata without broadcasting a transcript row", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const sm = SessionManager.inMemory();
    Object.assign(sm, {
      getSessionFile: () => "/tmp/player-one-hidden-internal-turn.jsonl",
    });
    const guarded = guardSessionManager(sm, {
      agentId: "main",
      sessionKey: "agent:main:main",
      suppressAssistantDisplay: true,
    });
    const appendMessage = guarded.appendMessage.bind(guarded) as unknown as (message: AgentMessage) => void;

    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Ready." }],
      timestamp: Date.now(),
    } as AgentMessage);

    expect(updates).toEqual([]);
    expect(guarded.getEntries().at(-1)).toMatchObject({
      type: "message",
      message: {
        role: "assistant",
        playerOneDisplay: {
          hidden: true,
          reason: "internal-system-entry-turn",
        },
      },
    });
  });

  it("omits closing assistant text from JSONL when omitAssistantTextPersistence is set", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-pre-compact-omit-"));
    cleanupPaths.push(dir);
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "seed", timestamp: 1 });
    const sessionFile = sm.getSessionFile();
    if (!sessionFile) {
      throw new Error("expected persisted session file");
    }

    const guarded = guardSessionManager(sm, {
      agentId: "main",
      sessionKey: "agent:main:main",
      suppressAssistantDisplay: true,
      omitAssistantTextPersistence: true,
    });
    const appendMessage = guarded.appendMessage.bind(guarded) as unknown as (message: AgentMessage) => unknown;

    // Assistant turn with toolCall + prose text: keeps toolCall & thinking, strips text block.
    appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "checking pins" },
        { type: "text", text: "Let me confirm the pin first." },
        {
          type: "toolCall",
          id: "call-1",
          name: "oc_subagents",
          arguments: { action: "compact", confirmedPins: ["p1"] },
        },
      ],
      stopReason: "toolUse",
      timestamp: 2,
    } as AgentMessage);

    appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "oc_subagents",
      content: [{ type: "text", text: '{"accepted":true}' }],
      isError: false,
      timestamp: 3,
    } as AgentMessage);

    // Closing assistant prose with no tool calls: omitted from JSONL completely.
    const closingResult = appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Compaction is queued. The journal had no entries, and I confirmed the pin." }],
      stopReason: "stop",
      timestamp: 4,
    } as AgentMessage);

    expect(closingResult).toBeUndefined();
    expect(updates).toEqual([]);

    const reopened = SessionManager.open(sessionFile);
    const persistedMessages = reopened
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as unknown as Record<string, unknown>);
    const assistantRows = persistedMessages.filter((msg) => msg.role === "assistant");
    expect(assistantRows).toHaveLength(1);
    expect(assistantRows[0]).toMatchObject({
      role: "assistant",
      playerOneDisplay: {
        hidden: true,
        reason: "internal-system-entry-turn",
      },
      content: [
        { type: "thinking", thinking: "checking pins" },
        { type: "toolCall", id: "call-1", name: "oc_subagents" },
      ],
    });
    const rawJsonl = fs.readFileSync(sessionFile, "utf8");
    expect(rawJsonl).not.toContain("Compaction is queued.");
    expect(rawJsonl).not.toContain("Let me confirm the pin first.");
    expect(persistedMessages.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "call-1",
    });
  });

  it("omits messageSeq after an external message creates a transcript gap", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-seq-gap-"));
    cleanupPaths.push(dir);
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "seed", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "seeded" }],
      api: "openai-responses",
      provider: "player-one",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    const sessionFile = sm.getSessionFile();
    if (!sessionFile) {
      throw new Error("persisted SessionManager did not create a session file");
    }

    const guarded = guardSessionManager(sm, {
      agentId: "main",
      sessionKey: "agent:main:worker",
    });
    const appendMessage = guarded.appendMessage.bind(guarded) as unknown as (message: AgentMessage) => void;

    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "before gap" }],
      timestamp: 3,
    } as AgentMessage);
    expect(updates[0]).toMatchObject({ messageSeq: 3 });

    fs.appendFileSync(
      sessionFile,
      `${JSON.stringify({
        type: "message",
        id: "external-message",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "external", timestamp: 4 },
      })}\n`,
      "utf8",
    );

    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "after gap" }],
      timestamp: 5,
    } as AgentMessage);

    expect(updates).toHaveLength(2);
    expect(updates[1]).not.toHaveProperty("messageSeq");
  });

  it("broadcasts the durable clean projection for a displayed mid-turn custom message", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-mid-turn-push-"));
    cleanupPaths.push(dir);
    const raw = SessionManager.create(dir, dir);
    raw.appendMessage({ role: "user", content: "initial turn", timestamp: 1 });
    const sm = guardSessionManager(raw, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    const messageId = sm.appendCustomMessageEntry(
      "player-one.mid_turn_message",
      "private model-facing envelope",
      false,
      {
        source: "user",
        displayText: "clean user text",
      },
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      sessionKey: "agent:main:main",
      messageId,
      message: {
        role: "user",
        content: "clean user text",
      },
    });
    expect(JSON.stringify(updates[0])).not.toContain("private model-facing envelope");
  });

  it("broadcasts typed provenance and team-chat metadata for a mid-turn projection", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-mid-turn-team-chat-push-"));
    cleanupPaths.push(dir);
    const raw = SessionManager.create(dir, dir);
    raw.appendMessage({ role: "user", content: "initial turn", timestamp: 1 });
    const sm = guardSessionManager(raw, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    sm.appendCustomMessageEntry(
      "player-one.mid_turn_message",
      '[Team chat: message from agent "general", not the operator]',
      false,
      {
        source: "user",
        displayText: "The teammate replied.",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:general:worker",
          sourceTool: "oc_agent_chat",
        },
        teamChat: {
          threadId: "thread-1",
          fromAgentId: "general",
          fromSessionKey: "agent:general:worker",
          toAgentId: "main",
          toSessionKey: "agent:main:main",
          deliveryMode: "wake",
          direction: "incoming",
          runId: "target-run-1",
        },
      },
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]?.message).toMatchObject({
      role: "user",
      content: "The teammate replied.",
      provenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:general:worker",
        sourceTool: "oc_agent_chat",
      },
      teamChat: {
        direction: "incoming",
        runId: "target-run-1",
      },
    });
    expect(JSON.stringify(updates[0])).not.toContain("[Team chat:");
  });

  it("broadcasts exact sequences after a new disk session performs its initial flush", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-initial-flush-seq-"));
    cleanupPaths.push(dir);
    const raw = SessionManager.create(dir, dir);
    raw.appendMessage({ role: "user", content: "initial turn", timestamp: 1 });
    const sm = guardSessionManager(raw, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "initial reply" }],
      api: "openai-responses",
      provider: "player-one",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    const messageId = sm.appendCustomMessageEntry(
      "player-one.mid_turn_message",
      "private model-facing envelope",
      false,
      {
        source: "user",
        displayText: "sequenced user text",
      },
    );

    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ messageSeq: 2 });
    expect(updates[1]).toMatchObject({
      messageId,
      messageSeq: 3,
      message: { role: "user", content: "sequenced user text" },
    });
  });

  it("does not broadcast hidden runtime custom messages as chat rows", () => {
    const updates: SessionTranscriptUpdate[] = [];
    listeners.push(onSessionTranscriptUpdate((update) => updates.push(update)));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-hidden-custom-push-"));
    cleanupPaths.push(dir);
    const raw = SessionManager.create(dir, dir);
    raw.appendMessage({ role: "user", content: "initial turn", timestamp: 1 });
    const sm = guardSessionManager(raw, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    sm.appendCustomMessageEntry("player-one.mid_turn_message", "runtime-only event", false, {
      source: "runtime",
    });

    expect(updates).toEqual([]);
  });
});
