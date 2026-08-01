import { describe, expect, it } from "vitest";
import { validateChatDeliveryStatusParams, validateChatDeliveryStatusResult } from "./index.js";

describe("chat delivery status protocol", () => {
  it("requires the chat scope and caller-owned idempotency key", () => {
    expect(
      validateChatDeliveryStatusParams({
        sessionKey: "agent:main:voice-chat",
        idempotencyKey: "voice-message-1",
      }),
    ).toBe(true);
    expect(validateChatDeliveryStatusParams({ sessionKey: "agent:main:voice-chat" })).toBe(false);
  });

  it("requires a delivery identity for every known durable state", () => {
    expect(
      validateChatDeliveryStatusResult({
        status: "processing",
        deliveryId: "delivery-1",
        attempts: 1,
      }),
    ).toBe(true);
    expect(validateChatDeliveryStatusResult({ status: "processed" })).toBe(false);
    expect(validateChatDeliveryStatusResult({ status: "missing" })).toBe(true);
  });
});
