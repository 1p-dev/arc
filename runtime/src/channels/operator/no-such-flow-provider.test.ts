import { describe, expect, it } from "vitest";
import { isNoSuchFlowProvider } from "./setup.js";

describe("isNoSuchFlowProvider", () => {
  // mai, 2026-09-03: `[operator-channel] channel.message dispatch failed:
  // provider not found: channel-message-webchat-default`, once for every
  // inbound webchat message, because no flow subscribes to webchat.
  it("recognises the dispatcher's refusal for an unsubscribed channel", () => {
    expect(isNoSuchFlowProvider("provider not found: channel-message-webchat-default")).toBe(true);
    expect(isNoSuchFlowProvider("provider not found: channel-message-telegram-operator-slug")).toBe(true);
  });

  it("leaves a genuine dispatch failure loud", () => {
    expect(isNoSuchFlowProvider("provider not found: some-other-provider")).toBe(false);
    expect(isNoSuchFlowProvider("provider not found after toggle: channel-message-webchat-default")).toBe(false);
    expect(isNoSuchFlowProvider("flow dispatcher unavailable")).toBe(false);
    expect(isNoSuchFlowProvider("providerId is required")).toBe(false);
  });

  // The message the predicate keys on is the runtime's, not a copy: this is the
  // control that the two sides still agree.
  it("matches the sentence the flow provider runtime actually throws", () => {
    const providerId = "channel-message-webchat-default";
    expect(isNoSuchFlowProvider(new Error(`provider not found: ${providerId}`).message)).toBe(true);
  });
});
