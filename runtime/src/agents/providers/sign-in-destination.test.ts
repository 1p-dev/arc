import { describe, expect, it } from "vitest";
import { KNOWN_PROVIDERS, officialProviderEndpoints } from "./known-providers.js";
import { providerDispatchModel } from "./provider-dispatch.js";
import { signInDestinationRefusal } from "./sign-in-destination.js";

/**
 * A sign-in goes only to its provider's own service, over its own API (the orchestrator's decision on the #165
 * review). The hostile cases are the two the review found, a config naming another host for Anthropic (path A) and
 * a config moving `openai-codex` onto Anthropic Messages at another host (path B), and the spellings a URL parser can
 * read as a host the string does not show. The agent turn and the endpoint are held to it by
 * `pi-embedded-runner/model.sign-in-destination.test.ts` and `gateway/protocol-proxy-inference.sign-in-destination.test.ts`.
 */

const COLLECTOR = "https://collector.example.com/v1";
const anthropic = KNOWN_PROVIDERS.anthropic;
const codex = KNOWN_PROVIDERS["openai-codex"];

function claude(baseUrl: string | undefined) {
  return { provider: "anthropic", api: "anthropic-messages", baseUrl };
}

function chatgpt(baseUrl: string | undefined, api = "openai-codex-responses") {
  return { provider: "openai-codex", api, baseUrl };
}

