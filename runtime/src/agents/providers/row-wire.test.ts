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

  it("reads the entry's base URL with a trailing slash as the default too", () => {
    const messages = wirePath("opencode", "anthropic-messages");
    const connection = storedOnAccounts("opencode");
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages", baseUrl: messages },
        connection: { ...connection, baseUrl: `${connection.baseUrl}/` },
      }).baseUrl,
    ).toBe(messages);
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

  it("a base URL other than the entry's (a proxy) replaces every row's, its own path included", () => {
    const proxy = "https://proxy.example.com/zen/v1";
    expect(
      rowWire({
        provider: "opencode",
        row: { api: "anthropic-messages", baseUrl: wirePath("opencode", "anthropic-messages") },
        connection: { ...storedOnAccounts("opencode"), baseUrl: proxy },
      }),
    ).toEqual({ api: "anthropic-messages", baseUrl: proxy });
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
});
