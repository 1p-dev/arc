import { describe, expect, it } from "vitest";
import { KNOWN_PROVIDERS } from "./known-providers.js";
import { rowWire } from "./row-wire.js";

/**
 * #164, the curated row owns its wire (operator ruling, 22 Nov 2026): a connection's API or base URL replaces a
 * catalogue row's only when the operator chose it, never when it is the default its KNOWN_PROVIDERS entry filled in.
 * The real resolution of every row of the multi-wire providers is `pi-model-discovery.row-owns-wire.test.ts`.
 */

/** The connection Accounts stores for a built-in provider, now and in every older build: its entry's API and base URL. */
function storedOnAccounts(id: string): { api?: string; baseUrl: string } {
  const known = KNOWN_PROVIDERS[id];
  return { api: known.api, baseUrl: known.baseUrl };
}

function wirePath(id: string, api: string): string {
  const path = KNOWN_PROVIDERS[id].baseUrlByApi?.[api];
  if (!path) {
    throw new Error(`${id} has no path of its own for ${api}`);
  }
  return path;
}

describe("the wire a built-in provider's row is sent on, connected on Accounts", () => {
  it("is the row's own, at the path its entry gives that wire (OpenCode Zen's Claude rows)", () => {
    const messages = wirePath("opencode", "anthropic-messages");
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages", baseUrl: messages },
        connection: storedOnAccounts("opencode"),
      }),
    ).toEqual({ api: "anthropic-messages", baseUrl: messages });
  });

  it("is the row's own at the connection's base URL when its wire has no path of its own", () => {
    const connection = storedOnAccounts("opencode");
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "openai-responses", baseUrl: connection.baseUrl },
        connection,
      }),
    ).toEqual({ api: "openai-responses", baseUrl: connection.baseUrl });
  });

  it("is Chat Completions under /v1 for Vercel AI Gateway's GPT rows, whose entry names Anthropic Messages", () => {
    const completions = wirePath("vercel-ai-gateway", "openai-completions");
    expect(
      rowWire({
        provider: "vercel-ai-gateway",
        row: { api: "openai-completions", baseUrl: completions },
        connection: storedOnAccounts("vercel-ai-gateway"),
      }),
    ).toEqual({ api: "openai-completions", baseUrl: completions });
  });

  it("reads the entry's base URL with a trailing slash, or its host in other case, as the default too", () => {
    const messages = wirePath("opencode", "anthropic-messages");
    const connection = storedOnAccounts("opencode");
    const upperHost = connection.baseUrl.replace("opencode.ai", "OpenCode.AI");
    for (const baseUrl of [`${connection.baseUrl}/`, upperHost]) {
      expect(
        rowWire({
          provider: "opencode",
          row: { api: "anthropic-messages", baseUrl: messages },
          connection: { ...connection, baseUrl },
        }).baseUrl,
        baseUrl,
      ).toBe(messages);
    }
  });

  it("reads a path in other case as another base URL: a path's case is the server's", () => {
    const connection = storedOnAccounts("opencode");
    const otherPath = connection.baseUrl.replace("/zen/v1", "/ZEN/v1");
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages", baseUrl: wirePath("opencode", "anthropic-messages") },
        connection: { ...connection, baseUrl: otherPath },
      }).baseUrl,
    ).toBe(otherPath.replace(/\/v1$/, ""));
  });

  it("is the row's own when the connection holds the API an older build copied in (GitHub Copilot's Responses)", () => {
    const connection = { api: "openai-responses", baseUrl: KNOWN_PROVIDERS["github-copilot"].baseUrl };
    expect(rowWire({ provider: "github-copilot", row: { api: "openai-completions" }, connection }).api).toBe(
      "openai-completions",
    );
  });
});

