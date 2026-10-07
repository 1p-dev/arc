import { describe, expect, it } from "vitest";
import { actionLabel, pressPreviewText } from "./preview";

describe("the composer's preview line for a press", () => {
  it("names the action alone when it carries no values", () => {
    expect(pressPreviewText("confirm")).toBe("Confirm");
    expect(pressPreviewText("confirm", {})).toBe("Confirm");
    expect(pressPreviewText("book-hotel")).toBe("Book hotel");
    expect(actionLabel("")).toBe("Answer");
  });

  it("shows one value bare and several as key and value", () => {
    expect(pressPreviewText("choose", { choice: "Hotel A" })).toBe("Choose: Hotel A");
    expect(pressPreviewText("submit", { answers: { name: "Ada", role: "dev" } })).toBe("Submit: name: Ada, role: dev");
    expect(pressPreviewText("submit", { tags: ["a", "b"], on: true, n: 3 })).toBe("Submit: tags: a, b, on: true, n: 3");
  });

  it("never shows a vault reference's id, and caps the line", () => {
    expect(pressPreviewText("submit", { key: { source: "vault", id: "vault-12345" } })).toBe("Submit: secret");
    const long = pressPreviewText("submit", { text: "x".repeat(500) });
    expect(long.length).toBe(200);
    expect(long.endsWith("…")).toBe(true);
  });
});
