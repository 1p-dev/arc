import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OPENAI_CODEX_REGISTRY_PROVIDER } from "../../src/catalog/register-curated-providers.js";
import { createCapturedPluginRegistration } from "../../src/test-utils/plugin-registration.js";
import { isChatGptSignInConnection } from "./chatgpt-sign-in.js";
import openAIPlugin from "./index.js";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";
import { buildOpenAIProvider } from "./openai-provider.js";

/**
 * Which rows the LLM endpoint may carry a ChatGPT sign-in to. The sign-in goes
 * to the host the row's base URL names, so every spelling of that URL has to be
 * a host nobody else controls. Moved here from the gateway with the rule
 * (gateway/protocol-proxy-carried-credentials.ts asks the provider now).
 */

const CODEX = OPENAI_CODEX_REGISTRY_PROVIDER;

function row(baseUrl: string | undefined, over: { provider?: string; api?: string } = {}) {
  return { provider: over.provider ?? CODEX.id, api: over.api ?? CODEX.api, baseUrl } as Parameters<
    typeof isChatGptSignInConnection
  >[0];
}

describe("the ChatGPT subscription's connection, by the base URL a row names", () => {
  it("accepts the connection the runtime registers the subscription's rows on", () => {
    expect(isChatGptSignInConnection(row(CODEX.baseUrl))).toBe(true);
  });

  it("accepts the origin the runtime registers, however the same origin is spelled (a parser reads each as the same host)", () => {
    for (const baseUrl of [
      CODEX.baseUrl,
      `${CODEX.baseUrl}/`,
      "https://CHATGPT.COM/backend-api",
      "https://chatgpt.com:443/backend-api",
      "https://chatgpt.com:/backend-api",
      "https://%63hatgpt.com/backend-api",
      "https://chatgpt.com/some/other/path",
    ]) {
      expect(isChatGptSignInConnection(row(baseUrl)), baseUrl).toBe(true);
    }
  });

  it.each([
    ["a trailing dot, which is a different name to a URL parser", "https://chatgpt.com./backend-api"],
    ["user information on the real host", "https://user@chatgpt.com/backend-api"], // secret-scan-ok pii-ok: a hostile URL under test
    ["user information with a password on the real host", "https://user:pass@chatgpt.com/backend-api"], // secret-scan-ok pii-ok: a hostile URL under test
    ["the real host as user information for another one", "https://chatgpt.com@evil.example/backend-api"], // secret-scan-ok pii-ok: a hostile URL under test
    ["a backslash that a URL parser reads as a slash", "https://chatgpt.com\\@evil.example/backend-api"],
    ["a backslash before the path", "https://chatgpt.com\\backend-api"],
    ["full-width characters a parser folds into the real host", "https://ｃｈａｔｇｐｔ．ｃｏｍ/backend-api"],
    ["an IDN lookalike of the host", "https://chаtgpt.com/backend-api"],
    ["its punycode form", "https://xn--chtgpt-9ve.com/backend-api"],
    ["a subdomain", "https://api.chatgpt.com/backend-api"],
    ["the host as a prefix of another", "https://chatgpt.com.evil.example/backend-api"],
    ["the host as a suffix of another", "https://evilchatgpt.com/backend-api"],
    ["plain http", "http://chatgpt.com/backend-api"],
    ["another port", "https://chatgpt.com:8443/backend-api"],
    ["whitespace in the URL", "https://chatgpt.com /backend-api"],
    ["a control character in the URL", "https://chatgpt.com/\u0000backend-api"],
    ["another scheme", "wss://chatgpt.com/backend-api"],
    ["something that is not a URL", "chatgpt.com/backend-api"],
    ["an empty string", ""],
  ])("refuses %s", (_what, baseUrl) => {
    expect(isChatGptSignInConnection(row(baseUrl))).toBe(false);
  });

  it("refuses a row with no base URL", () => {
    expect(isChatGptSignInConnection(row(undefined))).toBe(false);
  });

  it("needs the provider and the wire as well as the origin", () => {
    expect(isChatGptSignInConnection(row(CODEX.baseUrl, { provider: "custom-codex" }))).toBe(false);
    expect(isChatGptSignInConnection(row(CODEX.baseUrl, { provider: "openai" }))).toBe(false);
    expect(isChatGptSignInConnection(row(CODEX.baseUrl, { api: "openai-responses" }))).toBe(false);
  });
});

describe("the hook the gateway asks", () => {
  it("is the ChatGPT sign-in's provider's, and the per-token OpenAI provider gives none", () => {
    expect(buildOpenAICodexProviderPlugin().carriesSignIn).toBe(isChatGptSignInConnection);
    expect(buildOpenAIProvider().carriesSignIn).toBeUndefined();
  });

  it("is what the plugin entry registers for openai-codex, a provider its manifest says this plugin owns", () => {
    // The gateway finds the hook by the row's provider: the manifest names the owning plugin, and the plugin's
    // registered provider carries the hook.
    const captured = createCapturedPluginRegistration();
    openAIPlugin.register(captured.api);
    const codex = captured.providers.find((provider) => provider.id === CODEX.id);
    expect(codex?.carriesSignIn).toBe(isChatGptSignInConnection);
    const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "1p.plugin.json"), "utf8")) as {
      providers?: string[];
    };
    expect(manifest.providers).toContain(CODEX.id);
  });
});
