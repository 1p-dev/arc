/**
 * Every visitor id the web SDK mints is one this route reads.
 *
 * The SDK (`packages/web-sdk`) mints the id in the browser and this instance
 * reads it with `readA2aOpenVisitorDeclaration`, which drops anything that is
 * not base64url of 16 to 64 characters without a word: a returning visitor
 * would silently become a new contact in every conversation. So the SDK's own
 * minting function is imported here, from its dependency-free module, and its
 * output is put through the route's reader.
 */

import { describe, expect, it } from "vitest";
import { mintVisitorId, VISITOR_METADATA_KEY } from "../../packages/web-sdk/src/visitor.js";
import {
  A2A_OPEN_VISITOR_METADATA_KEY,
  readA2aOpenVisitorDeclaration,
} from "../../runtime/src/a2a/open/visitor-declaration.js";

describe("the web SDK's visitor id, read by the open route", () => {
  it("is sent under the key the route reads", () => {
    expect(VISITOR_METADATA_KEY).toBe(A2A_OPEN_VISITOR_METADATA_KEY);
  });

  it("passes the route's check every time, and is read back unchanged", () => {
    for (let i = 0; i < 500; i += 1) {
      const id = mintVisitorId();
      expect(readA2aOpenVisitorDeclaration({ [VISITOR_METADATA_KEY]: { id } }), id).toBe(id);
    }
  });
});
