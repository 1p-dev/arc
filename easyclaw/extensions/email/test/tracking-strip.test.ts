import { describe, it, expect } from "vitest";
import { stripTrackingLinks } from "../src/inbound/tracking-strip.js";

describe("stripTrackingLinks", () => {
  it("strips a standalone bracketed ESP tracking link, keeping the human text", () => {
    const body = [
      "Auth: dmarc=pass spf=pass dkim=pass",
      "[https://click.esp.example/tr/op/abcdef0123456789TOKEN]",
      "Thursday works for me, thanks.",
    ].join("\n");
    expect(stripTrackingLinks(body)).toBe(
      "Auth: dmarc=pass spf=pass dkim=pass\nThursday works for me, thanks.",
    );
  });

  it("strips a standalone angle-wrapped URL line", () => {
    const body = "Sounds good.\n<https://open.esp.example/o/LONGTOKEN>\n";
    expect(stripTrackingLinks(body)).toBe("Sounds good.");
  });

  it("strips an inline bracketed URL", () => {
    expect(stripTrackingLinks("Approved [https://t.esp.example/c/xyz] go ahead")).toBe(
      "Approved  go ahead",
    );
  });

  it("PRESERVES a bare URL a human pasted in prose", () => {
    const body = "Here's the doc: https://docs.example.com/spec please review.";
    expect(stripTrackingLinks(body)).toBe(body);
  });

  it("PRESERVES a parenthesised URL in prose", () => {
    const body = "See the page (https://example.com/pricing) for details.";
    expect(stripTrackingLinks(body)).toBe(body);
  });

  it("PRESERVES a bare URL alone on its own line (could be a human-pasted link)", () => {
    const body = "Check this:\nhttps://example.com/important";
    expect(stripTrackingLinks(body)).toBe(body);
  });

  it("returns empty/no-URL bodies unchanged (trimmed)", () => {
    expect(stripTrackingLinks("")).toBe("");
    expect(stripTrackingLinks("just plain text")).toBe("just plain text");
  });
});
