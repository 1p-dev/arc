import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Context, Model, Usage } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { estimateUsageCost } from "../../utils/usage-format.js";
import {
  buildPlayerOneCompactorRequest,
  resolveCompactorReasoningLevel,
  runPlayerOneCompactorCall,
} from "../compactor-call.js";
import { AWS_SDK_CREDENTIALS_MARKER } from "../model-auth-markers.js";
import { completeSimple, streamSimple } from "../pi-api-registry.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import { derivePromptTokens, normalizeUsage } from "../usage.js";
import { createBedrockRequestShapeWrapper, planBedrockRequest } from "./bedrock-request-shape.js";

// pi-ai's real Converse adapter, driven through `streamSimple` as an agent run
// drives it, with only the AWS client's `send` replaced. What reaches
// ConverseStreamCommand is what Bedrock would receive, and the client's
// resolved config says which region and which bearer token it would use.

type Sent = { input: Record<string, unknown>; region: string; token?: string; authSchemes?: string[] };

let sent: Sent[] = [];
/** The usage the stream's closing metadata event reports, as Converse names it. */
let converseUsage: Record<string, number>;

beforeEach(() => {
  sent = [];
  converseUsage = { inputTokens: 3, outputTokens: 1, totalTokens: 4 };
  vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(async function (
    this: BedrockRuntimeClient,
    command: unknown,
  ) {
    const config = this.config as unknown as {
      region: () => Promise<string>;
      token?: (() => Promise<{ token: string }>) | { token: string };
      authSchemePreference?: () => Promise<string[]>;
    };
    const token =
      typeof config.token === "function" ? (await config.token())?.token : (config.token as { token?: string })?.token; // secret-scan-ok: captured fixture token
    const authSchemes = await config.authSchemePreference?.();
    sent.push({
      input: (command as { input: Record<string, unknown> }).input,
      region: await config.region(),
      ...(token ? { token } : {}),
      ...(authSchemes ? { authSchemes } : {}),
    });
    async function* events() {
      yield { messageStart: { role: "assistant" } };
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: "end_turn" } };
      yield { metadata: { usage: converseUsage } };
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

/**
 * Two earlier user turns answered with reasoning, the current tool loop, and a
 * turn cut off mid-reasoning (it holds only a thinking block), all by `model`
 * itself, so pi-ai keeps the thinking blocks as thinking.
 */
function multiTurnContext(model: Model<Api>, signature?: string): Context {
  const by = { api: model.api, provider: model.provider, model: model.id, timestamp: 0 };
  const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const thinking = (text: string) => ({
    type: "thinking" as const,
    thinking: text,
    ...(signature ? { thinkingSignature: signature } : {}),
  });
  return {
    systemPrompt: "You are helpful.",
    tools: [{ name: "lookup", description: "Look something up.", parameters: { type: "object", properties: {} } }],
    messages: [
      { role: "user", content: "first question", timestamp: 0 },
      {
        role: "assistant",
        content: [thinking("thinking one"), { type: "text", text: "one" }],
        stopReason: "stop",
        usage,
        ...by,
      },
      { role: "user", content: "second question", timestamp: 0 },
      {
        role: "assistant",
        content: [
          thinking("thinking two"),
          { type: "text", text: "looking it up" },
          { type: "toolCall", id: "t1", name: "lookup", arguments: { q: "x" } },
        ],
        stopReason: "toolUse",
        usage,
        ...by,
      },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "lookup",
        content: [{ type: "text", text: "found" }],
        isError: false,
        timestamp: 0,
      },
      { role: "assistant", content: [thinking("thinking three")], stopReason: "length", usage, ...by },
      { role: "user", content: "go on", timestamp: 0 },
    ],
  } as unknown as Context;
}

/** Every `reasoningContent` block in a sent Converse request, in order. */
function reasoningBlocks(input: Record<string, unknown>): unknown[] {
  return ((input.messages ?? []) as Array<{ content?: unknown[] }>)
    .flatMap((message) => message.content ?? [])
    .filter(
      (block): block is { reasoningContent: unknown } =>
        typeof block === "object" && block !== null && "reasoningContent" in block,
    )
    .map((block) => block.reasoningContent);
}

async function run(
  model: Model<Api>,
  level: string | undefined,
  options: Record<string, unknown> = {},
  history: Context = context,
): Promise<Sent> {
  const wrapped = createBedrockRequestShapeWrapper(streamSimple as unknown as StreamFn, level);
  const stream = wrapped(model, history, { reasoning: level, ...options } as Parameters<StreamFn>[2]);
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

  it("Kimi K3: a multi-turn history reaches it without its earlier reasoning, which pi-ai alone would replay", async () => {
    // model-card-moonshot-ai-kimi-k3.html (read 2026-10-18): Converse fails with
    // InternalServerException "when reasoning content from earlier turns is
    // included in a multi-turn request".
    const id = "global.moonshotai.kimi-k3";
    const model = bedrockModel(id);
    const history = multiTurnContext(model);
    // pi-ai on its own replays each earlier thinking block as unsigned reasoningContent.
    await (
      streamSimple(model, history, { reasoning: "max" }) as unknown as { result: () => Promise<unknown> }
    ).result();
    expect(sent).toHaveLength(1);
    expect(reasoningBlocks(sent[0].input)).toEqual([
      { reasoningText: { text: "thinking one" } },
      { reasoningText: { text: "thinking two" } },
      { reasoningText: { text: "thinking three" } },
    ]);
    // Through the shaper: none of it, and every other block in place.
    sent = [];
    const out = await run(model, "max", {}, history);
    expect(reasoningBlocks(out.input)).toEqual([]);
    expect(out.input.messages).toEqual([
      { role: "user", content: [{ text: "first question" }] },
      { role: "assistant", content: [{ text: "one" }] },
      { role: "user", content: [{ text: "second question" }] },
      {
        role: "assistant",
        content: [{ text: "looking it up" }, { toolUse: { toolUseId: "t1", name: "lookup", input: { q: "x" } } }],
      },
      // The turn cut off mid-reasoning goes, and the user turns either side of it are joined.
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "t1", content: [{ text: "found" }], status: "success" } },
          { text: "go on" },
        ],
      },
    ]);
    expect(out.input.additionalModelRequestFields).toEqual({ reasoning: { effort: "max" } });
    // The row's output cap goes on every request (the row's comment).
    expect((out.input.inferenceConfig as { maxTokens?: number }).maxTokens).toBe(model.maxTokens);
  });

  it("Kimi K3: no request asks for more than 128000 output tokens, the most Bedrock accepts for it", async () => {
    // The live check (global.moonshotai.kimi-k3 on Converse in us-east-1, 2026-10-18): maxTokens 131072
    // is refused, "exceeds the model limit of 128000", and 128000 is accepted. pi-ai sends the row's cap
    // on every request, so revision 185's 131072 failed every request.
    const out = await run(bedrockModel("global.moonshotai.kimi-k3"), "max");
    const outputCap = (out.input.inferenceConfig as { maxTokens?: number }).maxTokens;
    expect(outputCap).toBeGreaterThan(0);
    expect(outputCap).toBeLessThanOrEqual(128_000);
  });

  it("Kimi K3 at each level: reasoning.effort, off as none, and none of GLM's or Claude's fields", async () => {
    // The live check (global.moonshotai.kimi-k3 on Converse in us-east-1, 2026-10-18): reasoning.effort takes
    // none to max, and GLM's reasoning_effort and Claude's thinking are accepted and silently ignored.
    const model = bedrockModel("global.moonshotai.kimi-k3");
    for (const [level, effort] of [
      ["off", "none"],
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
      ["xhigh", "xhigh"],
      ["max", "max"],
    ] as const) {
      sent = [];
      const out = await run(model, level);
      expect(out.input.additionalModelRequestFields, level).toEqual({ reasoning: { effort } });
    }
  });

  it("keeps Claude Opus 5.5's signed reasoning in the same history", async () => {
    const model = bedrockModel("global.anthropic.claude-opus-5-5");
    const out = await run(model, "high", {}, multiTurnContext(model, "sig"));
    expect(reasoningBlocks(out.input)).toEqual([
      { reasoningText: { text: "thinking one", signature: "sig" } },
      { reasoningText: { text: "thinking two", signature: "sig" } },
      { reasoningText: { text: "thinking three", signature: "sig" } },
    ]);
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

  it("sends no Bedrock API key from the environment: AWS_BEARER_TOKEN_BEDROCK is present and unused", async () => {
    // Operator, 2026-11-13: a Bedrock API key in the environment does not work
    // through the AWS chain. pi-ai would send it when the call names no key, and
    // the AWS SDK would prefer bearer auth whenever it is set; the pi-ai patch
    // stops both, so the host's key pair signs instead.
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "fixture-bedrock-env-key"); // secret-scan-ok: fake fixture
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret"); // secret-scan-ok: fake fixture
    const keyless = await run(bedrockModel("deepseek.v3.2"), "off");
    expect(keyless.token).toBeUndefined();
    expect(keyless.authSchemes).toEqual(["sigv4"]);
    // A connected key still travels as the bearer token, and only it.
    sent = [];
    const key = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
    const connected = await run(bedrockModel("deepseek.v3.2"), "off", { apiKey: key });
    expect(connected.token).toBe(key);
    expect(connected.authSchemes).toEqual(["httpBearerAuth"]);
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

describe("Bedrock usage through pi-ai's real Converse adapter", () => {
  // The third live check (us.moonshotai.kimi-k3 and global.moonshotai.kimi-k3 on Converse in us-east-1,
  // 2026-10-19, the Meme session, one 7,392-character prompt): the US Geo profile caches the prompt on its own and
  // reports it in the cache fields, inputTokens 7 every time; the Global profile reports it as inputTokens 2011.
  const promptTokens = 2011;
  const firstCall = {
    inputTokens: 7,
    outputTokens: 48,
    totalTokens: 2059,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 2004,
  };
  const repeatCall = {
    inputTokens: 7,
    outputTokens: 40,
    totalTokens: 2051,
    cacheReadInputTokens: 2004,
    cacheWriteInputTokens: 0,
  };

  async function reply(model: Model<Api>, reported: Record<string, number>): Promise<AssistantMessage> {
    converseUsage = reported;
    const wrapped = createBedrockRequestShapeWrapper(streamSimple as unknown as StreamFn, "low");
    const stream = wrapped(model, context, { reasoning: "low" } as Parameters<StreamFn>[2]);
    const message = await (stream as unknown as { result: () => Promise<AssistantMessage> }).result();
    expect(message.errorMessage).toBeUndefined();
    return message;
  }

  /** What pi-ai's maxTokens clamp, which the output-allowance pause reads, leaves for a reply after `message`. */
  function room(model: Model<Api>, message: AssistantMessage, usage: Usage = message.usage): number {
    const window = { ...model, contextWindow: 20_000 };
    return clampMaxTokensToContext(
      window,
      { ...context, messages: [...context.messages, { ...message, usage }] },
      20_000,
    );
  }

  it("Kimi K3 (US): a prompt reported in the cache fields counts in full for every sizing and pricing reader, at the cache prices", async () => {
    const model = bedrockModel("us.moonshotai.kimi-k3");
    const cost = model.cost;
    for (const reported of [firstCall, repeatCall]) {
      const message = await reply(model, reported);
      const label = reported === firstCall ? "first call" : "repeat";
      expect(message.usage, label).toMatchObject({
        input: reported.inputTokens,
        output: reported.outputTokens,
        cacheRead: reported.cacheReadInputTokens,
        cacheWrite: reported.cacheWriteInputTokens,
        totalTokens: reported.totalTokens, // secret-scan-ok -- token count
      });

      // The context gauge, the compaction warning and the tool-result context guard.
      expect(derivePromptTokens(normalizeUsage(message.usage)), label).toBe(promptTokens);

      // pi-ai's estimateContextTokens, through the maxTokens clamp: it reads Bedrock's own totalTokens, which this
      // profile reports in full, so the reply takes as much room as the same prompt reported as input (the Global
      // profile's shape), and more than the 7 input tokens alone would.
      const output = message.usage.output;
      const noCache = { cacheRead: 0, cacheWrite: 0 };
      const asInput = room(model, message, {
        ...message.usage,
        ...noCache,
        input: promptTokens,
        totalTokens: promptTokens + output, // secret-scan-ok -- token count
      });
      expect(room(model, message), label).toBe(asInput);
      const inputAlone = room(model, message, {
        ...message.usage,
        ...noCache,
        totalTokens: message.usage.input + output, // secret-scan-ok -- token count
      });
      expect(inputAlone, label).toBeGreaterThan(asInput);

      // Cost: pi-ai's, recorded with the reply, and ours, recomputed from the usage, both at the row's cache rates.
      const expected =
        (reported.inputTokens * cost.input +
          reported.outputTokens * cost.output +
          reported.cacheReadInputTokens * cost.cacheRead +
          reported.cacheWriteInputTokens * cost.cacheWrite) /
        1_000_000;
      expect(message.usage.cost.total, label).toBeCloseTo(expected, 12);
      expect(estimateUsageCost({ usage: normalizeUsage(message.usage), cost }), label).toBeCloseTo(expected, 12);
    }
  });

  it("Kimi K3 (US), a known limit: without Bedrock's totalTokens the clamp sizes the reply as input plus output and leaves out the cache fields", async () => {
    // pi-ai's handleMetadata takes Bedrock's totalTokens or, when it is missing, input plus output, so on Converse
    // calculateContextTokens never reaches its four-field sum. Every measured response carried totalTokens; this pins
    // what a response without it would do.
    const model = bedrockModel("us.moonshotai.kimi-k3");
    const { inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens } = firstCall;
    const message = await reply(model, { inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens });
    expect(message.usage.totalTokens).toBe(inputTokens + outputTokens);

    // The gauge, the compaction warning and the tool-result context guard still count the cache fields.
    expect(derivePromptTokens(normalizeUsage(message.usage))).toBe(promptTokens);

    // The clamp does not: it leaves room for the cached part of the prompt as if it were not in the thread.
    const measured = room(model, message, {
      ...message.usage,
      totalTokens: firstCall.totalTokens, // secret-scan-ok -- token count
    });
    expect(room(model, message) - measured).toBe(cacheReadInputTokens + cacheWriteInputTokens);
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

  it("runs a Kimi K3 one-shot completion with no level at its off setting, reasoning.effort none", async () => {
    const model = prepareModelForSimpleCompletion({ model: bedrockModel("global.moonshotai.kimi-k3") });
    const message = await completeSimple(model, context, { maxTokens: 100 });
    expect(message.errorMessage).toBeUndefined();
    expect(sent[0].input.additionalModelRequestFields).toEqual({ reasoning: { effort: "none" } });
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
