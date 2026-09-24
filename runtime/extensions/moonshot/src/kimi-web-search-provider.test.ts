import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { __testing } from "./kimi-web-search-provider.js";

// A provider's web-search default is its catalogue row tagged for it, found by that fact.
const webSearchDefault = (provider: string) =>
  realCatalogue.where(
    `a ${provider} row that is the web-search default`,
    (row) => row.provider === provider && (row.defaultFor ?? []).includes("web-search"),
  );

describe("kimi web search provider", () => {
  it("uses configured model and base url overrides with sane defaults", () => {
    expect(__testing.resolveKimiModel()).toBe(webSearchDefault("moonshot").id);
    expect(__testing.resolveKimiModel({ model: "operator-own-kimi" })).toBe("operator-own-kimi");
    expect(__testing.resolveKimiBaseUrl()).toBe("https://api.moonshot.ai/v1");
    expect(__testing.resolveKimiBaseUrl({ baseUrl: "https://kimi.example/v1" })).toBe("https://kimi.example/v1");
  });

  it("extracts unique citations from search results and tool call arguments", () => {
    expect(
      __testing.extractKimiCitations({
        search_results: [{ url: "https://a.test" }, { url: "https://b.test" }],
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    arguments: JSON.stringify({
                      url: "https://a.test",
                      search_results: [{ url: "https://c.test" }],
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    ).toEqual(["https://a.test", "https://b.test", "https://c.test"]);
  });
});
