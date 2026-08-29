import { describe, expect, it } from "vitest";
import { MAIN_EXTRA_TOOLS } from "openclaw/plugin-sdk/tool-policy";
import { searchTools } from "openclaw/plugin-sdk/easy-tool-registry";

describe("channel pairing tool registration", () => {
  it("is discoverable and provisioned only through the owner-facing main group", () => {
    expect(MAIN_EXTRA_TOOLS).toContain("channel_pairing");
    expect(searchTools("channel pairing")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "channel_pairing",
          source: "openclaw",
          ownerOnly: true,
        }),
      ]),
    );
  });
});
