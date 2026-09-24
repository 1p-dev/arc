import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { __testing } from "./gemini-web-search-provider.js";

describe("gemini web search provider", () => {
  it("prefers scoped configured api keys over environment fallbacks", () => {
    expect(
      __testing.resolveGeminiApiKey({
        apiKey: "gemini-secret",
      }),
    ).toBe("gemini-secret");
  });

  it("falls back to the catalogue's Google row for web search when unset or blank", () => {
    const tagged = realCatalogue.where(
      "a google row that is the web-search default",
      (row) => row.provider === "google" && (row.defaultFor ?? []).includes("web-search"),
    );
    expect(__testing.resolveGeminiModel()).toBe(tagged.id);
    expect(__testing.resolveGeminiModel({ model: "  " })).toBe(tagged.id);
    // A configured model is sent as the catalogue's current id for it.
    const superseded = realCatalogue.superseded("google");
    expect(__testing.resolveGeminiModel({ model: superseded.id })).toBe(superseded.successor.id);
    expect(__testing.resolveGeminiModel({ model: "operator-own-gemini" })).toBe("operator-own-gemini");
  });
});
