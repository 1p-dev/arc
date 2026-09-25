import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn } from "./ollama-stream.js";
import { completeSimple } from "./pi-api-registry.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

// The real registry and the real Ollama stream, with only the network faked:
// what a simple completion's level puts on the wire (#841).

const REPLY = [
  '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
  '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
].join("\n");

function flash(baseUrl: string): Model<"ollama"> {
  return {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    api: "ollama",
    provider: "cloud-ollama",
    baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 32768,
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Run one simple completion and return the body it posted. */
async function postedBody(model: Model<"ollama">, thinking?: "off" | "max"): Promise<Record<string, unknown>> {
  const fetchMock = vi.fn(
    async () => new Response(`${REPLY}\n`, { status: 200, headers: { "Content-Type": "application/x-ndjson" } }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const prepared = prepareModelForSimpleCompletion({ model, ...(thinking ? { thinking } : {}) });
  const result = await completeSimple(
    prepared,
    { messages: [{ role: "user", content: "rank these", timestamp: Date.now() }] },
    { apiKey: "test-key", maxTokens: 2000 },
  );
  expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "ok" })]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  if (typeof init.body !== "string") {
    throw new Error("expected a string request body");
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("a simple completion on Ollama", () => {
  it("sends think:false at off, the level at a rung, and no think without a level", async () => {
    const model = flash("https://ollama.example");
    expect((await postedBody(model, "off")).think).toBe(false);
    expect((await postedBody(model, "max")).think).toBe("max");
    expect(await postedBody(model)).not.toHaveProperty("think");
  });

  it("is not decided by an earlier registration under the plain ollama api", async () => {
    // An agent turn registers the shared `ollama` api with its own session
    // level; a later simple completion used to run at that level, or at the
    // model's default when a completion with none registered first.
    const model = flash("https://ollama-turn.example");
    ensureCustomApiRegistered("ollama", createConfiguredOllamaStreamFn({ model, thinkingLevel: "max" }));
    expect((await postedBody(model, "off")).think).toBe(false);
  });
});
