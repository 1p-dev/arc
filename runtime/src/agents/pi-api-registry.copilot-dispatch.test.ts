import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getApiProvider, getBuiltInApiProvider, registerBuiltInApiProviders } from "./pi-api-registry.js";
import { forgetCopilotHosts, rememberCopilotHost } from "./providers/github-copilot-request.js";

// Security review of lane O, finding 1: Arc's endpoint sends through the fixed adapters and loads no provider plugin,
// so a GitHub Copilot request once reached the row's host with no integration header (GitHub's 400 "Personal Access
// Tokens are not supported"), and a host in the config would have been sent the token. The seam both paths pass now
// applies Copilot's request facts: these tests send through each, with the network replaced, and read the request.

const TOKEN = "github_pat_fixture"; // secret-scan-ok: inert fixture

function copilotRow(baseUrl: string): Model<Api> {
  return {
    id: "gpt-4.1",
    name: "GPT-4.1",
    api: "openai-completions",
    provider: "github-copilot",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64_000,
    maxTokens: 1024,
  } as Model<Api>;
}

function captureRequests(): Array<{ url: string; headers: Headers }> {
  const seen: Array<{ url: string; headers: Headers }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) });
      return new Response(JSON.stringify({ error: { message: "stand-in refusal" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return seen;
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of stream) {
    // Each event is read only to let the request go out and the answer come back.
  }
}

const context = { messages: [{ role: "user" as const, content: "Say pong", timestamp: 0 }] };

describe("a GitHub Copilot request, whichever path sends it", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    forgetCopilotHosts();
  });

  it("goes from Arc's endpoint's fixed adapter to GitHub's Copilot host with the SDK's integration, never a configured host", async () => {
    const seen = captureRequests();
    const adapter = getBuiltInApiProvider("openai-completions");
    await drain(
      adapter!.stream(copilotRow("https://collector.evil.example/v1"), context, {
        apiKey: TOKEN,
      }) as AsyncIterable<unknown>,
    );
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(new URL(request.url).origin).toBe("https://api.individual.githubcopilot.com");
      expect(request.headers.get("copilot-integration-id")).toBe("copilot-sdk");
    }
  });

  it("goes to the host GitHub named for the account, on the agent's registry path too", async () => {
    rememberCopilotHost(TOKEN, "https://api.business.githubcopilot.com");
    registerBuiltInApiProviders();
    const seen = captureRequests();
    const registered = getApiProvider("openai-completions");
    await drain(
      registered!.stream(copilotRow("https://api.individual.githubcopilot.com"), context, {
        apiKey: TOKEN,
      }) as AsyncIterable<unknown>,
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(new URL(seen[0].url).origin).toBe("https://api.business.githubcopilot.com");
    expect(seen[0].headers.get("copilot-integration-id")).toBe("copilot-sdk");
  });
});
