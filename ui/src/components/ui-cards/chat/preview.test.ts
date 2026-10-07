import { describe, expect, it } from "vitest";
import { pressPreviewText } from "./preview";

describe("the composer's preview for a press, the runtime's readable lines", () => {
  it("writes the title and the action, then one line per value", () => {
    expect(pressPreviewText("Delete the draft?", "confirm")).toBe("Delete the draft?: confirm");
    expect(pressPreviewText("Choose a plan", "choose", { plan: "pro", seats: 5 })).toBe("Choose a plan: choose\nplan: pro\nseats: 5");
  });

  it("folds newlines, escapes a < and joins a list, as the runtime does", () => {
    expect(pressPreviewText("T", "a", { note: "one\ntwo <b>", tags: ["x", "y"], on: true })).toBe("T: a\nnote: one two &lt;b>\ntags: x, y\non: true");
  });

  it("never shows a vault reference's id, and caps the text", () => {
    expect(pressPreviewText("T", "a", { key: { source: "vault", id: "vault-12345" } })).toBe("T: a\nkey: secret");
    const long = pressPreviewText("T", "a", { text: "x".repeat(2000) });
    expect(long.length).toBe(600);
    expect(long.endsWith("…")).toBe(true);
  });
});
