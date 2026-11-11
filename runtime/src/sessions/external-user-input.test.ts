import { describe, expect, it } from "vitest";
import { isExternalUserConversationalMessage, isExternalUserInputMessage } from "./external-user-input.js";

const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };

describe("isExternalUserInputMessage", () => {
  it("counts an image the user sent with no words, which the conversational check does not", () => {
    const message = { role: "user", content: [image] };
    expect(isExternalUserConversationalMessage(message)).toBe(false);
    expect(isExternalUserInputMessage(message)).toBe(true);
  });

  it("counts what the conversational check counts", () => {
    expect(isExternalUserInputMessage({ role: "user", content: "hello" })).toBe(true);
  });

  it("does not count an image in a system entry, internal input or a reply", () => {
    expect(isExternalUserInputMessage({ role: "user", content: [image], playerOneSystem: { kind: "status" } })).toBe(
      false,
    );
    expect(
      isExternalUserInputMessage({ role: "user", content: [image], provenance: { kind: "internal_system" } }),
    ).toBe(false);
    expect(isExternalUserInputMessage({ role: "assistant", content: [image] })).toBe(false);
  });
});
