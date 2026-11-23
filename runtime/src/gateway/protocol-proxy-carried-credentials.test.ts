import type { Api, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { carriesNonApiKeyCredential, usesCodexWire } from "./protocol-proxy-carried-credentials.js";

/**
 * Which rows may carry a connected sign-in to their upstream: the gateway's
 * half. The wire decides whether a sign-in can ride it at all, and on the Codex
 * wire the row's own provider decides through its `carriesSignIn` hook. The
 * provider here is a made-up one ("acme"), because the gateway knows no
 * provider; which rows the ChatGPT sign-in may go to is tested beside its hook,
 * in extensions/openai/chatgpt-sign-in.test.ts.
 */

const providers = vi.hoisted(() => ({ carriesSignIn: vi.fn() }));
const logged = vi.hoisted(() => ({ once: vi.fn() }));

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderCarriesSignIn: providers.carriesSignIn,
}));
vi.mock("./protocol-proxy-log-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-log-events.js")>()),
  logProxyEventOnce: logged.once,
}));

function row(provider: string, api: Api, baseUrl = "https://acme.example/backend"): Model<Api> {
  return {
    provider,
    id: "acme-large",
    name: "acme-large",
    api,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

describe("what a sign-in may be carried to", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("carries one to every Anthropic Messages row, without asking the provider", () => {
    expect(carriesNonApiKeyCredential(row("acme", "anthropic-messages"))).toBe(true);
    expect(providers.carriesSignIn).not.toHaveBeenCalled();
  });

  it("carries one to a Codex wire row only when the row's own provider vouches for it, with the config in hand", () => {
    const cfg = { models: {} } as PlayerOneConfig;
    const vouched = row("acme", "openai-codex-responses");
    providers.carriesSignIn.mockReturnValueOnce(true);
    expect(carriesNonApiKeyCredential(vouched, cfg)).toBe(true);
    expect(providers.carriesSignIn).toHaveBeenCalledWith({ provider: "acme", config: cfg, model: vouched });

    const refused = row("acme", "openai-codex-responses", "https://elsewhere.example");
    providers.carriesSignIn.mockReturnValueOnce(false);
    expect(carriesNonApiKeyCredential(refused)).toBe(false);
    expect(providers.carriesSignIn).toHaveBeenLastCalledWith({ provider: "acme", config: undefined, model: refused });
  });

  it("never asks for a row on any other wire, and carries a key alone there", () => {
    providers.carriesSignIn.mockReturnValue(true);
    for (const api of ["openai-responses", "openai-completions", "google-generative-ai"] as Api[]) {
      expect(carriesNonApiKeyCredential(row("acme", api)), api).toBe(false);
    }
    expect(providers.carriesSignIn).not.toHaveBeenCalled();
  });

  // Security review of lane O3, finding 6: a GitHub Copilot sign-in serves Copilot CLI its account's GPT rows, since
  // the dispatch seam sends every Copilot request to the account's own host at GitHub with Copilot's header.
  it("carries one on every wire of a provider whose requests pass the dispatch seam, and no other's", () => {
    for (const provider of ["github-copilot", "GitHub-Copilot"]) {
      for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as Api[]) {
        const model = row(provider, api, "https://api.individual.githubcopilot.com");
        expect(carriesNonApiKeyCredential(model), `${provider} ${api}`).toBe(true);
      }
    }
    for (const provider of ["acme", "github-copilot-evil", "copilot"]) {
      expect(carriesNonApiKeyCredential(row(provider, "openai-completions")), provider).toBe(false);
    }
    expect(providers.carriesSignIn).not.toHaveBeenCalled();
  });

  it("takes a hook that throws as no hook: the row takes a key, and the failure's class is logged, never its message", () => {
    providers.carriesSignIn.mockImplementationOnce(() => {
      throw new TypeError("token sk-secret-value leaked"); // secret-scan-ok: a fake message the log must not carry
    });
    expect(carriesNonApiKeyCredential(row("acme", "openai-codex-responses"))).toBe(false);
    expect(logged.once).toHaveBeenCalledWith("llm-endpoint-signin-hook-failed", "acme|TypeError", {
      provider: "acme",
      error: "TypeError",
    });
  });

  it("treats every row on the Codex wire alike for the protections that belong to the wire, whatever its host", () => {
    expect(usesCodexWire(row("acme", "openai-codex-responses", "https://codex.example.test"))).toBe(true);
    expect(usesCodexWire(row("acme", "openai-responses"))).toBe(false);
  });
});
