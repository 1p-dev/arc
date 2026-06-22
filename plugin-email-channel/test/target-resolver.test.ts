import { describe, it, expect } from "vitest";
import { emailChannelPlugin } from "../src/channel.js";

// The email plugin's messaging.targetResolver.looksLikeId decides whether a
// `to` value is a DIRECT recipient (an email address -> accept as-is) or a
// contact-name lookup against the contacts directory. Without it, a raw address
// falls to the directory and errors "Unknown target".
const looksLikeId = (
  emailChannelPlugin as unknown as {
    messaging?: { targetResolver?: { looksLikeId?: (raw: string) => boolean } };
  }
).messaging?.targetResolver?.looksLikeId;

describe("email targetResolver.looksLikeId (raw address vs contact name)", () => {
  it("is wired on the email plugin", () => {
    expect(looksLikeId).toBeTypeOf("function");
  });

  it("treats an email address as a direct target", () => {
    expect(looksLikeId!("me@example.com")).toBe(true);
    expect(looksLikeId!("a@example.com, b@example.org")).toBe(true);
    expect(looksLikeId!("Alex Morgan <frank@example.net>")).toBe(true);
  });

  it("treats a bare name as a contact-directory lookup, not a direct id", () => {
    expect(looksLikeId!("Frank")).toBe(false);
    expect(looksLikeId!("the finance team")).toBe(false);
    expect(looksLikeId!("")).toBe(false);
  });
});
