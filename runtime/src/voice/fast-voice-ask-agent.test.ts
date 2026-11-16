import { describe, expect, it, vi } from "vitest";
import { SYSTEM_ENTRY_TYPE_VALUES, systemEntryMemoryPolicy } from "../sessions/system-entry.js";
import {
  type AskAgentDeps,
  askAgentFromVoice,
  buildVoiceRequestEntry,
  MAX_REQUESTS_IN_HAND,
  readAnswerAfterRequest,
} from "./fast-voice-ask-agent.js";
import type { VoiceSessionRecord } from "./sessions.js";

/**
 * `ask_agent` on a Fast voice call: the request is a typed `voice-request`
 * turn of the agent in the call's chat, the voice hears the agent's own last
 * words after it (never a line the voice model spoke), and a call's requests
 * run one at a time.
 */

const call = {
  agentId: "ada",
  callId: "call-1",
  instanceId: "attempt-1",
  sessionKey: "agent:ada:voice:call-1",
  realtimeMode: true,
  realtimeProvider: "openai",
  realtimeModel: "gpt-realtime",
} as VoiceSessionRecord;

const REQUEST_ID = "voice-request:call-1:attempt-1:tc-1";

function requestRow(requestId = REQUEST_ID) {
  return { role: "user", playerOneSystem: { type: "voice-request", data: { requestId } }, content: "…" };
}
function assistantRow(text: string, extra: Record<string, unknown> = {}) {
  return { role: "assistant", content: [{ type: "text", text }], ...extra };
}
const voiceLine = (text: string) =>
  assistantRow(text, { remoteLiveVoice: { speaker: "voice-model", provider: "openai" } });

describe("the agent's answer to a voice request", () => {
  it("is its last words after the request's entry, skipping the voice model's own lines", () => {
    const messages = [
      assistantRow("An older answer."),
      requestRow(),
      assistantRow("Looking now."),
      assistantRow("The 3pm slot is booked."),
      voiceLine("Still with you."),
    ];
    expect(readAnswerAfterRequest(messages, REQUEST_ID)).toBe("The 3pm slot is booked.");
  });

  it("is nothing when the entry is not there or the agent said nothing after it", () => {
    expect(readAnswerAfterRequest([assistantRow("Unrelated.")], REQUEST_ID)).toBeUndefined();
    expect(
      readAnswerAfterRequest([assistantRow("Before."), requestRow(), voiceLine("Hm.")], REQUEST_ID),
    ).toBeUndefined();
  });

  it("is found in the reader's shape as well as the stored one", () => {
    const surfaced = {
      role: "user",
      __playerOne: { system: { type: "voice-request", data: { requestId: REQUEST_ID } } },
    };
    expect(readAnswerAfterRequest([surfaced, assistantRow("Done.")], REQUEST_ID)).toBe("Done.");
  });
});

describe("a voice request's entry", () => {
  it("carries the request, the call's attempt and an idempotency key unique to the tool call", () => {
    const entry = buildVoiceRequestEntry(call, REQUEST_ID, "Book the 3pm slot");
    expect(entry).toMatchObject({
      type: "voice-request",
      idempotencyKey: REQUEST_ID,
      data: { requestId: REQUEST_ID, callId: "call-1", instanceId: "attempt-1", request: "Book the 3pm slot" },
    });
    expect(entry.text).toContain('"Book the 3pm slot"');
  });
});

function fakeSubagent(options: { status?: "ok" | "error" | "timeout"; answer?: string; gate?: Promise<void> } = {}) {
  const runs: string[] = [];
  return {
    runs,
    run: vi.fn(async (params: { idempotencyKey?: string }) => {
      runs.push(params.idempotencyKey ?? "");
      return { runId: `run-${runs.length}` };
    }),
    waitForRun: vi.fn(async () => {
      await options.gate;
      return { status: options.status ?? "ok" };
    }),
    getSessionMessages: vi.fn(async () => ({
      messages: options.answer === undefined ? [] : [requestRow(runs.at(-1)), assistantRow(options.answer)],
    })),
  };
}

function deps(subagent: ReturnType<typeof fakeSubagent>, overrides: Partial<AskAgentDeps> = {}): AskAgentDeps {
  return {
    subagent: subagent as unknown as AskAgentDeps["subagent"],
    getVoiceSession: vi.fn(() => call) as unknown as AskAgentDeps["getVoiceSession"],
    isHostedChat: vi.fn(async () => false),
    ...overrides,
  };
}

