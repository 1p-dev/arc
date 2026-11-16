import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { createConfiguredOllamaStreamFn } from "../ollama-stream.js";
import { TEST_HARNESS_PROVIDER_ID, testHarnessBaseUrl, testHarnessCodexToken, type TestHarnessApi } from "./catalog.js";
import { parseTestHarnessScenario, type TestHarnessStep } from "./scenario.js";
import { createTestHarnessServer, type TestHarnessServerHandle } from "./server.js";
import { testHarnessWireOptions } from "./stream-wrapper.js";
import { encodeBedrockEvent } from "./wire-bedrock.js";

// The harness's newer wires, each read back through the adapter its rows use
// in production: pi-ai's Google, Bedrock Converse, Codex, Azure OpenAI, Vertex
// and Mistral adapters, and the runtime's own Ollama stream. Codex's requests
// are Responses requests on a path of their own, sent zstd-compressed; Azure's
// are Responses requests with Azure's version query and key header; Vertex's
// are Google requests on Vertex's path; Mistral's SDK posts chat completions.

const handles: TestHarnessServerHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  }
});

async function start(): Promise<{ handle: TestHarnessServerHandle; port: number }> {
  const handle = createTestHarnessServer();
  handles.push(handle);
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve()));
  const address = handle.server.address();
  if (!address || typeof address === "string") {
    throw new Error("the harness has no address");
  }
  return { handle, port: address.port };
}

const WIRES: Array<{ api: TestHarnessApi; label: string; protocol: string; path: string }> = [
  {
    api: "google-generative-ai",
    label: "google",
    protocol: "google-generative-ai",
    path: "/v1beta/models/google-64k:streamGenerateContent?alt=sse",
  },
  {
    api: "bedrock-converse-stream",
    label: "bedrock",
    protocol: "bedrock-converse-stream",
    path: "/model/bedrock-64k/converse-stream",
  },
  { api: "openai-codex-responses", label: "codex", protocol: "openai-responses", path: "/v1/codex/responses" },
  { api: "ollama", label: "ollama", protocol: "ollama", path: "/api/chat" },
  {
    api: "azure-openai-responses",
    label: "azure",
    protocol: "openai-responses",
    path: "/v1/responses?api-version=v1",
  },
  {
    api: "google-vertex",
    label: "vertex",
    protocol: "google-generative-ai",
    path: "/v1/publishers/google/models/vertex-64k:streamGenerateContent?alt=sse",
  },
  { api: "mistral-conversations", label: "mistral", protocol: "openai-chat", path: "/v1/chat/completions" },
];

const CONTEXT: Context = {
  systemPrompt: "SYSTEM",
  messages: [{ role: "user", content: "hello there", timestamp: 1 }],
  tools: [
    {
      name: "read",
      description: "Read a file.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    } as unknown as NonNullable<Context["tools"]>[number],
  ],
};

async function send(api: TestHarnessApi, label: string, step: TestHarnessStep) {
  const { handle, port } = await start();
  const session = `${label}-${step.type}`;
  handle.state.setScenario(session, parseTestHarnessScenario({ steps: [step] }));
  const model = {
    id: `${label}-64k`,
    name: label,
    api,
    provider: TEST_HARNESS_PROVIDER_ID,
    baseUrl: testHarnessBaseUrl(api, port),
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64_000,
    maxTokens: 4_096, // secret-scan-ok: model output limit
  } as Model<Api>;
  const options = { apiKey: "test", headers: { "x-player-one-harness-session": session }, maxRetryDelayMs: 1 };
  const stream: StreamFn = api === "ollama" ? createConfiguredOllamaStreamFn({ model }) : (streamSimple as StreamFn);
  const result = await (
    await stream(model, CONTEXT, { ...options, ...testHarnessWireOptions(model, options) })
  ).result();
  return { result, capture: handle.state.getCaptures(session)[0] };
}

describe("the harness's newer wires", () => {
  it.each(WIRES)("answers $api with text and its usage", async ({ api, label, protocol, path }) => {
    const { result, capture } = await send(api, label, { type: "text", text: "hello back" });

    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "hello back" })]);
    expect(result.usage.input + result.usage.cacheRead).toBe(capture?.estimatedInputTokens);
    expect(result.usage.output).toBe(Math.ceil("hello back".length / 4));
    expect(capture).toMatchObject({ protocol, path, contextWindow: 64_000, responseStatus: 200 });
  });

  it.each(WIRES)("answers $api with a tool call and its arguments", async ({ api, label }) => {
    const { result } = await send(api, label, { type: "tool_call", name: "read", arguments: { path: "notes.md" } });

    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "notes.md" } }),
    ]);
  });

  it.each(WIRES)("refuses $api with an error the adapter reports", async ({ api, label }) => {
    const { result, capture } = await send(api, label, { type: "fail", status: 400, message: "harness says no" });

    expect(result.stopReason).toBe("error");
    // pi-ai names a Bedrock exception by its type and does not read the body the SDK hands it over HTTP/1.1.
    expect(result.errorMessage).toMatch(api === "bedrock-converse-stream" ? /^Validation error/ : /harness says no/);
    expect(capture?.responseStatus).toBe(400);
  });

  it("reads the cue of a Google request from its contents, as it does on every other wire", async () => {
    const { result } = await send("google-generative-ai", "google", { type: "echo_new_messages" });

    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "hello there" })]);
  });
});

describe("what the harness's rows need to reach it", () => {
  const harnessRow = (api: string) => ({ provider: TEST_HARNESS_PROVIDER_ID, api });

  it("tells the AWS SDK to speak HTTP/1.1 to it, keeping the call's own env", () => {
    expect(testHarnessWireOptions(harnessRow("bedrock-converse-stream"), { env: { AWS_REGION: "us-east-1" } })).toEqual(
      { env: { AWS_REGION: "us-east-1", AWS_BEDROCK_FORCE_HTTP1: "1" } },
    );
  });

  it("gives Codex a key it can read an account from, over HTTP", () => {
    const options = testHarnessWireOptions(harnessRow("openai-codex-responses"), { apiKey: "test" });
    expect(options).toEqual({ apiKey: testHarnessCodexToken(), transport: "sse" }); // secret-scan-ok: inert loopback fixture token
    const payload = JSON.parse(Buffer.from(String(options.apiKey).split(".")[1], "base64url").toString("utf8"));
    expect(payload["https://api.openai.com/auth"].chatgpt_account_id).toBe(TEST_HARNESS_PROVIDER_ID);
  });

  it("leaves every other row and provider alone", () => {
    expect(testHarnessWireOptions(harnessRow("openai-completions"), {})).toEqual({});
    expect(testHarnessWireOptions({ provider: "amazon-bedrock", api: "bedrock-converse-stream" }, {})).toEqual({});
  });
});

describe("the Bedrock event stream", () => {
  it("frames each event with its lengths and checksums", () => {
    const frame = encodeBedrockEvent("messageStart", { role: "assistant" });
    const total = frame.readUInt32BE(0);
    const headers = frame.readUInt32BE(4);
    const payload = frame.subarray(12 + headers, total - 4).toString("utf8");

    expect(total).toBe(frame.length);
    expect(JSON.parse(payload)).toEqual({ role: "assistant" });
    expect(frame.subarray(12, 12 + headers).toString("latin1")).toContain(":event-type");
  });
});
