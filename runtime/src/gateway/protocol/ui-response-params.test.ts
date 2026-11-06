/**
 * `uiResponse` on the `agent` and `chat.send` parameter schemas (private-repo/1p/plans/ui-cards/,
 * seam S5): the composer's shape passes both real validators, the field stays
 * optional, and a wrong-typed press is refused by the schema before any door
 * logic runs.
 */

import { describe, expect, it } from "vitest";
import { validateAgentParams, validateChatSendParams } from "./index.js";

const press = {
  uiId: "ui_abcdefghijklmnopqrst",
  round: 1,
  revision: 2,
  action: "confirm",
  values: { note: "yes" },
  idempotencyKey: "press-1",
};

describe("uiResponse on the door schemas", () => {
  it("passes a well-formed press on both doors, with or without the optional parts", () => {
    expect(
      validateAgentParams({ message: "x", idempotencyKey: "k", sessionKey: "agent:main:main", uiResponse: press }),
    ).toBe(true);
    expect(
      validateChatSendParams({ sessionKey: "agent:main:main", message: "x", idempotencyKey: "k", uiResponse: press }),
    ).toBe(true);
    const bare = { uiId: press.uiId, round: 1, revision: 1, action: "dismiss" };
    expect(validateAgentParams({ message: "x", idempotencyKey: "k", uiResponse: bare })).toBe(true);
    expect(
      validateChatSendParams({ sessionKey: "agent:main:main", message: "x", idempotencyKey: "k", uiResponse: bare }),
    ).toBe(true);
  });

  it("passes the pressed control's context beside the values, which row's button (live check 2026-10-12, fault 2)", () => {
    const row = { ...press, action: "shortlist", values: {}, context: { product: "Smeg KLF03" } };
    expect(
      validateAgentParams({ message: "x", idempotencyKey: "k", sessionKey: "agent:main:main", uiResponse: row }),
    ).toBe(true);
    expect(
      validateChatSendParams({ sessionKey: "agent:main:main", message: "x", idempotencyKey: "k", uiResponse: row }),
    ).toBe(true);
  });

  it("stays optional: the doors without it validate as before", () => {
    expect(validateAgentParams({ message: "x", idempotencyKey: "k" })).toBe(true);
    expect(validateChatSendParams({ sessionKey: "agent:main:main", message: "x", idempotencyKey: "k" })).toBe(true);
  });

  it("refuses a press that is not the composer's shape", () => {
    const bad = [
      { uiId: press.uiId },
      { ...press, round: 0 },
      { ...press, revision: "1" },
      { ...press, action: "" },
      { ...press, values: [] },
      { ...press, context: ["Smeg"] },
      { ...press, context: "Smeg" },
      { ...press, extra: true },
      "nope",
    ];
    for (const uiResponse of bad) {
      expect(validateAgentParams({ message: "x", idempotencyKey: "k", uiResponse }), JSON.stringify(uiResponse)).toBe(
        false,
      );
      expect(
        validateChatSendParams({ sessionKey: "agent:main:main", message: "x", idempotencyKey: "k", uiResponse }),
        JSON.stringify(uiResponse),
      ).toBe(false);
    }
  });
});
