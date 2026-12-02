import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import {
  SESSION_LAST_TURN_LIMIT,
  readSessionLastTurn,
  recordSessionLastTurn,
  resetSessionLastTurnsForTests,
  toSessionLastTurn,
} from "./session-last-turn.js";

/**
 * A run that only compacts repeats the session's last turn, so it keeps what
 * shaped that turn's request and nothing of one message or one delivery
 * (run/compact-only.ts). What it keeps is plain data, so the session's stored
 * record can carry it across a restart (session-compaction-strategies 4.1).
 */

const SESSION_KEY = "agent:main:aa:chat";

function turnParams(overrides: Partial<RunEmbeddedPiAgentParams> = {}): RunEmbeddedPiAgentParams {
  return {
    sessionId: "session-1",
    sessionKey: SESSION_KEY,
    agentId: "main",
    messageChannel: "webchat",
    origin: { provider: "webchat" },
    senderIsOwner: true,
    ownerAuthoritySource: "connection",
    inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
    sessionFile: "/tmp/session-1.jsonl",
    workspaceDir: "/tmp/workspace",
    config: { agents: {} },
    skillsSnapshot: { prompt: "skills", skills: [{ name: "notes" }] },
    provider: "anthropic",
    model: "claude-test",
    authProfileId: "anthropic:work",
    thinkLevel: "medium",
    extraSystemPrompt: "## Inbound Context",
    streamParams: { temperature: 0.2 },
    prompt: "the person's message",
    images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
    inboundSystemContext: "time: now",
    clientMessageId: "client-1",
    timeoutMs: 60_000,
    runId: "run-1",
    abortSignal: new AbortController().signal,
    onBlockReply: vi.fn(),
    onPartialReply: vi.fn(),
    onToolResult: vi.fn(),
    onAgentEvent: vi.fn(),
    hasRepliedRef: { value: false },
    fallbackTransition: undefined,
    ...overrides,
  };
}

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("the session's last turn", () => {
  it("keeps what shapes the request and drops the input, the delivery and the configuration", () => {
    const shape = toSessionLastTurn(turnParams()) as Record<string, unknown>;

    expect(shape).toMatchObject({
      sessionId: "session-1",
      sessionKey: SESSION_KEY,
      messageChannel: "webchat",
      senderIsOwner: true,
      provider: "anthropic",
      model: "claude-test",
      authProfileId: "anthropic:work",
      thinkLevel: "medium",
      extraSystemPrompt: "## Inbound Context",
      streamParams: { temperature: 0.2 },
    });
    for (const dropped of [
      "prompt",
      "images",
      "inboundSystemContext",
      "clientMessageId",
      "timeoutMs",
      "runId",
      "abortSignal",
      "onBlockReply",
      "onPartialReply",
      "onToolResult",
      "onAgentEvent",
      "hasRepliedRef",
      "config",
    ]) {
      expect(shape, dropped).not.toHaveProperty(dropped);
    }
  });

  it("is plain data, so the session's stored record can carry it", () => {
    const shape = toSessionLastTurn(turnParams());
    expect(JSON.parse(JSON.stringify(shape))).toEqual(shape);
  });

  it("is the newest turn recorded under any of the session's keys", () => {
    recordSessionLastTurn(turnParams({ model: "older" }));
    recordSessionLastTurn(turnParams({ sessionKey: "agent:main:aa:CHAT", model: "newer" }));

    expect(readSessionLastTurn([SESSION_KEY, "agent:main:aa:CHAT"])?.model).toBe("newer");
    expect(readSessionLastTurn([SESSION_KEY])?.model).toBe("older");
    expect(readSessionLastTurn(["agent:main:aa:other"])).toBeUndefined();
  });

  it("is not taken from a prompt dry run, a run that only compacts, an account probe or a run with no session key", () => {
    recordSessionLastTurn(turnParams({ promptDryRun: true }));
    recordSessionLastTurn(turnParams({ compactOnly: { operationId: "cmp-1", requestSource: "user" } }));
    recordSessionLastTurn(turnParams({ authProfileProbe: true }));
    recordSessionLastTurn(
      turnParams({
        inputSystemEntry: {
          type: "pre-compaction-check",
          text: "Run pre-compaction pinned saves.",
          idempotencyKey: "pre-compaction-check:cmp-1",
        },
      }),
    );
    recordSessionLastTurn(turnParams({ sessionKey: undefined }));

    expect(readSessionLastTurn([SESSION_KEY])).toBeUndefined();
  });

  it("is not taken from a heartbeat's turn, so the operator's turn stays the one repeated", () => {
    recordSessionLastTurn(turnParams({ trigger: "user", model: "operator-model" }));
    recordSessionLastTurn(
      turnParams({ trigger: "heartbeat", model: "heartbeat-model", bootstrapContextRunKind: "heartbeat" }),
    );

    expect(readSessionLastTurn([SESSION_KEY])?.model).toBe("operator-model");
  });

  it("keeps a bounded number of sessions, dropping the oldest first", () => {
    for (let index = 0; index <= SESSION_LAST_TURN_LIMIT; index += 1) {
      recordSessionLastTurn(turnParams({ sessionKey: `agent:main:aa:chat-${index}` }));
    }

    expect(readSessionLastTurn(["agent:main:aa:chat-0"])).toBeUndefined();
    expect(readSessionLastTurn([`agent:main:aa:chat-${SESSION_LAST_TURN_LIMIT}`])).toBeDefined();
  });
});
