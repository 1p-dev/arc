import { describe, expect, it } from "vitest";
import { describeClientName } from "./client-name";

describe("describeClientName", () => {
  it.each(["Windows", "macOS", "Linux"])(
    "brands a headless Chrome automation profile on %s",
    (platform) => {
      expect(
        describeClientName({
          platform: "",
          userAgent: "Mozilla/5.0 HeadlessChrome/140.0.0.0",
          userAgentData: {
            platform,
            brands: [
              { brand: "Not_A Brand" },
              { brand: "Chromium" },
              { brand: "HeadlessChrome" },
            ],
          },
        }),
      ).toBe(`Player One Headless Chrome (on ${platform})`);
    },
  );

  it("recognises headless Chrome from the legacy user agent", () => {
    expect(
      describeClientName({
        platform: "Win32",
        userAgent: "Mozilla/5.0 HeadlessChrome/140.0.0.0 Safari/537.36",
      }),
    ).toBe("Player One Headless Chrome (on Win32)");
  });

  it("keeps normal browser names unchanged", () => {
    expect(
      describeClientName({
        platform: "Win32",
        userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36",
        userAgentData: {
          platform: "Windows",
          brands: [{ brand: "Google Chrome" }, { brand: "Chromium" }],
        },
      }),
    ).toBe("Google Chrome on Windows");
  });
});