describe("asking the agent from a Fast voice call", () => {
  it("runs the request as a turn in the call's chat, shown like any other, and answers with the agent's words", async () => {
    const subagent = fakeSubagent({ answer: "The 3pm slot is booked." });
    const answer = await askAgentFromVoice({ call, toolCallId: "tc-1", request: "Book the 3pm slot" }, deps(subagent));
    expect(subagent.run).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: call.sessionKey,
        deliver: false,
        idempotencyKey: REQUEST_ID,
        inputSystemEntry: expect.objectContaining({ type: "voice-request" }),
      }),
    );
    expect(subagent.run.mock.calls[0][0]).not.toHaveProperty("suppressAssistantDisplay");
    // The request rides only in the typed entry: the run's message is never read as a chat command.
    expect((subagent.run.mock.calls[0][0] as { message: string }).message).not.toContain("Book the 3pm slot");
    expect(answer.outcome).toBe("answered");
    expect(answer.output).toContain("The 3pm slot is booked.");
  });

  it("tells the voice to carry on when the agent is still working, and when the turn failed or said nothing", async () => {
    const still = await askAgentFromVoice(
      { call, toolCallId: "tc-2", request: "x" },
      deps(fakeSubagent({ status: "timeout" })),
    );
    const failed = await askAgentFromVoice(
      { call, toolCallId: "tc-3", request: "x" },
      deps(fakeSubagent({ status: "error" })),
    );
    const silent = await askAgentFromVoice({ call, toolCallId: "tc-4", request: "x" }, deps(fakeSubagent()));
    expect([still.outcome, failed.outcome, silent.outcome]).toEqual(["still_working", "failed", "no_answer"]);
  });

  it("runs a call's second request only after the first has its answer", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const subagent = fakeSubagent({ answer: "ok", gate });
    const first = askAgentFromVoice({ call, toolCallId: "tc-5", request: "first" }, deps(subagent));
    const second = askAgentFromVoice({ call, toolCallId: "tc-6", request: "second" }, deps(subagent));
    await new Promise((resolve) => setImmediate(resolve));
    expect(subagent.run).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(subagent.runs).toEqual(["voice-request:call-1:attempt-1:tc-5", "voice-request:call-1:attempt-1:tc-6"]);
  });

  it("does not run a request whose call ended while it waited, nor one on a chat another installation started", async () => {
    const subagent = fakeSubagent({ answer: "ok" });
    const ended = await askAgentFromVoice(
      { call, toolCallId: "tc-7", request: "x" },
      deps(subagent, { getVoiceSession: vi.fn(() => undefined) as unknown as AskAgentDeps["getVoiceSession"] }),
    );
    const newerAttempt = await askAgentFromVoice(
      { call, toolCallId: "tc-8", request: "x" },
      deps(subagent, {
        getVoiceSession: vi.fn(() => ({
          ...call,
          instanceId: "attempt-2",
        })) as unknown as AskAgentDeps["getVoiceSession"],
      }),
    );
    const hosted = await askAgentFromVoice(
      { call, toolCallId: "tc-9", request: "x" },
      deps(subagent, { isHostedChat: vi.fn(async () => true) }),
    );
    expect([ended.outcome, newerAttempt.outcome, hosted.outcome]).toEqual(["call_ended", "call_ended", "failed"]);
    expect(subagent.run).not.toHaveBeenCalled();
  });

  it("holds at most a few requests from one call at once and turns the next away", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const subagent = fakeSubagent({ answer: "ok", gate });
    const held = Array.from({ length: MAX_REQUESTS_IN_HAND }, (_, i) =>
      askAgentFromVoice({ call, toolCallId: `cap-${i}`, request: "x" }, deps(subagent)),
    );
    const turnedAway = await askAgentFromVoice({ call, toolCallId: "cap-extra", request: "x" }, deps(subagent));
    expect(turnedAway.outcome).toBe("busy");
    release();
    await Promise.all(held);
    const after = await askAgentFromVoice({ call, toolCallId: "cap-after", request: "x" }, deps(subagent));
    expect(after.outcome).toBe("answered");
  });
});

describe("the voice-request entry type", () => {
  it("is in the catalogue and kept in memory", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("voice-request");
    expect(systemEntryMemoryPolicy("voice-request")).toBe("keep");
  });
});
