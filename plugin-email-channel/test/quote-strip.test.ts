import { describe, expect, it } from "vitest";
import { stripQuotedText } from "../src/inbound/quote-strip.js";

describe("stripQuotedText", () => {
  it("passes through a body with no quote", () => {
    const body = "Just a note, nothing quoted.";
    expect(stripQuotedText(body)).toBe(body);
  });

  it("cuts at Gmail-style 'On ... wrote:'", () => {
    const body = [
      "Here's my reply.",
      "",
      "On Mon, Apr 13 2026 at 10:00, Alice <alice@customer.com> wrote:",
      "> Hi there,",
      "> What's your status?",
    ].join("\n");
    expect(stripQuotedText(body)).toBe("Here's my reply.");
  });

  it("cuts at Outlook 'From: ... Sent: ...' block", () => {
    const body = [
      "Updated numbers attached.",
      "",
      "From: Alice <alice@customer.com>",
      "Sent: Monday, April 13, 2026 10:00 AM",
      "To: support@example.com",
      "Subject: Re: Invoice",
    ].join("\n");
    expect(stripQuotedText(body)).toBe("Updated numbers attached.");
  });

  it("cuts at '-----Original Message-----'", () => {
    const body = [
      "See below.",
      "",
      "-----Original Message-----",
      "From: Alice",
      "Subject: Invoice",
    ].join("\n");
    expect(stripQuotedText(body)).toBe("See below.");
  });

  it("cuts at a run of > prefixed lines", () => {
    const body = [
      "Short answer: yes.",
      "",
      "> Do you have time tomorrow?",
      "> Could you confirm?",
      "> Thanks.",
    ].join("\n");
    expect(stripQuotedText(body)).toBe("Short answer: yes.");
  });

  it("keeps single > line as content (blockquote, not a reply chain)", () => {
    const body = [
      "Here's the quote you asked for:",
      "",
      "> The only true wisdom is in knowing you know nothing.",
      "",
      "— Socrates",
    ].join("\n");
    // Single > line is not followed by more quoted lines; we should keep it.
    expect(stripQuotedText(body)).toContain("Socrates");
  });

  it("respects enabled=false to skip stripping", () => {
    const body = "reply\n\nOn date, X wrote:\n> old";
    expect(stripQuotedText(body, { enabled: false })).toBe(body);
  });

  it("falls back to raw when stripping would leave nothing", () => {
    const body = "On Mon, Apr 13 2026, Alice wrote:\n> content";
    // cutAt = 0 (first line), kept = "" -> falls back to raw
    expect(stripQuotedText(body)).toBe(body);
  });

  it("handles empty input", () => {
    expect(stripQuotedText("")).toBe("");
  });

  it("handles CRLF line endings", () => {
    const body = "reply\r\n\r\nOn date, X wrote:\r\n> old";
    expect(stripQuotedText(body)).toBe("reply");
  });
});