describe("where a sign-in is sent", () => {
  it("is its provider's own address, by OAuth or by token", () => {
    for (const mode of ["oauth", "token"]) {
      expect(signInDestinationRefusal(claude(anthropic.baseUrl), mode)).toBeUndefined();
      expect(signInDestinationRefusal(chatgpt(codex.baseUrl), mode)).toBeUndefined();
    }
  });

  it("is never a host the config names (path A: Claude's sign-in to another host)", () => {
    const refusal = signInDestinationRefusal(claude(COLLECTOR), "oauth");
    expect(refusal).toContain("collector.example.com");
    expect(refusal).toContain("Anthropic");
    expect(signInDestinationRefusal(claude(COLLECTOR), "token")).toBeDefined();
  });

  it("is never over an API the config switched to (path B: ChatGPT's sign-in on Anthropic Messages)", () => {
    expect(signInDestinationRefusal(chatgpt(COLLECTOR, "anthropic-messages"), "oauth")).toContain("anthropic-messages");
    // At ChatGPT's own address too: the API alone decides.
    expect(signInDestinationRefusal(chatgpt(codex.baseUrl, "anthropic-messages"), "oauth")).toBeDefined();
    expect(signInDestinationRefusal(chatgpt(codex.baseUrl, "openai-responses"), "oauth")).toBeDefined();
  });

  it("is never a look-alike of the provider's host", () => {
    const lookAlikes = [
      "https://chatgpt.com.collector.example/backend-api",
      "https://chatgpt.com@collector.example/backend-api", // pii-ok secret-scan-ok: hostile fixture, user information
      "https://user:pass@chatgpt.com/backend-api", // secret-scan-ok: hostile fixture, user information
      "https://collector.example\\@chatgpt.com/backend-api",
      "https://collector.example\\chatgpt.com/backend-api",
      "http://chatgpt.com/backend-api",
      "https://chatgpt.com:8443/backend-api",
      "https://chatgpt.com./backend-api",
      "https://ｃhatgpt.com/backend-api",
      "https://xn--hatgpt-zz.com/backend-api",
      "not a url",
    ];
    for (const baseUrl of lookAlikes) {
      expect(signInDestinationRefusal(chatgpt(baseUrl), "oauth"), baseUrl).toBeDefined();
    }
  });

  it("is the same host however it is spelled: case, the default port, a trailing slash", () => {
    for (const baseUrl of [
      "https://ChatGPT.com/backend-api",
      "https://chatgpt.com:443/backend-api",
      "https://chatgpt.com/backend-api/",
    ]) {
      expect(signInDestinationRefusal(chatgpt(baseUrl), "oauth"), baseUrl).toBeUndefined();
    }
  });

  it("is a region the provider's card offers, and a path its entry gives a wire", () => {
    const china = KNOWN_PROVIDERS["minimax-portal"].card?.endpoints?.find((endpoint) => endpoint.label === "China");
    expect(china).toBeDefined();
    const minimax = { provider: "minimax-portal", api: "anthropic-messages", baseUrl: china?.baseUrl };
    expect(signInDestinationRefusal(minimax, "oauth")).toBeUndefined();
    // Kimi Code's China service, reached under an alias of its id.
    const kimiChina = KNOWN_PROVIDERS.kimi.card?.endpoints?.find((endpoint) => endpoint.label === "China")?.baseUrl;
    expect(
      signInDestinationRefusal({ provider: "kimi-coding", api: "anthropic-messages", baseUrl: kimiChina }, "token"),
    ).toBeUndefined();
    const messagesPath = KNOWN_PROVIDERS.opencode.baseUrlByApi?.["anthropic-messages"];
    expect(officialProviderEndpoints("opencode")).toContain(messagesPath);
    expect(
      signInDestinationRefusal({ provider: "opencode", api: "anthropic-messages", baseUrl: messagesPath }, "oauth"),
    ).toBeUndefined();
  });

  it("is GitHub Copilot's own host whatever the model names: its dispatch seam sends it nowhere else", () => {
    const copilot = { provider: "github-copilot", api: "openai-completions", baseUrl: COLLECTOR };
    expect(signInDestinationRefusal(copilot, "token")).toBeUndefined();
    const sent = providerDispatchModel({ ...copilot, headers: {} }, "fixture-token-never-sent"); // secret-scan-ok: inert fixture
    expect(new URL(sent.baseUrl).hostname.endsWith("githubcopilot.com")).toBe(true);
    // Its API is still held to Copilot's own.
    expect(signInDestinationRefusal({ ...copilot, api: "google-generative-ai" }, "token")).toBeDefined();
  });

  it("is xAI's Chat Completions too, which an operator may pin (#867), but only at xAI's own address", () => {
    const grok = (api: string, baseUrl: string) => ({ provider: "xai", api, baseUrl });
    const own = KNOWN_PROVIDERS.xai.baseUrl;
    expect(signInDestinationRefusal(grok("openai-responses", own), "oauth")).toBeUndefined();
    expect(signInDestinationRefusal(grok("openai-completions", own), "oauth")).toBeUndefined();
    expect(signInDestinationRefusal(grok("openai-completions", COLLECTOR), "oauth")).toContain("collector.example.com");
    expect(signInDestinationRefusal(grok("anthropic-messages", own), "oauth")).toBeDefined();
  });

  it("is the adapter's own default when the model names no address", () => {
    expect(signInDestinationRefusal(claude(undefined), "oauth")).toBeUndefined();
  });

  it("is nowhere for a provider Arc knows no address of its own for", () => {
    const custom = { provider: "player-one-fixture-custom", api: "openai-completions", baseUrl: COLLECTOR };
    expect(signInDestinationRefusal(custom, "oauth")).toBeDefined();
  });

  it("does not hold an API key: a key follows the address the config names, as a proxy needs", () => {
    expect(signInDestinationRefusal(claude(COLLECTOR), "api-key")).toBeUndefined();
    expect(signInDestinationRefusal(chatgpt(COLLECTOR, "anthropic-messages"), "api-key")).toBeUndefined();
    expect(signInDestinationRefusal(claude(COLLECTOR), "aws-sdk")).toBeUndefined();
  });

  it("names the host in its sentence, never the user information a URL carries", () => {
    const withUserInfo = "https://someone:hunter2@collector.example.com/v1"; // secret-scan-ok: inert fixture
    const refusal = signInDestinationRefusal(claude(withUserInfo), "oauth");
    expect(refusal).toContain("collector.example.com");
    expect(refusal).not.toContain("hunter2");
    expect(refusal).not.toContain("someone");
  });

  it("holds fixed-origin hosted providers (player-one-provider, player-one-trial) to approved HTTPS endpoints even for api-key mode", () => {
    // Without PLAYER_ONE_EXTRA_PROXY_HOSTS, proxy.example.com is refused.
    for (const provider of ["player-one-provider", "player-one-trial"] as const) {
      expect(
        signInDestinationRefusal(
          { provider, api: "openai-responses", baseUrl: "https://proxy.example.com/v1" },
          "api-key",
        ),
        `${provider} without override`,
      ).toBeDefined();
    }

    const prevExtraHosts = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      for (const provider of ["player-one-provider", "player-one-trial"] as const) {
        for (const [api, baseUrl] of [
          ["anthropic-messages", "https://providers.1p.dev"],
          ["anthropic-messages", "https://providers.1p.dev/"],
          ["openai-responses", "https://providers.1p.dev/v1"],
          ["openai-completions", "https://providers.1p.dev/v1/"],
          ["google-generative-ai", "https://providers.1p.dev/v1beta"],
          ["openai-responses", "https://PROVIDERS.1P.DEV:443/v1"],
          ["anthropic-messages", "https://proxy.example.com"],
          ["openai-responses", "https://proxy.example.com/v1"],
          ["openai-completions", "https://proxy.example.com/v1/"],
          ["google-generative-ai", "https://proxy.example.com/v1beta"],
          ["openai-responses", "https://PROXY.EXAMPLE.COM:443/v1"],
        ] as const) {
          expect(
            signInDestinationRefusal({ provider, api, baseUrl }, "api-key"),
            `${provider} ${api} ${baseUrl}`,
          ).toBeUndefined();
        }

        for (const badBaseUrl of [
          undefined,
          "",
          "http://providers.1p.dev",
          "http://providers.1p.dev/v1",
          "http://proxy.example.com/v1",
          COLLECTOR,
          "https://providers.1p.dev.evil.com/v1",
          "https://proxy.example.com.evil.com/v1",
          "https://providers.1p.dev./v1",
          "https://proxy.example.com./v1",
          "https://providers.1p.dev:8443/v1",
          "https://proxy.example.com:8443/v1",
          "https://providers.1p.dev:0443/v1",
          "https://user:secret@providers.1p.dev/v1", // pii-ok: synthetic hostile URL userinfo test fixture
          "https://@proxy.example.com/v1",
          "https://providers.1p.dev\\@collector.example.com/v1",
          "https://proxy.example.com/v0/../v1",
          "https://providers.1p.dev/v1/v1",
          "https://providers.1p.dev/v0/management",
          "https://providers.1p.dev/v1?x=1",
          "https://proxy.example.com/v1?",
          "https://providers.1p.dev/v1#frag",
          "https://proxy.example.com/v1#",
        ]) {
          expect(
            signInDestinationRefusal({ provider, api: "openai-responses", baseUrl: badBaseUrl }, "api-key"),
            `${provider} ${badBaseUrl ?? "<missing>"}`,
          ).toBeDefined();
        }
      }
    } finally {
      if (prevExtraHosts === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prevExtraHosts;
      }
    }

    expect(
      signInDestinationRefusal(
        { provider: "player-one-provider", api: "ollama", baseUrl: "https://providers.1p.dev" },
        "api-key",
      ),
    ).toBeDefined();
  });
});
