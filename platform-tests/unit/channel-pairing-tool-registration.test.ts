import { describe, expect, it } from "vitest";
import { MAIN_EXTRA_TOOLS } from "player-one/plugin-sdk/tool-policy";
import { isOwnerOnlyToolName } from "../../runtime/src/agents/tools/policy/owner-only.js";
import { searchTools } from "../../runtime/src/agents/tools/registry/catalog.js";

describe("channel pairing tool registration", () => {
  it("is discoverable and provisioned only through the owner-facing main group", () => {
    expect(MAIN_EXTRA_TOOLS).toContain("channel_pairing");
    expect(searchTools("channel pairing")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "channel_pairing",
          source: "player-one",
        }),
      ]),
    );
    // Owner-only is no longer catalogue metadata: the name has ONE owner,
    // policy/owner-only.ts (a hand-kept row flag drifted -- whatsapp_login was
    // never in it), so the pin asks the policy module, not the search row.
    expect(isOwnerOnlyToolName("channel_pairing")).toBe(true);
  });
});
