import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { resolvePromptAndModelOverride } from "./media-tool-shared.js";

// The image and pdf tools read a per-call `model` through this one helper. The
// model reaches dispatch with no pin, chain or config pass, so the helper sends
// the catalogue's current id for it. Rows are found by what they are.
describe("resolvePromptAndModelOverride", () => {
  const override = (model: unknown) => resolvePromptAndModelOverride({ model }, "default prompt").modelOverride;

  it("sends a superseded provider/model as its successor", () => {
    const superseded = realCatalogue.superseded();
    const successor = realCatalogue.successorOf(superseded.ref);
    expect(override(` ${superseded.ref} `)).toBe(`${superseded.provider}/${successor?.id}`);
  });

  it("leaves a current ref, a bare id and an unknown ref as written", () => {
    const row = realCatalogue.recommended("google");
    expect(override(row.ref)).toBe(row.ref);
    expect(override(row.id)).toBe(row.id);
    expect(override("player-one-operator/own-model")).toBe("player-one-operator/own-model");
    expect(override("")).toBeUndefined();
    expect(override(7)).toBeUndefined();
  });

  it("keeps the prompt handling as it was", () => {
    expect(resolvePromptAndModelOverride({ prompt: "  look  " }, "default prompt").prompt).toBe("look");
    expect(resolvePromptAndModelOverride({}, "default prompt").prompt).toBe("default prompt");
  });
});
