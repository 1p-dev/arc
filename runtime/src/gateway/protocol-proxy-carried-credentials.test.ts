import { describe, expect, it } from "vitest";
import { OPENAI_CODEX_REGISTRY_PROVIDER } from "../catalog/register-curated-providers.js";
import {
  carriesNonApiKeyCredential,
  isChatGptSubscriptionConnection,
  usesCodexWire,
} from "./protocol-proxy-carried-credentials.js";

/**
 * Which rows may carry a connected sign-in to their upstream. A ChatGPT
 * sign-in goes to the host the row's base URL names, so every spelling of that
 * URL has to be a host nobody else controls.
 */

const CODEX = OPENAI_CODEX_REGISTRY_PROVIDER;

function row(baseUrl: string | undefined, over: { provider?: string; api?: string } = {}) {
  return { provider: over.provider ?? CODEX.id, api: over.api ?? CODEX.api, baseUrl } as Parameters<
    typeof isChatGptSubscriptionConnection
  >[0];
}

describe("the ChatGPT subscription's connection, by the base URL a row names", () => {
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
      expect(isChatGptSubscriptionConnection(row(baseUrl)), baseUrl).toBe(true);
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
    expect(isChatGptSubscriptionConnection(row(baseUrl))).toBe(false);
    expect(carriesNonApiKeyCredential(row(baseUrl))).toBe(false);
  });

  it("refuses a row with no base URL", () => {
    expect(isChatGptSubscriptionConnection(row(undefined))).toBe(false);
  });

  it("needs the provider and the wire as well as the origin", () => {
    expect(isChatGptSubscriptionConnection(row(CODEX.baseUrl, { provider: "custom-codex" }))).toBe(false);
    expect(isChatGptSubscriptionConnection(row(CODEX.baseUrl, { api: "openai-responses" }))).toBe(false);
  });
});

describe("what a sign-in may be carried to", () => {
  it("carries one to an Anthropic Messages row and to the ChatGPT connection, and to nothing else", () => {
    expect(
      carriesNonApiKeyCredential(
        row("https://api.anthropic.com", { provider: "anthropic", api: "anthropic-messages" }),
      ),
    ).toBe(true);
    expect(carriesNonApiKeyCredential(row(CODEX.baseUrl))).toBe(true);
    expect(
      carriesNonApiKeyCredential(row("https://api.openai.com/v1", { provider: "openai", api: "openai-responses" })),
    ).toBe(false);
    expect(carriesNonApiKeyCredential(row("https://codex.example.test", { provider: "custom-codex" }))).toBe(false);
  });

  it("treats every row on the Codex wire alike for the protections that belong to the wire, whatever its host", () => {
    expect(usesCodexWire(row("https://codex.example.test", { provider: "custom-codex" }))).toBe(true);
    expect(usesCodexWire(row(CODEX.baseUrl))).toBe(true);
    expect(usesCodexWire(row(CODEX.baseUrl, { api: "openai-responses" }))).toBe(false);
  });
});
