import { describe, expect, it } from "vitest";
import { buildAgentCommandInput, callerReadsPoolRefusal } from "./openai-http.js";

describe("callerReadsPoolRefusal", () => {
  const ownCall = {
    voiceConnectionRequest: true,
    telephony: false,
    messageChannel: "webchat",
    voiceCall: { startedByOrigin: "operator" as const },
  };

  it("tells the operator on their own voice call why a pool stopped the turn", () => {
    expect(callerReadsPoolRefusal(ownCall)).toBe(true);
  });

  it("keeps the neutral sentence for any other request, even into a chat with the operator's live call", () => {
    expect(callerReadsPoolRefusal({ ...ownCall, voiceConnectionRequest: false })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, voiceConnectionRequest: false, voiceCall: undefined })).toBe(false);
  });

  it("keeps the neutral sentence on a call the operator isn't known to have started", () => {
    expect(callerReadsPoolRefusal({ ...ownCall, voiceCall: { startedByOrigin: "api" } })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, voiceCall: { startedByOrigin: "phone" } })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, voiceCall: {} })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, voiceCall: undefined })).toBe(false);
  });

  it("keeps the neutral sentence on a phone call and for a messaging channel", () => {
    expect(callerReadsPoolRefusal({ ...ownCall, telephony: true })).toBe(false);
    expect(
      callerReadsPoolRefusal({ ...ownCall, voiceCall: { startedByOrigin: "operator", transport: "telephony" } }),
    ).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, messageChannel: "telegram" })).toBe(false);
  });

  it("keeps the neutral sentence for software, capability, and proxy requests", () => {
    expect(callerReadsPoolRefusal({ ...ownCall, softwareCaller: true })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, localRuntimeCapability: true })).toBe(false);
    expect(callerReadsPoolRefusal({ ...ownCall, proxyMode: true })).toBe(false);
  });
});

describe("buildAgentCommandInput", () => {
  const base = {
    prompt: { message: "hello" },
    sessionKey: "agent:main:openai:1",
    runId: "run-1",
    messageChannel: "webchat",
    senderIsOwner: true,
    allowModelOverride: true,
    abortSignal: new AbortController().signal,
  };

  it("carries the mark only for a caller who may read the reason", () => {
    expect(buildAgentCommandInput({ ...base, callerReadsPoolRefusal: true })).toHaveProperty(
      "callerReadsPoolRefusal",
      true,
    );
    expect(buildAgentCommandInput({ ...base, callerReadsPoolRefusal: false })).not.toHaveProperty(
      "callerReadsPoolRefusal",
    );
  });
});
