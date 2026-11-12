import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { __testing, createGrokWebSearchProvider } from "./grok-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// A provider's web-search default is its catalogue row tagged for it, found by that fact.
const webSearchDefault = (provider: string) =>
  realCatalogue.where(
    `a ${provider} row that is the web-search default`,
    (row) => row.provider === provider && (row.defaultFor ?? []).includes("web-search"),
  );

const CONNECTION_KEY = "fixture-xai-connection-key"; // secret-scan-ok: inert fixture

describe("grok web search provider helpers", () => {
  it("resolves grok scoped defaults", () => {
    expect(__testing.resolveGrokModel()).toBe(webSearchDefault("xai").id);
    expect(__testing.resolveGrokInlineCitations()).toBe(false);
  });

  it("reads grok-specific overrides from scoped config", () => {
    expect(__testing.resolveGrokModel({ model: "xai/grok-4-fast" })).toBe("xai/grok-4-fast");
    expect(__testing.resolveGrokInlineCitations({ inlineCitations: true })).toBe(true);
  });
});

// Grok search stays unregistered (bundled-web-search-ids.ts); when it is
// registered it runs on the xAI connection like every other search provider.
describe("grok web search runs on the xAI connection", () => {
  afterEach(() => {
    restoreWireFetch();
    vi.unstubAllEnvs();
  });

  it("declares the xAI connection and calls the connection's /responses with its key, never XAI_API_KEY", async () => {
    vi.stubEnv("XAI_API_KEY", "fixture-xai-environment-key"); // secret-scan-ok: inert fixture
    const provider = createGrokWebSearchProvider();
    expect(provider.connection).toBe("xai");
    const calls = installWireFetch({ output_text: "ok", citations: [] });
    await provider
      .createTool({ config: {}, searchConfig: { grok: { apiKey: "fixture-grok-config-key" } } }) // secret-scan-ok: inert fixture
      ?.execute({ query: "grok connection" }, { apiKey: CONNECTION_KEY, baseUrl: "https://api.x.ai/v1/" }); // secret-scan-ok: inert fixture or the connection's key passed on

    expect(calls[0]?.url).toBe("https://api.x.ai/v1/responses");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${CONNECTION_KEY}`);
  });
});
