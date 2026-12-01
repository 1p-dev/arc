import { describe, expect, it } from "vitest";
import { emailChannelPlugin as emailPlugin } from "./channel.js";

describe("email channel notification hooks", () => {
  it("normalizes notification addresses via its real normalizeNotificationAddress hook", () => {
    const normalize = emailPlugin.messaging?.normalizeNotificationAddress;
    expect(normalize).toBeTypeOf("function");
    expect(normalize?.("Frank <Frank@Example.COM>")).toBe("frank@example.com");
    expect(normalize?.("email:Frank@Example.COM")).toBe("frank@example.com");
    expect(normalize?.("  email:Frank <FRANK@example.org>  ")).toBe("frank@example.org");
    expect(normalize?.("plain@example.net")).toBe("plain@example.net");
    expect(emailPlugin.messaging?.notificationAddressFields).toEqual([expect.objectContaining({ key: "address" })]);
  });
});
