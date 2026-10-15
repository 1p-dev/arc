import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import {
  buildPlayerOneCompactorRequest,
  resolveCompactorReasoningLevel,
  runPlayerOneCompactorCall,
} from "../compactor-call.js";
import { AWS_SDK_CREDENTIALS_MARKER } from "../model-auth-markers.js";
import { completeSimple, streamSimple } from "../pi-api-registry.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import { createBedrockRequestShapeWrapper, planBedrockRequest } from "./bedrock-request-shape.js";

// pi-ai's real Converse adapter, driven through `streamSimple` as an agent run
// drives it, with only the AWS client's `send` replaced. What reaches
// ConverseStreamCommand is what Bedrock would receive, and the client's
// resolved config says which region and which bearer token it would use.

type Sent = { input: Record<string, unknown>; region: string; token?: string };

let sent: Sent[] = [];

beforeEach(() => {
  sent = [];
  vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(async function (
    this: BedrockRuntimeClient,
    command: unknown,
  ) {
    const config = this.config as unknown as {
      region: () => Promise<string>;
      token?: (() => Promise<{ token: string }>) | { token: string };
    };
    const token =
      typeof config.token === "function" ? (await config.token())?.token : (config.token as { token?: string })?.token; // secret-scan-ok: captured fixture token
    sent.push({
      input: (command as { input: Record<string, unknown> }).input,
      region: await config.region(),
      ...(token ? { token } : {}),
    });
    async function* events() {
      yield { messageStart: { role: "assistant" } };
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: "end_turn" } };
      yield { metadata: { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } } };
    }
    return { $metadata: { httpStatusCode: 200 }, stream: events() } as never;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function bedrockModel(id: string, baseUrl = "https://bedrock-runtime.us-west-2.amazonaws.com"): Model<Api> {
  const row = curatedRowsForProvider("amazon-bedrock").find((candidate) => candidate.id === id);
  expect(row, id).toBeDefined();
  return {
    id,
    name: row!.name,
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    baseUrl,
    reasoning: row!.reasoning,
    input: row!.input as Array<"text" | "image">,
    cost: row!.cost!,
    contextWindow: row!.contextWindow ?? 128_000,
    maxTokens: row!.maxTokens ?? 8_000, // secret-scan-ok: output-token limit
  } as Model<Api>;
}

const context: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

async function run(model: Model<Api>, level: string | undefined, options: Record<string, unknown> = {}): Promise<Sent> {
  const wrapped = createBedrockRequestShapeWrapper(streamSimple as unknown as StreamFn, level);
  const stream = wrapped(model, context, { reasoning: level, ...options } as Parameters<StreamFn>[2]);
  const message = await (
    stream as unknown as { result: () => Promise<{ stopReason: string; errorMessage?: string }> }
  ).result();
  expect(message.errorMessage).toBeUndefined();
  expect(sent).toHaveLength(1);
  return sent[0];
}

describe("Bedrock requests through pi-ai's real Converse adapter", () => {
  it("Opus 5.5 at high: adaptive thinking with effort, none of pi-ai's budget or interleaved beta", async () => {
    const out = await run(bedrockModel("global.anthropic.claude-opus-5-5"), "high");
    expect(out.input.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    expect(out.input.modelId).toBe("global.anthropic.claude-opus-5-5");
  });

  it("Haiku 5.5 at off and at max: thinking disabled, then adaptive with max, never a budget", async () => {
    const off = await run(bedrockModel("global.anthropic.claude-haiku-5-5"), "off");
    expect(off.input.additionalModelRequestFields).toEqual({ thinking: { type: "disabled" } });
    sent = [];
    const max = await run(bedrockModel("global.anthropic.claude-haiku-5-5"), "max");
    expect(max.input.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "max" },
    });
  });

  it("Nova 2 Lite at high: reasoningConfig, and no maxTokens, which Bedrock refuses at high", async () => {
    const out = await run(bedrockModel("global.amazon.nova-2-lite-v1:0"), "high");
    expect(out.input.additionalModelRequestFields).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
    });
    expect(out.input.inferenceConfig).toBeUndefined();
  });

  it("GLM 5.3 at medium: reasoning_effort", async () => {
    const out = await run(bedrockModel("global.zai.glm-5.3"), "medium");
    expect(out.input.additionalModelRequestFields).toEqual({ reasoning_effort: "medium" });
  });

  it("DeepSeek V3.2: no reasoning field at all", async () => {
    const out = await run(bedrockModel("deepseek.v3.2"), "off");
    expect(out.input.additionalModelRequestFields).toBeUndefined();
  });

  it("sends a Bedrock API key to the region of the endpoint even when the host's AWS_REGION names another", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1");
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    const out = await run(bedrockModel("global.anthropic.claude-sonnet-5-5"), "low", { apiKey: key });
    expect(out.region).toBe("us-west-2");
    expect(process.env.AWS_REGION).toBe("eu-central-1");
  });

  it("sends a SigV4 request to the region its rows were listed for, not the host's AWS_REGION or profile", async () => {
    // The rows are listed and priced for the endpoint's region
    // (resolveAmazonBedrockRegion: bedrockDiscovery.region first), so the
    // request goes there; pi-ai alone would follow AWS_REGION, or leave an
    // AWS_PROFILE host to the SDK.
    vi.stubEnv("AWS_REGION", "eu-central-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    const out = await run(bedrockModel("global.anthropic.claude-sonnet-5-5"), "low");
    expect(out.region).toBe("us-west-2");
    expect(out.token).toBeUndefined();
    vi.stubEnv("AWS_REGION", "");
    vi.stubEnv("AWS_PROFILE", "fixture-profile");
    sent = [];
    expect((await run(bedrockModel("global.anthropic.claude-sonnet-5-5"), "low")).region).toBe("us-west-2");
  });

  it("never sends a key while AWS_ENDPOINT_URL_BEDROCK_RUNTIME or AWS_ENDPOINT_URL redirects the SDK", async () => {
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    for (const name of ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL"]) {
      vi.stubEnv(name, "http://127.0.0.1:9");
      const wrapped = createBedrockRequestShapeWrapper(streamSimple as unknown as StreamFn, "low");
      const stream = wrapped(bedrockModel("global.anthropic.claude-sonnet-5-5"), context, {
        apiKey: key,
      } as Parameters<StreamFn>[2]);
      const message = await (stream as unknown as { result: () => Promise<{ errorMessage?: string }> }).result();
      expect(message.errorMessage, name).toContain(name);
      expect(sent, name).toHaveLength(0);
      vi.stubEnv(name, "");
    }
  });

  it("never sends a key to a plain-http endpoint when skip-auth is padded, which pi-ai reads as unset", async () => {
    vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1 ");
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    const wrapped = createBedrockRequestShapeWrapper(streamSimple as unknown as StreamFn, "low");
    const stream = wrapped(bedrockModel("global.anthropic.claude-sonnet-5-5", "http://127.0.0.1:9"), context, {
      apiKey: key,
    } as Parameters<StreamFn>[2]);
    const message = await (stream as unknown as { result: () => Promise<{ errorMessage?: string }> }).result();
    expect(message.errorMessage).toContain("refusing to send a Bedrock API key");
    expect(sent).toHaveLength(0);
  });

  it("sends a connected Bedrock API key as the bearer token, in the key's region", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    const out = await run(
      bedrockModel("global.zai.glm-5.3", "https://bedrock-runtime.us-east-2.amazonaws.com"),
      "low",
      {
        apiKey: key,
      },
    );
    expect(out.token).toBe(key);
    expect(out.region).toBe("us-east-2");
  });

  it("sends no bearer token on a keyless host-credential turn: neither the models.json marker nor the registry's key", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    for (const marker of [undefined, AWS_SDK_CREDENTIALS_MARKER, "player-one-curated-registration"]) {
      sent = [];
      const out = await run(bedrockModel("deepseek.v3.2"), "off", marker ? { apiKey: marker } : {});
      expect(out.token, String(marker)).toBeUndefined();
    }
  });
});

