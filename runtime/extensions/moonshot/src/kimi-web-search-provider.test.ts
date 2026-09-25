import { afterEach, describe, expect, it, vi } from "vitest";
import { withFetchPreconnect } from "../../../test/helpers/extensions/fetch-mock.js";
import { __testing, createKimiWebSearchProvider } from "./kimi-web-search-provider.js";

// Response fixtures BUILT FROM MOONSHOT'S DOCS, not recorded from a live call
// (no key reaches a lane). Read 2026-09-25:
// - Basic: the "Response Example" of https://platform.kimi.ai/docs/api/tools-search
// - Pro: the "Response Example" of https://platform.kimi.ai/docs/api/tools-search-pro
// - errors: the "Error Codes" tables and the ErrorResponse schema on both pages.
const DOC_BASIC_RESPONSE = {
  search_results: [
    {
      authority: "S",
      date: "2026-06-01",
      icon: "https://platform.kimi.ai/favicon.ico",
      mime: "text/html",
      site_name: "Kimi API Open Platform",
      snippet: "Documentation entry of the Kimi API open platform.",
      text: "",
      title: "API Overview - Kimi API Open Platform",
      url: "https://platform.kimi.ai/docs/api/overview",
    },
  ],
};

const DOC_PRO_RESPONSE = {
  search_results: [
    {
      authority: "S",
      date: "2026-06-01",
      icon: "https://platform.kimi.ai/favicon.ico",
      mime: "text/html",
      site_name: "Kimi API Open Platform",
      snippet: "Documentation entry of the Kimi API open platform.",
      title: "API Overview - Kimi API Open Platform",
      url: "https://platform.kimi.ai/docs/api/overview",
      chunks: [
        {
          text: "The Kimi API provides chat completions, files, and batch endpoints, compatible with OpenAI and Anthropic protocols.",
          score: 1.23,
        },
      ],
    },
  ],
};

// The Pro schema's field set with values of our own: the empty strings the docs
// say stand for "no data", chunks out of score order, and a repeated URL.
const DOC_SHAPED_PRO_EDGE_CASES = {
  search_results: [
    {
      authority: "",
      date: "",
      icon: "",
      mime: "text/html",
      site_name: "",
      snippet: "First snippet.",
      title: "First",
      url: "https://first.example.com/a",
      chunks: [
        { text: "weaker passage", score: 0.4 },
        { text: "", score: 2 },
        { text: "stronger passage", score: 1.7 },
      ],
    },
    {
      authority: "S",
      date: "2026-09-01",
      icon: "",
      mime: "text/html",
      site_name: "Second Site",
      snippet: "",
      title: "Second",
      url: "https://second.example.com/b",
      chunks: [],
    },
    {
      authority: "S",
      date: "2026-09-02",
      icon: "",
      mime: "text/html",
      site_name: "First Site",
      snippet: "The same page again.",
      title: "First again",
      url: "https://first.example.com/a",
      chunks: [],
    },
  ],
};

const DOC_LIMIT_ERROR = { error: { message: "limit must be between 1 and 20", type: "invalid_request" } };

const TEST_KEY = "kimi-test-key"; // pragma: allowlist secret

type FetchCall = { url: string; init: RequestInit };

function installFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init: init ?? {} });
    const text = body === undefined ? "" : JSON.stringify(body);
    return new Response(text || null, {
      status,
      headers: { "content-type": "application/json", "x-msh-track-id": "track-fixture", ...headers },
    });
  });
  global.fetch = withFetchPreconnect(mock);
  return calls;
}

function kimiTool(kimi: Record<string, unknown> = {}) {
  const tool = createKimiWebSearchProvider().createTool({
    searchConfig: { provider: "kimi", kimi: { apiKey: TEST_KEY, ...kimi } },
  });
  if (!tool) {
    throw new Error("the Kimi provider made no tool");
  }
  return tool;
}

