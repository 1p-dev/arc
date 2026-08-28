import { describe, it, expect } from "vitest";
import { EmailFilterConfigSchema } from "../src/config-schema.js";

describe("EmailFilterConfigSchema", () => {
  it("defaults requireDmarc to 'off' so every inbound reaches flows", () => {
    // The default flipped from "not-fail" to "off" so flows receive DMARC=fail
    // mail and can decide for themselves. Operators who want strict pre-filter
    // set requireDmarc explicitly per account.
    const parsed = EmailFilterConfigSchema.parse({});
    expect(parsed.requireDmarc).toBe("off");
  });

  it("respects an explicit requireDmarc setting", () => {
    const parsed = EmailFilterConfigSchema.parse({ requireDmarc: "strict" });
    expect(parsed.requireDmarc).toBe("strict");
  });
});