describe("Bedrock simple completions through pi-ai's real Converse adapter", () => {
  it("shapes and pins a one-shot completion exactly as an agent turn, at the row's off setting when no level is given", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1");
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    const model = prepareModelForSimpleCompletion({
      model: bedrockModel("global.amazon.nova-2-lite-v1:0", "https://bedrock-runtime.us-east-2.amazonaws.com"),
    });
    expect(model.api).not.toBe("bedrock-converse-stream");
    const message = await completeSimple(model, context, { apiKey: key, maxTokens: 100 });
    expect(message.errorMessage).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].region).toBe("us-east-2");
    expect(sent[0].token).toBe(key);
    expect(sent[0].input.additionalModelRequestFields).toEqual({ reasoningConfig: { type: "disabled" } });
  });

  it("signs a keyless one-shot completion with the host's credentials, sending no bearer token", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    const model = prepareModelForSimpleCompletion({ model: bedrockModel("global.zai.glm-5.3"), thinking: "medium" });
    const message = await completeSimple(model, context, { maxTokens: 100 });
    expect(message.errorMessage).toBeUndefined();
    expect(sent[0].token).toBeUndefined();
    expect(sent[0].input.additionalModelRequestFields).toEqual({ reasoning_effort: "medium" });
  });
});

describe("Bedrock compaction through pi-ai's real Converse adapter", () => {
  const request = buildPlayerOneCompactorRequest({
    systemInstruction: "Summarize only.",
    userEnvelope: "<conversation>source</conversation>",
    estimatedFixedInputTokens: 100,
    estimatedSourceInputTokens: 100,
  });
  const compact = (model: Model<Api>, apiKey: string) =>
    runPlayerOneCompactorCall({
      request,
      model,
      apiKey,
      signal: new AbortController().signal,
      contextWindowTokens: 200_000,
    });

  it("signs on a SigV4 host, never sending the registry's models.json marker as a bearer token", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    const model = bedrockModel("global.anthropic.claude-opus-5-5");
    await compact(model, AWS_SDK_CREDENTIALS_MARKER);
    expect(sent).toHaveLength(1);
    expect(sent[0].token).toBeUndefined();
    expect(sent[0].region).toBe("us-west-2");
  });

  it("sends a connected key in its own region, with the row's fields at the compactor's level, not pi-ai's budget", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1");
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    for (const id of ["global.anthropic.claude-opus-5-5", "global.anthropic.claude-haiku-5-5"]) {
      sent = [];
      const model = bedrockModel(id, "https://bedrock-runtime.us-east-2.amazonaws.com");
      await compact(model, key);
      expect(sent, id).toHaveLength(1);
      expect(sent[0].token, id).toBe(key);
      expect(sent[0].region, id).toBe("us-east-2");
      const fields = JSON.stringify(sent[0].input.additionalModelRequestFields ?? {});
      expect(fields, id).not.toContain("budget_tokens");
      expect(fields, id).not.toContain("interleaved-thinking");
      expect(sent[0].input.additionalModelRequestFields, id).toEqual(
        planBedrockRequest({
          provider: "amazon-bedrock",
          id,
          thinkingLevel: resolveCompactorReasoningLevel(model),
          region: "us-east-2",
        })?.additionalModelRequestFields,
      );
    }
  });

  it("refuses to send a key to a host that is not a Bedrock runtime endpoint", async () => {
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    await expect(
      compact(bedrockModel("global.anthropic.claude-opus-5-5", "https://attacker.example"), key),
    ).rejects.toThrow("refusing to send a Bedrock API key");
    expect(sent).toHaveLength(0);
  });
});
