import { describe, expect, it } from "vitest";
import { KNOWN_PROVIDERS, type KnownProvider, knownProviderCardProblems } from "./known-providers.js";

const entry = (endpoints: Array<{ label: string; baseUrl: string }>): KnownProvider => ({
  id: "easy-fixture-regions",
  displayName: "Fixture Regions",
  type: "openai_compat",
  api: "openai-completions",
  baseUrl: "https://one.fixture.invalid/v1",
  curated: true,
  card: {
    auth: "api_key",
    description: "A fixture provider with regional keys",
    keyPlaceholder: "fixture-...",
    keyHelp: { url: "https://fixture.invalid/keys", linkText: "Create a key" },
    endpoints,
  },
});

describe("a connect card's regional endpoints", () => {
  it("hold for every provider in the registry", () => {
    expect(Object.values(KNOWN_PROVIDERS).flatMap(knownProviderCardProblems)).toEqual([]);
  });

  it("pass when they include the entry's own endpoint, all https, labels distinct", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "Region two", baseUrl: "https://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual([]);
  });

  it("fail without the entry's own endpoint, which the card chooses by default", () => {
    expect(
      knownProviderCardProblems(entry([{ label: "Region two", baseUrl: "https://two.fixture.invalid/v1" }])),
    ).toEqual([
      "easy-fixture-regions: card.endpoints does not include the entry's own baseUrl https://one.fixture.invalid/v1",
    ]);
  });

  it("fail on an endpoint that is not https", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "Region two", baseUrl: "http://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual(['easy-fixture-regions: endpoint "Region two" is not https (http://two.fixture.invalid/v1)']);
  });

  it("fail on two endpoints with one label, in any case", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "region ONE", baseUrl: "https://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual(['easy-fixture-regions: two endpoints are labelled "region one"']);
  });
});
