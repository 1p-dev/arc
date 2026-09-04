import { describe, expect, it } from "vitest";
import {
  buildCallerChatSessionKey,
  describeCallerChatRoute,
  resolveInboundCallerChat,
  TELEPHONY_CHANNEL,
} from "./caller-chat.js";
import type { PhoneLineRecord } from "./line-store.js";

const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447400123456"],
  apiKeyId: "ak",
  keyPrefix: "ek_",
  legacyPlaintextSecret: false,
  createdAt: 1,
  updatedAt: 1,
};

describe("where a caller's words go", () => {
  it("gives an unbound caller one chat per number in the channels' canonical direct shape, whichever form the number arrives in", () => {
    const first = resolveInboundCallerChat({ line, callerNumber: "+447400123999", callId: "c1" });
    const again = resolveInboundCallerChat({ line, callerNumber: "+44 7400 123 999", callId: "c2" });
    expect(first).toEqual({
      kind: "per-caller",
      sessionKey: "agent:main:telephony:line_1:direct:+447400123999",
      callerNumber: "+447400123999",
    });
    expect(again.sessionKey).toBe(first.sessionKey);
    expect(buildCallerChatSessionKey({ agentId: "main", lineId: "line_1", callerNumber: "+447400123999" })).toBe(
      `agent:main:${TELEPHONY_CHANNEL}:line_1:direct:+447400123999`,
    );
    const other = resolveInboundCallerChat({ line, callerNumber: "+447400123998", callId: "c3" });
    expect(other.sessionKey).not.toBe(first.sessionKey);
  });

  it("sends a withheld or unreadable number, and every caller on a per-call line, to a chat of the call's own", () => {
    expect(resolveInboundCallerChat({ line, callId: "c1" })).toEqual({
      kind: "per-call",
      sessionKey: "agent:main:voice:c1",
      why: "withheld",
    });
    expect(resolveInboundCallerChat({ line, callerNumber: "anonymous", callId: "c2" })).toMatchObject({
      kind: "per-call",
      why: "unparsable",
    });
    expect(
      resolveInboundCallerChat({
        line: { ...line, callerChats: "per-call" },
        callerNumber: "+447400123999",
        callId: "c3",
      }),
    ).toEqual({ kind: "per-call", sessionKey: "agent:main:voice:c3", why: "policy" });
  });

  it("checks a binding before everything else: main, a named chat, or per-call as the opt-out", () => {
    const bound: PhoneLineRecord = {
      ...line,
      bindings: [
        { number: "+447400123999", chat: "main" },
        { number: "+447400123998", chat: "agent:main:aa:project-x" },
        { number: "+447400123456", chat: "per-call" },
      ],
    };
    expect(resolveInboundCallerChat({ line: bound, callerNumber: "+44 7400 123999", callId: "c1" })).toMatchObject({
      kind: "bound",
      sessionKey: "agent:main:main",
    });
    expect(resolveInboundCallerChat({ line: bound, callerNumber: "+447400123998", callId: "c2" })).toMatchObject({
      kind: "bound",
      sessionKey: "agent:main:aa:project-x",
    });
    // The operator's own number, bound to per-call, is routed by the binding first.
    expect(resolveInboundCallerChat({ line: bound, callerNumber: "+447400123456", callId: "c3" })).toMatchObject({
      kind: "bound",
      sessionKey: "agent:main:voice:c3",
    });
  });

  it("routes an operator number to the main chat when nothing binds it, on a line of either policy", () => {
    for (const callerChats of ["per-caller", "per-call"] as const) {
      expect(
        resolveInboundCallerChat({ line: { ...line, callerChats }, callerNumber: "0044 7400 123456", callId: "c1" }),
      ).toEqual({ kind: "operator", sessionKey: "agent:main:main", operatorNumber: "+447400123456" });
    }
  });

  it("describes each decision for the journal", () => {
    expect(describeCallerChatRoute({ kind: "per-caller", sessionKey: "k", callerNumber: "+1" })).toBe(
      "per-caller chat k",
    );
    expect(describeCallerChatRoute({ kind: "per-call", sessionKey: "k", why: "withheld" })).toBe(
      "per-call chat k (number withheld)",
    );
    expect(describeCallerChatRoute({ kind: "operator", sessionKey: "m", operatorNumber: "+1" })).toBe(
      "the main chat m (operator number +1)",
    );
    expect(describeCallerChatRoute({ kind: "bound", sessionKey: "m", binding: { number: "+1", chat: "main" } })).toBe(
      "bound to main (m)",
    );
    expect(
      describeCallerChatRoute({
        kind: "bound",
        sessionKey: "agent:main:aa:x",
        binding: { number: "+1", chat: "agent:main:aa:x" },
      }),
    ).toBe("bound to agent:main:aa:x");
  });
});
