import { describe, expect, it } from "vitest";
import { safeFailureMessage } from "./safe-failure-message.js";

const KEY = "tok-0123456789abcdefghijklmnop"; // secret-scan-ok: a made-up key, struck out by the code under test

describe("safeFailureMessage", () => {
  it("strikes out every key the call used", () => {
    expect(safeFailureMessage(`refused ${KEY}, and again ${KEY}`, { keys: [KEY] })).toBe(
      "refused [key], and again [key]",
    );
  });

  it("removes the query and fragment of every address, where a key in the address would be, and keeps the rest", () => {
    const text = safeFailureMessage(
      "POST https://api.example.com/v1/embed?key=abc123&x=1 failed, see https://docs.example.com/a#token=zzz.",
    );
    expect(text).toBe("POST https://api.example.com/v1/embed failed, see https://docs.example.com/a.");
  });

  it("cuts a long message to the limit", () => {
    expect(safeFailureMessage("x".repeat(500))).toHaveLength(300);
    expect(safeFailureMessage("x".repeat(500), { maxChars: 50 })).toBe(`${"x".repeat(47)}...`);
  });

  it("leaves an empty key alone", () => {
    expect(safeFailureMessage("plain", { keys: [""] })).toBe("plain");
  });
});
