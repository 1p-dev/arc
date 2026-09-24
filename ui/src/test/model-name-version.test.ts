import { describe, expect, it } from "vitest";
import { displayModelName, prettifyModelId } from "@/components/modelProviders";
import { fixtureModel } from "@/test/helpers/models";

/**
 * A title derived from a raw id, for a row whose name is only its id (a model
 * a provider's live listing returned). The ids here are made up: this is a
 * string transform, and it must not know any model family.
 *
 * A version number split across two hyphens is still one number. Read as
 * separate tokens it renders "Family 5 1", which names nothing anyone
 * recognises.
 */
describe("prettifyModelId version parts", () => {
  it("joins a hyphen-split version", () => {
    expect(prettifyModelId("fixture-chat-5-1")).toBe("Fixture Chat 5.1");
    expect(prettifyModelId("family-2-5-72b")).toBe("Family 2.5 72b");
  });

  it("joins at most one pair, and only the first", () => {
    // A second pair later in the id is a build stamp or a size, not a second
    // version number.
    expect(prettifyModelId("model-1-2-3-4")).toBe("Model 1 2 3 4");
  });

  it("leaves a version that already carries its dot", () => {
    expect(prettifyModelId("abc-5.3-coder")).toBe("ABC 5.3 Coder");
  });

  it("does not turn a dated snapshot into a version", () => {
    // A year is not a version part, and the day/month pair that follows it
    // must not be joined either. The "X 1" spacing is this helper's long-
    // standing letter-then-digit rule, untouched here.
    expect(prettifyModelId("x1-2024-12-17")).toBe("X 1 2024 12 17");
  });

  it("leaves single-number names alone", () => {
    expect(prettifyModelId("family3")).toBe("Family 3");
  });

  it("uppercases a short word as an initialism, with no list of family names", () => {
    expect(prettifyModelId("abc-oss:20b")).toBe("ABC OSS 20B");
  });
});

describe("displayModelName", () => {
  it("shows the catalogue's name, for every provider", () => {
    const row = fixtureModel("api-flagship");
    expect(displayModelName(row)).toBe(row.name);
  });

  it("derives a title from the id only when the name is the id", () => {
    const row = { ...fixtureModel("api-mini"), name: "fixture-chat-5-1", id: "fixture-chat-5-1" };
    expect(displayModelName(row)).toBe("Fixture Chat 5.1");
  });
});
