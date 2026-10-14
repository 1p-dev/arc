import type { StreamFn } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import {
  summarizeTelephonyModelMessages,
  TELEPHONY_MODEL_CAPTURE_CHARS,
  telephonyMessageText,
  telephonyModelCaptureEnabled,
  wrapStreamFnTelephonyModelCapture,
} from "./model-capture.js";

describe("the telephone turn's model capture", () => {
  const chat = "agent:main:voice:call-1";

  it("is off unless the operator asks for it", () => {
    expect(telephonyModelCaptureEnabled(chat, {})).toBe(false);
    expect(telephonyModelCaptureEnabled(chat, { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: "" })).toBe(false);
    expect(telephonyModelCaptureEnabled(chat, { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: "  " })).toBe(false);
  });

  it("reads only the chat the operator named, and every run when asked for all", () => {
    expect(telephonyModelCaptureEnabled(chat, { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: chat })).toBe(true);
    expect(telephonyModelCaptureEnabled("agent:main:main", { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: chat })).toBe(false);
    expect(telephonyModelCaptureEnabled(undefined, { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: chat })).toBe(false);
    expect(telephonyModelCaptureEnabled("agent:main:main", { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: "1" })).toBe(true);
    expect(telephonyModelCaptureEnabled(undefined, { PLAYER_ONE_TELEPHONY_MODEL_CAPTURE: "1" })).toBe(true);
  });

  it("reads a message's text whether it is a string or blocks, and names what it will not show", () => {
    expect(telephonyMessageText({ content: "plain words" })).toBe("plain words");
    expect(telephonyMessageText({ content: [{ type: "text", text: "block words" }] })).toBe("block words");
    expect(
      telephonyMessageText({
        content: [{ type: "text", text: "before" }, { type: "image", source: "secret" }, { type: "tool_use" }],
      }),
    ).toBe("before <image> <tool_use>");
    expect(telephonyMessageText({})).toBe("");
  });

  it("shows the role, the entry kind and a prefix, never the whole message", () => {
    const long = "x".repeat(TELEPHONY_MODEL_CAPTURE_CHARS + 50);
    const lines = summarizeTelephonyModelMessages([
      { role: "user", content: "  Caller (+442079460123):   What model are you running on?  " },
      { role: "user", content: "[system] Telephone call started.", playerOneSystem: { type: "mode-change" } },
      { role: "assistant", content: [{ type: "text", text: long }] },
    ]);
    expect(lines[0]).toContain("[0] user");
    expect(lines[0]).toContain('"Caller (+442079460123): What model are you running on?"');
    expect(lines[1]).toContain("entry=mode-change");
    // The prefix is clipped and the true size is reported beside it.
    expect(lines[2]).toContain(`chars=${long.length}`);
    expect(lines[2]).not.toContain(long);
    expect(lines[2]).toContain("…");
  });

  it("logs the messages the provider request is built from and passes the context through untouched", () => {
    const base = vi.fn(() => "stream") as unknown as StreamFn;
    const wrapped = wrapStreamFnTelephonyModelCapture(base, { runId: "run-1", sessionKey: "agent:main:main" });
    const context = { messages: [{ role: "user", content: "hello" }] };
    const result = (wrapped as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(
      { provider: "anthropic", id: "claude-opus-5" },
      context,
      {},
    );
    expect(result).toBe("stream");
    expect(base).toHaveBeenCalledTimes(1);
    expect((base as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[1]).toBe(context);
  });
});
