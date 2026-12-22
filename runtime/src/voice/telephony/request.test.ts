import { describe, expect, it } from "vitest";
import {
  CALL_ID_PATHS,
  callerUtteranceIdempotencyKey,
  detectBargeIn,
  firstString,
  isOperatorNumber,
  readTelephonyRequest,
} from "./request.js";

/** A Vapi custom-LLM request as its documentation describes it. */
function vapiBody(overrides: Record<string, unknown> = {}) {
  return {
    model: "player-one",
    stream: true,
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "assistant", content: "Hello, how can I help?" },
      { role: "user", content: "Hi, is that the clinic?" },
      { role: "assistant", content: "It is. What can I do for you today?" },
      { role: "user", content: "I would like to book an appointment." },
    ],
    call: {
      id: "vapi-call-1",
      type: "inboundPhoneCall",
      customer: { number: "+447700900123" },
      phoneNumber: { number: "+442079460000" },
      monitor: { controlUrl: "https://c.vapi.ai/vapi-call-1/control" },
    },
    ...overrides,
  };
}

describe("readTelephonyRequest", () => {
  it("reads the call, its direction, numbers and control URL, and only the newest utterance", () => {
    expect(readTelephonyRequest(vapiBody())).toEqual({
      callId: "vapi-call-1",
      callIdPath: "call.id",
      controlUrl: "https://c.vapi.ai/vapi-call-1/control",
      callerNumber: "+447700900123",
      lineNumber: "+442079460000",
      direction: "inbound",
      utterance: "I would like to book an appointment.",
      providerLastAssistantText: "It is. What can I do for you today?",
      userMessageCount: 2,
      providerSpokeFirst: true,
      roles: ["system", "assistant", "user", "assistant", "user"],
    });
  });

  it("walks the call id candidates in order and falls back to the OpenAI user field last", () => {
    expect(CALL_ID_PATHS.at(-1)).toBe("user");
    expect(readTelephonyRequest({ user: "u-1", call: { id: "c-1" } }).callIdPath).toBe("call.id");
    expect(readTelephonyRequest({ user: "u-1", callId: "c-2" })).toMatchObject({ callId: "c-2", callIdPath: "callId" });
    expect(CALL_ID_PATHS[0]).toBe("call.id");
    expect(readTelephonyRequest({ user: "u-1" })).toMatchObject({ callId: "u-1", callIdPath: "user" });
    expect(readTelephonyRequest({ messages: [] }).callId).toBeUndefined();
    expect(firstString({ a: { b: "  " } }, ["a.b", "a.c"])).toBeUndefined();
  });

  it("finds the prepare token where Vapi carries it (call.metadata, captured on mai) or beside the call", () => {
    expect(readTelephonyRequest({ call: { metadata: { callToken: "ct_1" } } }).callToken).toBe("ct_1");
    expect(readTelephonyRequest({ metadata: { callToken: "ct_2" } }).callToken).toBe("ct_2");
    expect(
      readTelephonyRequest({ call: { assistantOverrides: { variableValues: { callToken: "ct_3" } } } }).callToken,
    ).toBeUndefined();
  });

  it("reads the line's number from the top-level phoneNumber Vapi sends beside the call", () => {
    expect(readTelephonyRequest({ call: { id: "c" }, phoneNumber: { number: "+442079460000" } }).lineNumber).toBe(
      "+442079460000",
    );
    expect(readTelephonyRequest({ call: { id: "c", phoneNumber: { number: "+1" } } }).lineNumber).toBe("+1");
  });

  it("reads an outbound call, and treats a history ending in an assistant message as no utterance", () => {
    const outbound = readTelephonyRequest(
      vapiBody({
        call: { id: "c-out", type: "outboundPhoneCall", customer: { number: "+1" }, phoneNumber: { number: "+2" } },
        messages: [{ role: "system", content: "x" }],
      }),
    );
    expect(outbound).toMatchObject({
      direction: "outbound",
      callerNumber: "+1",
      lineNumber: "+2",
      userMessageCount: 0,
      providerSpokeFirst: false,
    });
    expect(outbound.utterance).toBeUndefined();
    expect(outbound.providerLastAssistantText).toBeUndefined();
    const assistantLast = readTelephonyRequest(
      vapiBody({
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi there" },
        ],
      }),
    );
    expect(assistantLast.utterance).toBeUndefined();
    expect(assistantLast.providerLastAssistantText).toBe("hi there");
  });

  it("reads OpenAI content parts as text", () => {
    const request = readTelephonyRequest(
      vapiBody({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "part one" },
              { type: "text", text: "part two" },
            ],
          },
        ],
      }),
    );
    expect(request.utterance).toContain("part one");
    expect(request.utterance).toContain("part two");
  });
});

describe("detectBargeIn", () => {
  it("is a strict, shorter prefix of what we said, whitespace aside", () => {
    const ours = "One moment please, let me check that for you.";
    expect(detectBargeIn(ours, "One moment please,")).toBe(true);
    expect(detectBargeIn(ours, "One  moment\nplease, let")).toBe(true);
    expect(detectBargeIn(ours, ours)).toBe(false);
    expect(detectBargeIn(ours, "Certainly, one moment.")).toBe(false);
    expect(detectBargeIn(ours, "")).toBe(false);
    expect(detectBargeIn(undefined, "One")).toBe(false);
    expect(detectBargeIn(ours, undefined)).toBe(false);
  });
});

describe("idempotency and numbers", () => {
  it("keys an utterance by call, turn count and text", () => {
    const key = callerUtteranceIdempotencyKey("c-1", 2, "hello");
    expect(key).toMatch(/^caller:c-1:2:[A-Za-z0-9_-]{16}$/);
    expect(callerUtteranceIdempotencyKey("c-1", 2, "hello")).toBe(key);
    expect(callerUtteranceIdempotencyKey("c-1", 3, "hello")).not.toBe(key);
    expect(callerUtteranceIdempotencyKey("c-1", 2, "hello?")).not.toBe(key);
  });

  it("compares the caller's number with the operator's as E.164, whichever form either side is in", () => {
    // "0044 20 79460123" typed by the operator, "+442079460123" reported by the
    // provider: one number. A number without its country code matches nothing.
    const forms = ["+442079460123", "0044 20 79460123", "+44 20 7946 0123", "(+44) 20-7946-0123"];
    for (const caller of forms) {
      for (const stored of forms) {
        expect(isOperatorNumber(caller, [stored]), `${caller} vs ${stored}`).toBe(true);
      }
    }
    expect(isOperatorNumber("+44 7400 123456", ["+447400123456"])).toBe(true);
    expect(isOperatorNumber("02079460123", ["+442079460123"])).toBe(false);
    expect(isOperatorNumber("+442079460123", ["02079460123"])).toBe(false);
    expect(isOperatorNumber("+447400123457", ["+447400123456"])).toBe(false);
    expect(isOperatorNumber(undefined, ["+447400123456"])).toBe(false);
    expect(isOperatorNumber("   ", ["+447400123456"])).toBe(false);
  });
});