function sentBody(call: FetchCall | undefined): Record<string, unknown> {
  const body = call?.init.body;
  return JSON.parse(typeof body === "string" ? body : "{}") as Record<string, unknown>;
}

function sentHeaders(call: FetchCall | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(call?.init.headers).entries());
}

describe("kimi web search provider", () => {
  const priorFetch = global.fetch;

  afterEach(() => {
    global.fetch = priorFetch;
    vi.unstubAllEnvs();
  });

  it("searches with Pro by default: one POST, the documented body, bearer auth, and no model", async () => {
    const calls = installFetch(200, DOC_PRO_RESPONSE);
    const payload = await kimiTool({ model: "a-model-the-api-ignores" }).execute({ query: "kimi pro default" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.moonshot.ai/v1/tools/search_pro");
    expect(calls[0]?.init.method).toBe("POST");
    expect(sentHeaders(calls[0])).toMatchObject({
      authorization: `Bearer ${TEST_KEY}`,
      "content-type": "application/json",
    });
    expect(sentBody(calls[0])).toEqual({ text_query: "kimi pro default", limit: 5, timeout_seconds: 30 });

    expect(payload).toMatchObject({ provider: "kimi", mode: "pro", count: 1 });
    expect(payload).not.toHaveProperty("model");
    const [result] = payload.results as Array<Record<string, unknown>>;
    expect(result).toMatchObject({
      url: "https://platform.kimi.ai/docs/api/overview",
      published: "2026-06-01",
      siteName: "Kimi API Open Platform",
    });
    expect(result?.title).toContain("API Overview - Kimi API Open Platform");
    expect(result?.description).toContain("Documentation entry of the Kimi API open platform.");
    expect(result?.snippets).toEqual([expect.stringContaining("The Kimi API provides chat completions")]);
    expect(payload.citations).toEqual(["https://platform.kimi.ai/docs/api/overview"]);
  });

  it("wraps every text field as untrusted web content", async () => {
    installFetch(200, DOC_PRO_RESPONSE);
    const payload = await kimiTool().execute({ query: "kimi wrapping" });
    const [result] = payload.results as Array<{ title: string; description: string; snippets: string[] }>;
    const plainTitle = DOC_PRO_RESPONSE.search_results[0]?.title ?? "";

    expect(payload.externalContent).toEqual({ untrusted: true, source: "web_search", provider: "kimi", wrapped: true });
    expect(result?.title).not.toBe(plainTitle);
    for (const text of [result?.title, result?.description, ...(result?.snippets ?? [])]) {
      expect(text).toContain("<<<EXTERNAL_UNTRUSTED_CONTENT");
    }
  });

  it("searches with Basic when the mode asks for it, and returns snippets only", async () => {
    const calls = installFetch(200, DOC_BASIC_RESPONSE);
    const payload = await kimiTool({ mode: "basic" }).execute({ query: "kimi basic mode", count: 3 });

    expect(calls[0]?.url).toBe("https://api.moonshot.ai/v1/tools/search");
    expect(sentBody(calls[0])).toEqual({ text_query: "kimi basic mode", limit: 3, timeout_seconds: 30 });
    expect(payload).toMatchObject({ mode: "basic", count: 1 });
    const [result] = payload.results as Array<Record<string, unknown>>;
    expect(result).not.toHaveProperty("snippets");
    expect(result?.description).toContain("Documentation entry of the Kimi API open platform.");
  });

  it("returns no results, and no citations, when nothing matches", async () => {
    installFetch(200, { search_results: [] });
    const payload = await kimiTool().execute({ query: "kimi nothing matches" });
    expect(payload).toMatchObject({ count: 0, results: [], citations: [] });
  });

  it("reports an API error with its status, Moonshot's message and the track id", async () => {
    installFetch(400, DOC_LIMIT_ERROR);
    await expect(kimiTool().execute({ query: "kimi bad request" })).rejects.toThrow(
      /Kimi search API error \(400\).*limit must be between 1 and 20.*track id: track-fixture/,
    );
  });

  it("says which key a 401 needs, since Moonshot sends it with no body", async () => {
    installFetch(401, undefined);
    const failure = kimiTool()
      .execute({ query: "kimi wrong platform key" })
      .catch((error: unknown) => String(error));
    const message = await failure;
    expect(message).toContain("Kimi search API error (401)");
    expect(message).toContain("Kimi Open Platform API key");
    expect(message).toContain("a Kimi Code key does not work");
    expect(message).toContain("https://platform.kimi.ai/console/api-keys");
  });

  it("without a key, names the key it needs and where to get one, and makes no call", async () => {
    vi.stubEnv("MOONSHOT_API_KEY", "");
    const calls = installFetch(200, DOC_PRO_RESPONSE);
    const tool = createKimiWebSearchProvider().createTool({ searchConfig: { provider: "kimi" } });
    const payload = await tool?.execute({ query: "kimi no key" });

    expect(calls).toHaveLength(0);
    expect(payload).toMatchObject({ error: "missing_kimi_api_key" });
    expect(payload?.message).toContain("Kimi Open Platform API key");
    expect(payload?.message).toContain("https://platform.kimi.ai/console/api-keys");
    expect(payload?.message).toContain("Kimi Code");
  });

  it("maps results: Pro passages best first, empty fields dropped, the host when no site name", () => {
    expect(__testing.mapKimiResults(DOC_SHAPED_PRO_EDGE_CASES)).toEqual([
      {
        title: "First",
        url: "https://first.example.com/a",
        description: "First snippet.",
        published: undefined,
        siteName: "first.example.com",
        snippets: ["stronger passage", "weaker passage"],
      },
      {
        title: "Second",
        url: "https://second.example.com/b",
        description: "",
        published: "2026-09-01",
        siteName: "Second Site",
        snippets: [],
      },
      {
        title: "First again",
        url: "https://first.example.com/a",
        description: "The same page again.",
        published: "2026-09-02",
        siteName: "First Site",
        snippets: [],
      },
    ]);
    expect(__testing.mapKimiResults({})).toEqual([]);
  });

  it("cites each result URL once", () => {
    expect(__testing.extractKimiCitations(DOC_SHAPED_PRO_EDGE_CASES)).toEqual([
      "https://first.example.com/a",
      "https://second.example.com/b",
    ]);
    expect(__testing.extractKimiCitations({ search_results: [{ url: " " }] })).toEqual([]);
  });

  it("resolves the mode, base URL and endpoint, a China base URL included", () => {
    expect(__testing.resolveKimiMode()).toBe("pro");
    expect(__testing.resolveKimiMode({ mode: " Basic " })).toBe("basic");
    expect(__testing.resolveKimiMode({ mode: "unknown" })).toBe("pro");
    expect(__testing.resolveKimiBaseUrl()).toBe("https://api.moonshot.ai/v1");
    expect(__testing.resolveKimiEndpoint("https://api.moonshot.cn/v1/", "pro")).toBe(
      "https://api.moonshot.cn/v1/tools/search_pro",
    );
    expect(
      __testing.resolveKimiEndpoint(__testing.resolveKimiBaseUrl({ baseUrl: "https://api.moonshot.cn/v1" }), "basic"),
    ).toBe("https://api.moonshot.cn/v1/tools/search");
  });

  it("keeps the timeout inside Moonshot's 1 to 60 seconds", () => {
    expect(__testing.buildKimiSearchBody({ query: "q", count: 10, timeoutSeconds: 90 })).toEqual({
      text_query: "q",
      limit: 10,
      timeout_seconds: 60,
    });
    expect(__testing.buildKimiSearchBody({ query: "q", count: 1, timeoutSeconds: 0.5 }).timeout_seconds).toBe(1);
  });
});
