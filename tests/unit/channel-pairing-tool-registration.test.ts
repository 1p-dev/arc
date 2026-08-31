import { describe, expect, it } from "vitest";
import { MAIN_EXTRA_TOOLS } from "easy/plugin-sdk/tool-policy";
import { searchTools } from "../../easyclaw/src/agents/tools/registry/catalog.js";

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
