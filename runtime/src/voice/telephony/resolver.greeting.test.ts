import { describe, expect, it, vi } from "vitest";

vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m" })),
}));

import { buildVoiceCallStartedEntry, type VoiceSessionRecord } from "../sessions.js";
import { buildTelephonyCallInstructions, readTelephonyCallMetadata } from "./entries.js";
import type { PhoneLineRecord } from "./line-store.js";
import { providerSpokeFirst, readTelephonyRequest } from "./request.js";
import { resolveTelephonyTurn, TELEPHONY_GREETING_TEXT, type TelephonyResolverDeps } from "./resolver.js";

/**
 * The first request of a call is a greeting turn only when it carries no user
 * utterance at all. Vapi speaks its own firstMessage before the first request,
 * so that request holds [system, assistant greeting, user words]: a caller
 * turn, and the started marker must tell the model the caller has already
 * been greeted (mai, 2026-09-03, 21:55: "What model are you running on?" was
 * answered with "Hi, Mai here. What can I do for you?").
 */
const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: [],
  apiKeyId: "ak_1",
  keyPrefix: "ek_",
  legacyPlaintextSecret: false,
  createdAt: 1,
  updatedAt: 1,
};

function deps(): { deps: TelephonyResolverDeps; started: () => VoiceSessionRecord | undefined } {
  let live: VoiceSessionRecord | undefined;
  const d: TelephonyResolverDeps = {
    now: () => 1_000,
    getVoiceSession: vi.fn(() => undefined),
    startVoiceSession: vi.fn((input) => {
      live = {
        agentId: input.agentId,
        callId: input.callId,
        instanceId: "inst-1",
        sessionKey: input.sessionKey,
        transport: input.transport,
        startedAt: "",
        updatedAt: "",
        metadata: input.metadata,
      } as VoiceSessionRecord;
      return live;
    }),
    touchVoiceSession: vi.fn(),
    rebindVoiceSessionCall: vi.fn(),
    updateVoiceSessionMetadata: vi.fn(),
    hasActiveVoiceCall: vi.fn(() => false),
    moveVoiceSessionToChat: vi.fn(),
    armVoiceSessionPreparationLease: vi.fn(),
    appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
    ensureChat: vi.fn(async () => ({ created: true, sessionId: "sid" })),
    insertCall: vi.fn(),
    bindCallProviderId: vi.fn(() => true),
    stampCallTurn: vi.fn(() => true),
    updateCallSessionKey: vi.fn(() => true),
    readOwnerPin: vi.fn(async () => undefined),
    evaluateOwnerPinAttempt: vi.fn(async () => ({
      status: "unset" as const,
      replacementText: "No phone PIN is set.",
    })),
  };
  return { deps: d, started: () => live };
}

function body(messages: Array<{ role: string; content: string }>) {
  return {
    messages,
    call: {
      id: "call-g",
      type: "inboundPhoneCall",
      customer: { number: "+447700900123" },
      phoneNumber: { number: "+442079460000" },
    },
  };
}

const CAPTURED_FIRST_REQUEST = [
  { role: "system", content: "You are Mai." },
  { role: "assistant", content: "Hi, you're through to Mai. What can I do for you?" },
  { role: "user", content: "What model are you running on?" },
];

describe("the first request of a call", () => {
  it("reads whether the provider spoke first", () => {
    expect(providerSpokeFirst(["system", "assistant", "user"])).toBe(true);
    expect(providerSpokeFirst(["system", "user"])).toBe(false);
    expect(providerSpokeFirst(["system"])).toBe(false);
    expect(providerSpokeFirst(["system", "assistant"])).toBe(true);
    expect(providerSpokeFirst(["system", "user", "assistant", "user"])).toBe(false);
    expect(readTelephonyRequest(body(CAPTURED_FIRST_REQUEST))).toMatchObject({
      utterance: "What model are you running on?",
      providerSpokeFirst: true,
      userMessageCount: 1,
    });
  });

  it("with the caller's words after the provider's greeting is a caller turn, never a greeting, and the marker says the caller was greeted", async () => {
    const h = deps();
    const plan = await resolveTelephonyTurn({ line, body: body(CAPTURED_FIRST_REQUEST), deps: h.deps });
    expect(plan.kind).toBe("turn");
    if (plan.kind !== "turn") {
      return;
    }
    expect(plan.firstTurn).toBe(true);
    expect(plan.greeting).toBe(false);
    expect(plan.words).toBe("What model are you running on?");
    expect(plan.message).not.toBe(TELEPHONY_GREETING_TEXT);
    expect(plan.message.endsWith("What model are you running on?")).toBe(true);
    const session = h.started()!;
    expect(readTelephonyCallMetadata(session)?.providerGreeted).toBe(true);
    const started = buildVoiceCallStartedEntry(session);
    expect(started.data).toMatchObject({ providerGreeted: true });
    expect(started.text).toContain("do not greet again, answer what they say");
    // The instruction block is what the model reads; the greeting notice was never built.
    expect(buildTelephonyCallInstructions(readTelephonyCallMetadata(session)!)).toContain("do not greet again");
  });

  it("with no user message at all is the greeting turn, and the marker does not say the caller was greeted", async () => {
    const h = deps();
    const plan = await resolveTelephonyTurn({
      line,
      body: body([{ role: "system", content: "You are Mai." }]),
      deps: h.deps,
    });
    expect(plan.kind).toBe("turn");
    if (plan.kind !== "turn") {
      return;
    }
    expect(plan.greeting).toBe(true);
    expect(plan.message).toBe(TELEPHONY_GREETING_TEXT);
    expect(plan.words).toBeUndefined();
    const session = h.started()!;
    expect(readTelephonyCallMetadata(session)?.providerGreeted).toBeUndefined();
    const started = buildVoiceCallStartedEntry(session);
    expect(started.data).not.toHaveProperty("providerGreeted");
    expect(started.text).not.toContain("do not greet again");
  });
});