describe("what the operator chose still applies", () => {
  it("an API other than the entry's replaces every row's, at that wire's base URL", () => {
    const connection = { ...storedOnAccounts("opencode"), api: "openai-responses" };
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages", baseUrl: wirePath("opencode", "anthropic-messages") },
        connection,
      }),
    ).toEqual({ api: "openai-responses", baseUrl: connection.baseUrl });
  });

  it("a base URL other than the entry's (a proxy) is where every row goes, a wire's own path moved with it", () => {
    const proxy = "https://proxy.example.com/opencode/zen/v1";
    const viaProxy = (api: string) =>
      rowWire({ provider: "opencode", row: { api }, connection: { ...storedOnAccounts("opencode"), baseUrl: proxy } });
    // Entry: Chat Completions and Responses at /zen/v1, Messages at /zen. Through the proxy, the same.
    expect(viaProxy("openai-responses")).toEqual({ api: "openai-responses", baseUrl: proxy });
    expect(viaProxy("anthropic-messages")).toEqual({
      api: "anthropic-messages",
      baseUrl: "https://proxy.example.com/opencode/zen",
    });
  });

  it("a proxy for Vercel AI Gateway keeps Chat Completions under /v1 of it", () => {
    const proxy = "https://gateway.example.com/vercel";
    expect(
      rowWire({
        provider: "vercel-ai-gateway",
        row: { api: "openai-completions" },
        connection: { ...storedOnAccounts("vercel-ai-gateway"), baseUrl: proxy },
      }).baseUrl,
    ).toBe(`${proxy}/v1`);
  });

  it("a base URL a wire's path cannot be placed on is used as it is", () => {
    const bare = "https://proxy.example.com";
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages" },
        connection: { ...storedOnAccounts("opencode"), baseUrl: bare },
      }).baseUrl,
    ).toBe(bare);
  });

  it("an API a config row names for this one model wins, and its path comes with it", () => {
    const wire = rowWire({
      provider: "opencode",
      row: { api: "openai-responses", baseUrl: KNOWN_PROVIDERS.opencode.baseUrl },
      connection: storedOnAccounts("opencode"),
      modelApi: "anthropic-messages",
    });
    expect(wire).toEqual({ api: "anthropic-messages", baseUrl: wirePath("opencode", "anthropic-messages") });
  });

  it("the region a connection stored is where every row goes (Kimi Code, China)", () => {
    const china = KNOWN_PROVIDERS.kimi.card?.endpoints?.find((endpoint) => endpoint.label === "China")?.baseUrl;
    expect(china).toBeDefined();
    const wire = rowWire({
      provider: "kimi",
      row: { api: "anthropic-messages", baseUrl: "https://registration.example.com/coding/" },
      connection: { ...storedOnAccounts("kimi"), baseUrl: china },
    });
    expect(wire).toEqual({ api: "anthropic-messages", baseUrl: china });
  });

  it("a custom provider's API and base URL are the wire of every model it serves", () => {
    expect(
      rowWire({
        provider: "player-one-fixture-custom",
        row: { api: "openai-responses", baseUrl: "https://registered.example.com/v1" },
        connection: { api: "openai-completions", baseUrl: "https://custom.example.com/v1" },
      }),
    ).toEqual({ api: "openai-completions", baseUrl: "https://custom.example.com/v1" });
  });

  it("a built-in provider whose models are discovered live takes its connection's API as before (Groq)", () => {
    expect(KNOWN_PROVIDERS.groq.curated).toBe(false);
    expect(
      rowWire({
        provider: "groq",
        row: { api: "openai-responses" },
        connection: storedOnAccounts("groq"),
      }).api,
    ).toBe(KNOWN_PROVIDERS.groq.api);
  });

  it("a connection that names neither leaves the row as it is", () => {
    const row = { api: "anthropic-messages", baseUrl: wirePath("opencode", "anthropic-messages") };
    expect(rowWire({ provider: "opencode", row, connection: {} })).toEqual(row);
  });

  it("maps fixed-origin Player One providers onto PLAYER_ONE_EXTRA_PROXY_HOSTS wires with or without wireBaseUrls hook and leaves unapproved hosts unrewritten", () => {
    // Without the override, proxy.example.com is unapproved and stays unrewritten.
    expect(
      rowWire({
        provider: "player-one-provider",
        row: { api: "openai-responses", baseUrl: "https://providers.1p.dev/v1" },
        connection: { api: "openai-completions", baseUrl: "https://proxy.example.com" },
        wireBaseUrls: { "openai-responses": "https://proxy.example.com/v1" },
      }),
    ).toEqual({ api: "openai-responses", baseUrl: "https://proxy.example.com" });

    const prevExtraHosts = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      for (const provider of ["player-one-provider", "player-one-trial"] as const) {
        // With explicit wireBaseUrls hook result
        expect(
          rowWire({
            provider,
            row: { api: "openai-responses", baseUrl: "https://providers.1p.dev/v1" },
            connection: { api: "openai-completions", baseUrl: "https://proxy.example.com" },
            wireBaseUrls: {
              "anthropic-messages": "https://proxy.example.com",
              "openai-responses": "https://proxy.example.com/v1",
              "google-generative-ai": "https://proxy.example.com/v1beta",
            },
          }),
        ).toEqual({ api: "openai-responses", baseUrl: "https://proxy.example.com/v1" });

        // Without wireBaseUrls hook (empty fallback): must stay on proxy.example.com, never fall back to providers.1p.dev
        expect(
          rowWire({
            provider,
            row: { api: "anthropic-messages", baseUrl: "https://providers.1p.dev" },
            connection: { api: "openai-completions", baseUrl: "https://proxy.example.com/v1/" },
            wireBaseUrls: {},
          }),
        ).toEqual({ api: "anthropic-messages", baseUrl: "https://proxy.example.com" });
        expect(
          rowWire({
            provider,
            row: { api: "google-generative-ai", baseUrl: "https://providers.1p.dev/v1beta" },
            connection: { api: "openai-completions", baseUrl: "https://proxy.example.com" },
            wireBaseUrls: {},
          }),
        ).toEqual({ api: "google-generative-ai", baseUrl: "https://proxy.example.com/v1beta" });

        // Unapproved host stays unrewritten so sign-in/stream guards fail closed.
        expect(
          rowWire({
            provider,
            row: { api: "openai-responses", baseUrl: "https://providers.1p.dev/v1" },
            connection: { api: "openai-completions", baseUrl: "https://proxy.example.com.evil.com" },
            wireBaseUrls: { "openai-responses": "https://providers.1p.dev/v1" },
          }),
        ).toEqual({ api: "openai-responses", baseUrl: "https://proxy.example.com.evil.com" });
      }
    } finally {
      if (prevExtraHosts === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prevExtraHosts;
      }
    }
  });
});
