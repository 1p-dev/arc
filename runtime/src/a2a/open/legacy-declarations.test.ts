/**
 * The web SDK published before the rename (`@so-very-easy/web-sdk` 0.1.0) sends
 * a caller's declarations under the old keys, and a site keeps that SDK until it
 * upgrades (operator ruling 45). The readers take either key, by the same rule.
 *
 * And the security half: these are the caller's own declarations, which a
 * stranger is allowed to make (`caller-declaration.ts`: deliberately NOT under
 * the envelope key the open route deletes). So the strip keeps them under both
 * spellings, exactly as it keeps the new ones, and deletes the envelope under
 * both of its spellings. Neither old key can carry an envelope past the strip:
 * the envelope reader reads only its own two keys.
 */
import { describe, expect, it } from "vitest";
import {
  LEGACY_A2A_METADATA_KEY,
  LEGACY_A2A_OPEN_CALLER_METADATA_KEY,
  LEGACY_A2A_OPEN_VISITOR_METADATA_KEY,
} from "../../canon/legacy-names.js";
import { stripPlayerOneEnvelopeFromOpenBody } from "../http/open-route.js";
import { A2A_PLAYER_ONE_METADATA_KEY, readA2aEnvelopeBag } from "../wire/metadata-key.js";
import { A2A_OPEN_CALLER_METADATA_KEY, readA2aOpenCallerDeclaration } from "./caller-declaration.js";
import { A2A_OPEN_VISITOR_METADATA_KEY, readA2aOpenVisitorDeclaration } from "./visitor-declaration.js";

const ID = "Zk3-q_9xLmP2vB7wR4tY_a";

describe("a caller's declarations under the old keys", () => {
  it("are the keys the published SDK sends", () => {
    expect(LEGACY_A2A_OPEN_VISITOR_METADATA_KEY).toBe("easy.visitor");
    expect(LEGACY_A2A_OPEN_CALLER_METADATA_KEY).toBe("easy.caller");
    expect(A2A_OPEN_VISITOR_METADATA_KEY).toBe("player-one.visitor");
    expect(A2A_OPEN_CALLER_METADATA_KEY).toBe("player-one.caller");
  });

  it("are read as the same declarations, by the same rules", () => {
    expect(readA2aOpenVisitorDeclaration({ "easy.visitor": { id: ID } })).toBe(ID);
    expect(readA2aOpenCallerDeclaration({ "easy.caller": { kind: "agent" } })).toBe("agent");
    expect(readA2aOpenCallerDeclaration({ "easy.caller": { kind: "person" } })).toBe("person");
    // Malformed under the old key is no declaration, as it is under the new one.
    expect(readA2aOpenVisitorDeclaration({ "easy.visitor": { id: "short" } })).toBeUndefined();
    expect(readA2aOpenVisitorDeclaration({ "easy.visitor": ID })).toBeUndefined();
    expect(readA2aOpenCallerDeclaration({ "easy.caller": { kind: "admin" } })).toBeUndefined();
    expect(readA2aOpenCallerDeclaration({ "easy.caller": "agent" })).toBeUndefined();
  });

  it("give way to the new keys when a caller sends both", () => {
    const other = "Other-visitor-id-12345";
    expect(readA2aOpenVisitorDeclaration({ "player-one.visitor": { id: ID }, "easy.visitor": { id: other } })).toBe(ID);
    expect(
      readA2aOpenCallerDeclaration({ "player-one.caller": { kind: "person" }, "easy.caller": { kind: "agent" } }),
    ).toBe("person");
  });

  it("are kept by the open route's strip, which still deletes the envelope under both of its keys", () => {
    const envelope = { v: 1, author: { kind: "human", displayName: "Dana" } };
    const declarations = {
      "easy.visitor": { id: ID },
      "easy.caller": { kind: "agent" },
      "player-one.visitor": { id: ID },
      "player-one.caller": { kind: "agent" },
    };
    const body = {
      params: {
        message: {
          parts: [{ text: "hello" }],
          metadata: { ...declarations, [A2A_PLAYER_ONE_METADATA_KEY]: envelope, [LEGACY_A2A_METADATA_KEY]: envelope },
        },
        metadata: { ...declarations, [LEGACY_A2A_METADATA_KEY]: envelope },
      },
    };
    const stripped = stripPlayerOneEnvelopeFromOpenBody(body) as typeof body;
    expect(stripped.params.message.metadata).toEqual(declarations);
    expect(stripped.params.metadata).toEqual(declarations);
    expect(readA2aEnvelopeBag(stripped.params.message.metadata)).toBeUndefined();
    expect(readA2aOpenVisitorDeclaration(stripped.params.message.metadata)).toBe(ID);
    expect(readA2aOpenCallerDeclaration(stripped.params.message.metadata)).toBe("agent");
  });

  it("cannot carry an envelope: the envelope reader does not read them", () => {
    const envelope = { v: 1, author: { kind: "human", displayName: "Dana" } };
    expect(readA2aEnvelopeBag({ "easy.visitor": envelope, "easy.caller": envelope })).toBeUndefined();
  });
});
