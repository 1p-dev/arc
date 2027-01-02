import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../../test/helpers/models.js";
import { formatModelName, resolveTlonOriginatingTo } from "./utils.js";

// The reply signature names a model as the catalogue does; rows are found by what they are.
describe("formatModelName", () => {
  it("names a catalogue row by its catalogue name", () => {
    const row = realCatalogue.recommended("anthropic");
    expect(formatModelName(row.ref)).toBe(row.row.name);
  });

  it("names a row whose id carries slashes, splitting the provider at the first slash", () => {
    const slashed = realCatalogue.where("a row whose id has a slash", (row) => row.id.includes("/"));
    expect(formatModelName(slashed.ref)).toBe(slashed.row.name);
  });

  it("names a superseded id by the row that replaced it, which is what ran", () => {
    const superseded = realCatalogue.superseded();
    expect(formatModelName(superseded.ref)).toBe(superseded.successor.row.name);
  });

  it("title-cases an id the catalogue does not know, and says AI for none", () => {
    expect(formatModelName("custom/my-local-model")).toBe("My Local Model");
    expect(formatModelName(undefined)).toBe("AI");
    expect(formatModelName("  ")).toBe("AI");
  });
});

describe("resolveTlonOriginatingTo", () => {
  it("uses the sender ship for direct messages and the channel for group messages", () => {
    expect(resolveTlonOriginatingTo({ isGroup: false, senderShip: "~zod" })).toBe("tlon:~zod");
    expect(
      resolveTlonOriginatingTo({
        isGroup: true,
        groupChannel: "chat/~host/general",
        senderShip: "~zod",
      }),
    ).toBe("tlon:chat/~host/general");
  });
});
