// The request paths the request-contract tests drive, each the runtime's own
// code over pi-ai's real serialisers, with the request read from the body fetch
// receives. Nothing is dispatched: fetch answers 400, which every adapter
// treats as final.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model, ProviderStreamOptions, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import type { ModelHandle } from "../../test/helpers/models.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../config/config.js";
import { runProtocolProxyModel } from "../gateway/protocol-proxy-inference.js";
import { buildPlayerOneCompactorRequest, runPlayerOneCompactorCall } from "./compactor-call.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn } from "./ollama-stream.js";
import { completeSimple, getBuiltInApiProvider, streamSimple } from "./pi-api-registry.js";
import { __testing as extraParamsTesting, applyExtraParamsToAgent } from "./pi-embedded-runner/extra-params.js";
import { mapThinkingLevel } from "./pi-embedded-runner/utils.js";
import { __testing as providerCapabilitiesTesting } from "./provider-capabilities.js";
import { accountProbeDeps, probeProviderAccount } from "./providers/account-probe.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

export type Body = Record<string, unknown>;

let bodies: Body[] = [];
let realFetch: typeof globalThis.fetch;

/** Every request body fetch received since the test began. */
export function sentBodies(): Body[] {
  return bodies;
}

/**
 * Installs the capture for the calling file: fetch records each body and
 * answers 400. The provider plugin hooks are not what these tests pin, and a
 * provider outside the static capability table would load the whole plugin
 * registry, so they answer nothing.
 */
export function captureRequests(): void {
  beforeAll(() => {
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: () => undefined,
      wrapProviderStreamFn: () => undefined,
    });
    providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
  });
  afterAll(() => {
    extraParamsTesting.resetProviderRuntimeDepsForTest();
    providerCapabilitiesTesting.resetDepsForTests();
  });
  beforeEach(() => {
    bodies = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = ((_input: unknown, init?: { body?: unknown }) => {
      if (typeof init?.body === "string") {
        bodies.push(JSON.parse(init.body) as Body);
      }
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 }));
    }) as typeof globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

/** The one request fetch received since the last call, or undefined; the capture is cleared. */
export function takeBody(): Body | undefined {
  const taken = bodies;
  bodies = [];
  if (taken.length > 1) {
    throw new Error(`${taken.length} requests reached fetch where one was expected`);
  }
  return taken[0];
}

/** The model the registry hands a path for this row. */
export function modelOf(handle: ModelHandle): Model<Api> {
  const { row } = handle;
  return {
    id: row.id,
    name: row.name,
    api: row.api,
    provider: handle.provider,
    baseUrl: handle.provider === "xai" ? "https://api.x.ai/v1" : "https://fixture.example/v1",
    reasoning: row.reasoning,
    input: row.input.filter((kind) => kind !== "document"),
    cost: row.cost,
    contextWindow: row.contextWindow ?? 128_000,
    maxTokens: row.maxTokens ?? 8_000, // secret-scan-ok: output-token limit
  } as Model<Api>;
}

export const context: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

const TEST_KEY = "test-key"; // secret-scan-ok: fake test key

/**
 * A chat turn as run/attempt.ts sends it: the runtime's stream stack over the
 * registry's streamSimple, and pi-agent-core's reasoning option from the
 * chat's level (mapThinkingLevel; off sends none).
 */
export async function chatTurn(
  handle: ModelHandle,
  level: ThinkLevel,
  onPayload?: (payload: unknown) => void,
): Promise<void> {
  const agent = { streamFn: streamSimple as unknown as StreamFn };
  applyExtraParamsToAgent(agent, undefined, handle.provider, handle.id, undefined, level, "main");
  const reasoning = mapThinkingLevel(level);
  const stream = await agent.streamFn(
    modelOf(handle) as never,
    context as never,
    {
      apiKey: TEST_KEY,
      ...(reasoning === "off" ? {} : { reasoning }),
      ...(onPayload ? { onPayload } : {}),
    } as never,
  );
  await stream.result();
}

/** The provider Test: probeProviderAccount's own completeSimple call, with only the model lookup and the credential stubbed. */
export async function providerTest(handle: ModelHandle): Promise<void> {
  const saved = { ...accountProbeDeps };
  const model = modelOf(handle);
  Object.assign(accountProbeDeps, {
    discoverAuthStorage: () => ({}),
    discoverModels: async () => ({}),
    resolveModelWithRegistry: () => model,
    getApiKeyForModel: async () => ({ apiKey: TEST_KEY, mode: "api-key", source: "test" }),
    prepareProviderRuntimeAuth: async () => undefined,
  });
  try {
    await probeProviderAccount({
      config: {} as PlayerOneConfig,
      provider: handle.provider,
      model: handle.id,
      timeoutMs: 5_000,
      maxTokens: 16,
    });
  } finally {
    Object.assign(accountProbeDeps, saved);
  }
}

/** A proxied request: the protocol proxy's fixed transport for the row's API, with the caller's own options. */
export async function proxied(handle: ModelHandle, options?: Omit<ProviderStreamOptions, "apiKey">): Promise<void> {
  const model = modelOf(handle);
  const transport = getBuiltInApiProvider(model.api);
  if (!transport) {
    throw new Error(`no fixed transport for ${model.api}`);
  }
  const stream = runProtocolProxyModel({
    resolved: { id: handle.ref, model, apiKey: TEST_KEY, stream: transport.stream },
    context,
    ...(options ? { options } : {}),
  });
  await stream.result();
}

/**
 * A simple completion as titles, topic labels, helper chats and the spoken-reply
 * summary send it (simple-completion.ts): the prepared model, then completeSimple
 * with the caller's own options.
 */
export async function simpleCompletion(
  handle: ModelHandle,
  options: Partial<SimpleStreamOptions> & { maxTokens: number },
  withTool = false,
): Promise<void> {
  await completeSimple(prepareModelForSimpleCompletion({ model: modelOf(handle) }), withTool ? toolContext : context, {
    apiKey: TEST_KEY,
    ...options,
  });
}

/** The context with one tool, for a call that forces a tool choice. */
export const toolContext: Context = {
  ...context,
  tools: [
    {
      name: "lookup",
      description: "Looks something up.",
      parameters: { type: "object", properties: {} } as unknown as NonNullable<Context["tools"]>[number]["parameters"],
    },
  ],
};

/**
 * A compaction: the compactor's own request over the real completeSimple. Once
 * it is sent the call stops as an abort, which the compactor never retries,
 * so nothing after the request runs.
 */
export async function compaction(handle: ModelHandle): Promise<void> {
  const model = modelOf(handle);
  if (model.api === "ollama") {
    // Compaction runs on the registration compact.ts makes for Ollama.
    ensureCustomApiRegistered(model.api, createConfiguredOllamaStreamFn({ model }));
  }
  await runPlayerOneCompactorCall({
    request: buildPlayerOneCompactorRequest({
      systemInstruction: "Summarise.",
      userEnvelope: "<conversation>hello</conversation>",
      estimatedFixedInputTokens: 10,
      estimatedSourceInputTokens: 10,
    }),
    model,
    apiKey: TEST_KEY,
    signal: new AbortController().signal,
    contextWindowTokens: model.contextWindow, // secret-scan-ok: token budget
    complete: async (sendModel, sendContext, options) => {
      await completeSimple(sendModel, sendContext, options);
      const stop = new Error("captured");
      stop.name = "AbortError";
      throw stop;
    },
  }).catch((error: unknown) => {
    if (!(error instanceof Error && error.name === "AbortError")) {
      throw error;
    }
  });
}
