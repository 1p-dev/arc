import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as runTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../steering-pending.js";
import { __testing as gatewayTesting, transcriptHasSessionInputDelivery } from "./gateway.js";
import { SessionInputPersistenceRepairError } from "./service.js";
import type { QueuedSessionInput } from "./types.js";

const tempDirs: string[] = [];
type AppendGuidance = NonNullable<
  Parameters<typeof gatewayTesting.hasOrRepairPersistedSessionInput>[0]["appendGuidance"]
>;

function writeTranscript(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-transcript-"));
  tempDirs.push(dir);
  const transcript = path.join(dir, "session.jsonl");
  fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return transcript;
}

function queuedTeamChatInput(params?: { idempotencyKey?: string; replyGuidance?: boolean }): QueuedSessionInput {
  const idempotencyKey = params?.idempotencyKey ?? "reply-1";
  return {
    deliveryId: `delivery:${idempotencyKey}`,
    sessionKey: "agent:main:main",
    idempotencyKey,
    inputKind: "user",
    payload: {
      version: 1,
      input: {
        kind: "user",
        text: "Finished answer",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:researcher:worker",
          sourceTool: "teammate",
          // As a real teammate send stamps it: the sending turn's origin (`turnProvenanceStamp`).
          origin: "operator",
        },
        teamChat: {
          record: {
            threadId: "thread-1",
            fromAgentId: "researcher",
            fromSessionKey: "agent:researcher:worker",
            toAgentId: "main",
            toSessionKey: "agent:main:main",
            deliveryMode: "wake",
            direction: "incoming",
            ...(params?.replyGuidance !== undefined ? { replyGuidance: params.replyGuidance } : {}),
          },
        },
      },
    },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  runTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  vi.restoreAllMocks();
});

describe("session input active-run routing", () => {
  it("steers inter-session input with agent attribution and persists its provenance", () => {
    const steerCustom = vi.fn((message) => ({ role: "custom", ...message }));
    const steerMessage = vi.fn((message) => message);
    setActiveEmbeddedRun("target-session", {
      queueMessage: async () => {},
      steerCustom,
      steerMessage,
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
    });
    const onDrained = vi.fn();
    const onLost = vi.fn();
    const item: QueuedSessionInput = {
      deliveryId: "delivery-1",
      sessionKey: "agent:main:main",
      idempotencyKey: "reply-1",
      inputKind: "user",
      payload: {
        version: 1,
        input: {
          kind: "user",
          text: "Finished answer",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:researcher:worker",
            sourceTool: "teammate",
            origin: "operator",
          },
          teamChat: {
            record: {
              threadId: "thread-1",
              fromAgentId: "researcher",
              fromSessionKey: "agent:researcher:worker",
              toAgentId: "main",
              toSessionKey: "agent:main:main",
              deliveryMode: "wake",
              direction: "incoming",
            },
          },
        },
      },
      attempts: 0,
      availableAt: 0,
      createdAt: 0,
      updatedAt: 0,
    };

    expect(
      gatewayTesting.steerQueuedSessionInputIntoActiveRun({
        sessionId: "target-session",
        sessionKey: "agent:main:main",
        item,
        callbacks: { onDrained, onLost },
      }),
    ).toBe(true);

    expect(steerCustom).toHaveBeenCalledOnce();
    expect(steerMessage).toHaveBeenCalledOnce();
    const message = steerCustom.mock.calls[0]?.[0];
    expect(message).toMatchObject({
      customType: "player-one.mid_turn_message",
      display: false,
      details: {
        source: "inter_session",
        displayText: "Finished answer",
        clientMessageId: "reply-1",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:researcher:worker",
          sourceTool: "teammate",
          // As a real teammate send stamps it: the sending turn's origin (`turnProvenanceStamp`).
          origin: "operator",
        },
        teamChat: {
          fromAgentId: "researcher",
          direction: "incoming",
        },
      },
    });
    expect(message.content).toContain('[Mid-turn message from agent "researcher"');
    expect(message.content).not.toContain('teammate(action="send"');
    expect(message.content).not.toContain("the user sent this");

    const guidance = steerMessage.mock.calls[0]?.[0];
    expect(guidance).toMatchObject({
      role: "user",
      idempotencyKey: "reply-1:team-chat-guidance",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "team-chat-guidance" },
    });
    expect(guidance.content).toContain(
      'teammate(action="send", sessionKey="agent:researcher:worker", message="<reply>")',
    );

    const persistedRef = steerMessage.mock.results[0]?.value as object;
    expect(notifyMidTurnSteerDrained(persistedRef)).toBe(true);
    expect(onDrained).toHaveBeenCalledOnce();
    expect(onLost).not.toHaveBeenCalled();
  });
});

