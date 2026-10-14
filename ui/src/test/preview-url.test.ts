import { describe, expect, it, vi } from "vitest";
import { withPreviewCacheBuster } from "@/components/right-panel/preview-url";

describe("withPreviewCacheBuster", () => {
  it("adds a fresh query parameter before a URL fragment", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    const result = withPreviewCacheBuster(
      "/v1/browser-login/token/?autoconnect=1#password=secret",
    );

    expect(result).toMatch(
      /^\/v1\/browser-login\/token\/\?autoconnect=1&__player_one_preview=rs-\w+#password=secret$/,
    );
  });

  it("replaces its own previous cache buster", () => {
    const result = withPreviewCacheBuster(
      "https://example.test/view?__player_one_preview=old&mode=wide",
    );

    expect(result).not.toContain("__player_one_preview=old");
    expect(result.match(/__player_one_preview=/g)).toHaveLength(1);
    expect(result).toContain("&mode=wide");
  });
});
