import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_KEY_ID_PREFIX } from "../gateway/api-keys-store.js";
import { MCP_CHANNEL_ID } from "./channel-ids.js";

/**
 * Parity pin for the copies the coding-harness channel extension keeps.
 *
 * `extensions/mcp` cannot import `src/` (an extension reaches core through the
 * plugin SDK, and no seam re-exports either fact), so it spells out the channel
 * id and the prefix that tells a harness's key id from a contact's name. The
 * canon README's rule for exactly this case is a parity test beside the owner:
 * rename either and this fails, instead of an agent's message to a harness
 * being refused as an unknown channel or an unknown target.
 */

const CHANNEL = fileURLToPath(new URL("../../extensions/mcp/src/channel.ts", import.meta.url));

describe("the mcp channel extension", () => {
  const source = readFileSync(CHANNEL, "utf-8");

  it("spells the channel id and the key id prefix the way their owners do", () => {
    expect(source).toContain(`export const MCP_CHANNEL_ID = "${MCP_CHANNEL_ID}";`);
    expect(source).toContain(`export const API_KEY_ID_PREFIX = "${API_KEY_ID_PREFIX}";`);
  });

  it("registers under that id and tells targets apart by that prefix, rather than merely naming them", () => {
    // The control for the assertion above: a comment naming both would satisfy
    // `toContain` while the plugin used neither.
    expect(source).toContain("id: MCP_CHANNEL_ID,");
    expect(source).toContain("candidate.startsWith(API_KEY_ID_PREFIX)");
  });
});