describe("session input transcript identity", () => {
  it("recognises system, direct user and active-steer delivery identities", () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "system", idempotencyKey: "system-1" } },
      { message: { role: "user", content: "user", clientMessageId: "user-1" } },
      {
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        details: { displayText: "steered", clientMessageId: "steer-1" },
      },
    ]);

    expect(transcriptHasSessionInputDelivery(transcript, "system-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "user-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "steer-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "missing")).toBe(false);
  });

  it("only scans the bounded recent tail of a large transcript", () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "old", clientMessageId: "old-delivery" } },
      { message: { role: "user", content: "x".repeat(1024 * 1024 + 128) } },
      { message: { role: "user", content: "recent", clientMessageId: "recent-delivery" } },
    ]);

    expect(transcriptHasSessionInputDelivery(transcript, "old-delivery")).toBe(false);
    expect(transcriptHasSessionInputDelivery(transcript, "recent-delivery")).toBe(true);
  });

  it("repairs missing guidance without replaying the visible teammate message", async () => {
    const transcript = writeTranscript([
      {
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        details: { displayText: "Finished answer", clientMessageId: "reply-1" },
      },
    ]);
    const appendGuidance = vi.fn<AppendGuidance>(async (params) => {
      fs.appendFileSync(
        transcript,
        `${JSON.stringify({
          message: {
            role: "user",
            content: params.text,
            idempotencyKey: params.idempotencyKey,
            playerOneSystem: { type: params.type },
          },
        })}\n`,
      );
      return { ok: true };
    });

    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: queuedTeamChatInput(),
        transcriptPath: transcript,
        appendGuidance,
      }),
    ).resolves.toBe(true);

    expect(appendGuidance).toHaveBeenCalledOnce();
    expect(appendGuidance).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        type: "team-chat-guidance",
        idempotencyKey: "reply-1:team-chat-guidance",
        rollupKey: "team-chat-guidance:thread-1",
        modelContextLimit: 1,
      }),
    );
    const contents = fs.readFileSync(transcript, "utf8");
    expect(contents.match(/"clientMessageId":"reply-1"/g)).toHaveLength(1);
    expect(transcriptHasSessionInputDelivery(transcript, "reply-1:team-chat-guidance")).toBe(true);
  });

  it("accepts a complete guided pair without appending another entry", async () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "visible", clientMessageId: "reply-2" } },
      {
        message: {
          role: "user",
          content: "guidance",
          idempotencyKey: "reply-2:team-chat-guidance",
        },
      },
    ]);
    const appendGuidance = vi.fn<AppendGuidance>(async () => ({ ok: true }));

    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: queuedTeamChatInput({ idempotencyKey: "reply-2" }),
        transcriptPath: transcript,
        appendGuidance,
      }),
    ).resolves.toBe(true);
    expect(appendGuidance).not.toHaveBeenCalled();
  });

  it("classifies a failed guidance-only repair for bounded retry", async () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "visible", clientMessageId: "reply-repair-failed" } },
    ]);
    const appendGuidance = vi.fn<AppendGuidance>(async () => ({
      ok: false,
      error: "transcript append failed",
    }));

    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: queuedTeamChatInput({ idempotencyKey: "reply-repair-failed" }),
        transcriptPath: transcript,
        appendGuidance,
      }),
    ).rejects.toBeInstanceOf(SessionInputPersistenceRepairError);
    expect(appendGuidance).toHaveBeenCalledOnce();
  });

  it("repairs the route entry for a cadence-suppressed delivery, and skips it for non-team-chat", async () => {
    const transcript = writeTranscript([{ message: { role: "user", content: "visible", clientMessageId: "reply-3" } }]);
    const appendGuidance = vi.fn<AppendGuidance>(async () => ({ ok: true }));

    // Suppressing the etiquette no longer drops the entry, so recovery has to
    // restore it: the route is what tells a woken worker where to reply.
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: queuedTeamChatInput({ idempotencyKey: "reply-3", replyGuidance: false }),
        transcriptPath: transcript,
        appendGuidance,
      }),
    ).resolves.toBe(true);
    expect(appendGuidance).toHaveBeenCalledOnce();
    appendGuidance.mockClear();

    const ordinary = queuedTeamChatInput({ idempotencyKey: "reply-3" });
    if (ordinary.payload.input.kind === "user") {
      delete ordinary.payload.input.teamChat;
    }
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: ordinary,
        transcriptPath: transcript,
        appendGuidance,
      }),
    ).resolves.toBe(true);
    expect(appendGuidance).not.toHaveBeenCalled();
  });
});
