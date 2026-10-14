/**
 * Remote live voice (Fast voice): the model's copy of a call the agent was not
 * on. After the first calls on mai an agent read the voice model's replies as
 * its own, unmarked and undated (2026-09-24). Each saved line now carries its
 * record, and the model reads every line under a header naming the speaker,
 * after the provider that served the call, and the time it began.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { validateAnthropicTurns } from "../agents/pi-embedded-helpers/turns.js";
import {
  pinRemoteLiveVoiceSkill,
  prepareRemoteLiveVoiceMessagesForModel,
  readRemoteLiveVoiceRecord,
  REMOTE_LIVE_VOICE_SKILL,
  remoteLiveVoiceOf,
} from "./remote-live-voice.js";

const OPENAI = { provider: "openai", model: "gpt-realtime", callId: "call-1" };

function callerLine(text: string, spokenAt: string): AgentMessage {
  return {
    role: "user",
    content: text,
    timestamp: 1,
    remoteLiveVoice: { speaker: "operator", ...OPENAI, spokenAt },
  } as unknown as AgentMessage;
}

function voiceModelLine(text: string, spokenAt: string, provider = "openai"): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: 2,
    stopReason: "stop",
    api: "openai-responses",
    provider: "player-one",
    model: "gateway-injected",
    usage: { input: 0, output: 0 },
    remoteLiveVoice: { speaker: "voice-model", ...OPENAI, provider, spokenAt },
  } as unknown as AgentMessage;
}

function textOf(message: AgentMessage): string {
  const content = (message as { content: unknown }).content;
  return typeof content === "string"
    ? content
    : (content as Array<{ text?: string }>).map((block) => block.text ?? "").join("|");
}

describe("the model's copy of a remote live voice call", () => {
  it("heads the operator's lines with the time they began, and keeps them the operator's", () => {
    const [line] = prepareRemoteLiveVoiceMessagesForModel([
      callerLine("What do you know about me?", "9:17:50pm 24/Sep/2026 Europe/Malta"),
    ]);
    expect(line).toMatchObject({ role: "user" });
    expect(textOf(line)).toBe(
      "[Remote live voice · the operator · 9:17:50pm 24/Sep/2026 Europe/Malta]\nWhat do you know about me?",
    );
    expect(line).not.toHaveProperty("remoteLiveVoice");
  });

  it("gives the voice model's lines to the agent as context, named after the provider, never as its own turns", () => {
    const [line] = prepareRemoteLiveVoiceMessagesForModel([
      voiceModelLine("I know your name is Frank.", "9:17:52pm 24/Sep/2026 Europe/Malta"),
    ]);
    expect(line.role).toBe("user");
    expect(textOf(line)).toBe(
      "[Remote live voice · the OpenAI voice model, not you · 9:17:52pm 24/Sep/2026 Europe/Malta]\nI know your name is Frank.",
    );
    for (const field of ["provider", "model", "api", "usage", "stopReason", "remoteLiveVoice"]) {
      expect(line).not.toHaveProperty(field);
    }
  });

  it("takes the voice model's name from the provider stored on the line, so another provider just works", () => {
    const [mistral, unknown] = prepareRemoteLiveVoiceMessagesForModel([
      voiceModelLine("Bonjour.", "9:00:00am 1/Oct/2026 UTC", "mistral"),
      voiceModelLine("Hello.", "9:00:05am 1/Oct/2026 UTC", "acme-voice"),
    ]);
    expect(textOf(mistral)).toContain("[Remote live voice · the Mistral voice model, not you · ");
    expect(textOf(unknown)).toContain("[Remote live voice · the acme-voice voice model, not you · ");
  });

  it("leaves every other row as it is, and a history with no such line as the same array", () => {
    const chained = [
      { role: "user", content: "What is the capital of France?", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Paris." }], timestamp: 2, provider: "anthropic" },
    ] as unknown as AgentMessage[];
    expect(prepareRemoteLiveVoiceMessagesForModel(chained)).toBe(chained);
  });

  it("keeps two caller lines in a row as two headed lines, in order, through turn validation", () => {
    // The question a transcription finished late, then the caller's next line:
    // validation merges adjacent user rows and keeps only the later one's
    // fields, so each line is headed before it runs.
    const prepared = prepareRemoteLiveVoiceMessagesForModel([
      voiceModelLine("I know your name is Frank.", "9:17:52pm 24/Sep/2026 Europe/Malta"),
      callerLine("What do you know about me?", "9:17:50pm 24/Sep/2026 Europe/Malta"),
      callerLine("Okay, um, what else can you see from here?", "9:18:05pm 24/Sep/2026 Europe/Malta"),
    ]);
    const merged = validateAnthropicTurns(prepared);
    expect(merged).toHaveLength(1);
    const blocks = (merged[0] as { content: Array<{ text: string }> }).content.map((block) => block.text);
    expect(blocks).toEqual([
      "[Remote live voice · the OpenAI voice model, not you · 9:17:52pm 24/Sep/2026 Europe/Malta]\nI know your name is Frank.",
      "[Remote live voice · the operator · 9:17:50pm 24/Sep/2026 Europe/Malta]\nWhat do you know about me?",
      "[Remote live voice · the operator · 9:18:05pm 24/Sep/2026 Europe/Malta]\nOkay, um, what else can you see from here?",
    ]);
  });
});

describe("the record a line carries", () => {
  it("reads a stored record and refuses one without a speaker or provider", () => {
    expect(readRemoteLiveVoiceRecord({ speaker: "voice-model", provider: "openai", model: "gpt-realtime" })).toEqual({
      speaker: "voice-model",
      provider: "openai",
      model: "gpt-realtime",
    });
    expect(readRemoteLiveVoiceRecord({ speaker: "agent", provider: "openai" })).toBeUndefined();
    expect(readRemoteLiveVoiceRecord({ speaker: "operator" })).toBeUndefined();
    expect(readRemoteLiveVoiceRecord("openai")).toBeUndefined();
  });

  it("names the provider a call ran on only for a call on the agent's switch", () => {
    expect(
      remoteLiveVoiceOf({ realtimeMode: true, realtimeProvider: "openai", realtimeModel: "gpt-realtime" }),
    ).toEqual({ provider: "openai", model: "gpt-realtime" });
    // A Realtime model on the session says the call COULD run speech to speech.
    expect(remoteLiveVoiceOf({ realtimeProvider: "openai", realtimeModel: "gpt-realtime" })).toBeUndefined();
    expect(remoteLiveVoiceOf({ realtimeMode: true, ttsProvider: "xai" })).toEqual({ provider: "xai" });
  });
});

describe("pinning the channel skill", () => {
  it("retries while the chat has no store entry yet, and stops once it lands", async () => {
    vi.useFakeTimers();
    try {
      const load = vi
        .fn()
        .mockResolvedValueOnce("no-entry")
        .mockResolvedValueOnce("no-entry")
        .mockResolvedValue("added");
      pinRemoteLiveVoiceSkill("ada", "agent:ada:voice:call-1", { load, delayMs: 1000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(load).toHaveBeenCalledTimes(3);
      expect(load).toHaveBeenLastCalledWith("ada", "agent:ada:voice:call-1", REMOTE_LIVE_VOICE_SKILL);
    } finally {
      vi.useRealTimers();
    }
  });
});
