import { describe, expect, it } from "vitest";
import { dataTermsLinks, parseProviderLinks, safeExternalUrl } from "@/lib/provider-links";
import { fixtureModel, fixtureProviderLinks } from "@/test/helpers/models";

/**
 * A provider's page links (lib/provider-links.ts), read from the wire: the
 * catalogue file's links, which the gateway puts on `providers.available` and
 * `onboard.status` rows. The fixture provider player-one-fixture-l9 declares every
 * link, on the reserved `.example` domain.
 */

const linked = fixtureModel("links-default").provider;
const pages = fixtureProviderLinks(linked) as Record<string, string>;

describe("a link the operator can follow", () => {
  it("is an absolute https URL with no user name or password, taken as it is", () => {
    expect(safeExternalUrl("https://status.fixture.example/incidents?page=2#now")).toBe(
      "https://status.fixture.example/incidents?page=2#now",
    );
    for (const refused of [
      "http://status.fixture.example/",
      "javascript:alert(1)",
      "data:text/html,hi",
      "/status",
      "https://user:secret@status.fixture.example/",
      " https://status.fixture.example/",
      "",
      42,
      undefined,
    ]) {
      expect(safeExternalUrl(refused), String(refused)).toBeUndefined();
    }
  });
});

describe("reading a provider's links", () => {
  it("keeps every link the UI knows, and leaves the models endpoint out as the gateway does", () => {
    expect(parseProviderLinks(pages)).toEqual(pages);
    expect(pages).not.toHaveProperty("modelsEndpoint");
  });

  it("drops a link it does not know and a link that is not a safe URL, and reads nothing left as none", () => {
    expect(
      parseProviderLinks({ status: pages.status, billing: "https://fixture.example/billing", terms: "javascript:alert(1)" }),
    ).toEqual({ status: pages.status });
    expect(parseProviderLinks({ terms: "http://fixture.example/terms" })).toBeUndefined();
    expect(parseProviderLinks("https://fixture.example/")).toBeUndefined();
    expect(parseProviderLinks(undefined)).toBeUndefined();
  });
});

describe("the data-terms box's links, by the kind of connection", () => {
  it("are the API account's terms and data page for an API key", () => {
    expect(dataTermsLinks(pages, "api_key")).toEqual({ terms: pages.terms, dataUse: pages.dataUse });
  });

  it("are the subscription's pair for a sign-in, and the plain pair where the provider has no second one", () => {
    expect(dataTermsLinks(pages, "subscription")).toEqual({
      terms: pages.subscriptionTerms,
      dataUse: pages.subscriptionDataUse,
    });
    expect(dataTermsLinks({ terms: pages.terms, dataUse: pages.dataUse }, "subscription")).toEqual({
      terms: pages.terms,
      dataUse: pages.dataUse,
    });
  });

  it("are none for a custom endpoint, or a provider that declares none", () => {
    expect(dataTermsLinks(pages, "custom_endpoint")).toEqual({});
    expect(dataTermsLinks(undefined, "api_key")).toEqual({});
    expect(dataTermsLinks({ status: pages.status }, "api_key")).toEqual({});
  });
});
