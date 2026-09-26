import { describe, expect, it } from "vitest";
import { formatMessageLogSummary } from "./logging.js";

describe("formatMessageLogSummary", () => {
  it("measures the body and never prints it", () => {
    const body = "SENTINEL-summary-body with\nseveral lines";
    const line = formatMessageLogSummary("telegram inbound", {
      body,
      mediaCount: 2,
      fields: { chatId: 42, from: "telegram:7", topic: undefined, empty: "" },
    });

    expect(line).toBe(`telegram inbound: chatId=42 from=telegram:7 len=${body.length} mediaCount=2`);
    expect(line).not.toContain("SENTINEL");
  });

  it("returns the bare label when there is nothing to report", () => {
    expect(formatMessageLogSummary("signal inbound", {})).toBe("signal inbound");
  });
});
