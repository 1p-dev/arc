/**
 * `models` action `levels`: the targeted read an agent makes before writing a
 * level on a chain entry or a session. A live catalogue row answers from its
 * effort surface and the instance's configured default; a model the live
 * catalogue does not carry still answers from the curated surface, marked as
 * not live; a bare id that matches nothing says so. Fake-provider ids
 * (router-testing: never a curated id).
 */
import { describe, expect, it } from "vitest";
import { describeModelLevels } from "./models.js";

const catalog = [
  {
    id: "echo-32k",
    name: "Echo 32k",
    provider: "player-one-dev-fake",
    effort: { levels: ["off", "low", "high"], native: "off", default: "low", note: "fake" },
    configuredEffort: "high",
  },
  { id: "echo-64k", name: "Echo 64k", provider: "player-one-dev-fake" },
];

describe("describeModelLevels", () => {
  it("reads a live row's levels, defaults and note", () => {
    expect(describeModelLevels(catalog, "player-one-dev-fake/echo-32k")).toEqual({
      model: "player-one-dev-fake/echo-32k",
      name: "Echo 32k",
      levels: ["off", "low", "high"],
      catalogueDefault: "low",
      native: "off",
      configuredDefault: "high",
      note: "fake",
    });
  });

  it("accepts a unique bare id and answers an empty surface honestly", () => {
    expect(describeModelLevels(catalog, "echo-64k")).toMatchObject({
      model: "player-one-dev-fake/echo-64k",
      levels: [],
      catalogueDefault: null,
      configuredDefault: null,
    });
  });

  it("falls back to the curated surface for a qualified ref the live catalogue lacks", () => {
    const answer = describeModelLevels(catalog, "player-one-dev-fake/echo-128k");
    expect(answer).toMatchObject({ model: "player-one-dev-fake/echo-128k", catalogueStatus: "not_live" });
    expect(Array.isArray((answer as { levels?: string[] }).levels)).toBe(true);
  });

  it("says when a bare id matches nothing", () => {
    expect(describeModelLevels(catalog, "nothing-here")).toMatchObject({ model: "nothing-here" });
    expect((describeModelLevels(catalog, "nothing-here") as { error?: string }).error).toContain("not in the live");
  });
});
