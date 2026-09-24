import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { __testing } from "./grok-web-search-provider.js";

// A provider's web-search default is its catalogue row tagged for it, found by that fact.
const webSearchDefault = (provider: string) =>
  realCatalogue.where(
    `a ${provider} row that is the web-search default`,
    (row) => row.provider === provider && (row.defaultFor ?? []).includes("web-search"),
  );

describe("grok web search provider helpers", () => {
  it("prefers configured api keys and resolves grok scoped defaults", () => {
    expect(__testing.resolveGrokApiKey({ apiKey: "xai-secret" })).toBe("xai-secret");
    expect(__testing.resolveGrokModel()).toBe(webSearchDefault("xai").id);
    expect(__testing.resolveGrokInlineCitations()).toBe(false);
  });

  it("reads grok-specific overrides from scoped config", () => {
    expect(__testing.resolveGrokModel({ model: "xai/grok-4-fast" })).toBe("xai/grok-4-fast");
    expect(__testing.resolveGrokInlineCitations({ inlineCitations: true })).toBe(true);
  });
});
