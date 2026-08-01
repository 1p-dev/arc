import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as runTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../steering-pending.js";
import { __testing as gatewayTesting, transcriptHasSessionInputDelivery } from "./gateway.js";
import type { QueuedSessionInput } from "./types.js";

const tempDirs: string[] = [];

function writeTranscript(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-transcript-"));
  tempDirs.push(dir);
  const transcript = path.join(dir, "session.jsonl");
  fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return transcript;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  runTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  vi.restoreAllMocks();
});

describe("session input active-run routing", () => {
  it("steers inter-session input with agent attribution and persists its provenance", () => {
    const steerCustom = vi.fn((message) => ({ role: "custom", ...message }));
    setActiveEmbeddedRun("target-session", {
      queueMessage: async () => {},
      steerCustom,
      steerMessage: (message) => message,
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
        item,
        callbacks: { onDrained, onLost },
      }),
    ).toBe(true);

    expect(steerCustom).toHaveBeenCalledTimes(2);
    const context = steerCustom.mock.calls[0]?.[0];
    expect(context).toMatchObject({
      customType: "openclaw.inbound_context",
      display: false,
      details: { source: "request_context" },
    });
    expect(context.content).toContain(
      'teammate(action="send", sessionKey="agent:researcher:worker", message="<reply>")',
    );

    const message = steerCustom.mock.calls[1]?.[0];
    expect(message).toMatchObject({
      customType: "openclaw.mid_turn_message",
      display: false,
      details: {
        source: "inter_session",
        displayText: "Finished answer",
        clientMessageId: "reply-1",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:researcher:worker",
          sourceTool: "teammate",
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

    const persistedRef = steerCustom.mock.results[1]?.value as object;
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
        customType: "openclaw.mid_turn_message",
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
});
