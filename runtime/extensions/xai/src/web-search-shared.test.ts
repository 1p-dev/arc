import { describe, expect, it } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { __testing } from "./web-search-shared.js";

describe("xai web search shared helpers", () => {
  it("defaults to the catalogue's xAI row for web search, with inline citations off", () => {
    const tagged = realCatalogue.where(
      "an xai row that is the web-search default",
      (row) => row.provider === "xai" && (row.defaultFor ?? []).includes("web-search"),
    );
    expect(__testing.resolveXaiWebSearchModel()).toBe(tagged.id);
    expect(__testing.resolveXaiInlineCitations()).toBe(false);
  });

  it("refuses rather than guessing when no catalogue row is xAI's web-search default", () => {
    // The fixture catalogue has no xAI rows at all.
    const restore = installFixtureCatalogue();
    try {
      expect(() => __testing.resolveXaiWebSearchModel()).toThrow(/no xAI model for web search/);
      expect(__testing.resolveXaiWebSearchModel({ grok: { model: "operator-own-grok" } })).toBe("operator-own-grok");
    } finally {
      restore();
    }
  });

  it("reads grok-scoped overrides for model and inline citations", () => {
    const searchConfig = {
      grok: {
        model: "xai/grok-4-fast",
        inlineCitations: true,
      },
    };

    expect(__testing.resolveXaiWebSearchModel(searchConfig)).toBe("xai/grok-4-fast");
    expect(__testing.resolveXaiInlineCitations(searchConfig)).toBe(true);
  });

  it("extracts text and deduplicated citations from response output", () => {
    expect(
      __testing.extractXaiWebSearchContent({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "hello",
                annotations: [
                  { type: "url_citation", url: "https://a.test" },
                  { type: "url_citation", url: "https://a.test" },
                ],
              },
            ],
          },
        ],
      }),
    ).toEqual({
      text: "hello",
      annotationCitations: ["https://a.test"],
    });
  });

  it("builds wrapped payloads with optional inline citations", () => {
    expect(
      __testing.buildXaiWebSearchPayload({
        query: "q",
        provider: "grok",
        model: "grok-4-fast",
        tookMs: 12,
        content: "body",
        citations: ["https://a.test"],
      }),
    ).toMatchObject({
      query: "q",
      provider: "grok",
      model: "grok-4-fast",
      tookMs: 12,
      citations: ["https://a.test"],
      externalContent: expect.objectContaining({ wrapped: true }),
    });
  });
});
