import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  ProviderStreamOptions,
  ProviderStreams,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { withEndpointKeyHeader } from "./endpoint-key-header.js";
import { wrapAssistantStreamSpecialTokens } from "./model-special-token-stream.js";
import {
  decorateVirtualTransportStream,
  isOutboundTransportApplied,
  prepareOutboundStreamCall,
  stripOutboundTransportMarkers,
} from "./providers/outbound-transport.js";
import { streamAsPlayerOnePlanModel } from "./providers/player-one-plan-models.js";
import { providerDispatchModel } from "./providers/provider-dispatch.js";
import { swapRetiredRouterKey } from "./providers/router-key-rotation.js";
import {
  readStreamAuthProfileId,
  rememberServedAccountOnStream,
  stripStreamAuthProfileId,
  wrapPlayerOneServedModel,
} from "./providers/served-model-capture.js";
import { isVirtualAccountProfileId } from "./providers/virtual-account-adapter.js";
import { withOpenAIResponsesStrictDefault, withRequestContract } from "./request-contract.js";

export type ApiStreamFunction = (
  model: Model<Api>,
  context: Context,
  options?: StreamOptions,
) => AssistantMessageEventStream;

export type ApiStreamSimpleFunction = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface ApiProvider<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> {
  api: TApi;
  stream: StreamFunction<TApi, TOptions>;
  streamSimple: StreamFunction<TApi, SimpleStreamOptions>;
}

type ApiProviderInternal = {
  api: Api;
  stream: ApiStreamFunction;
  streamSimple: ApiStreamSimpleFunction;
};

type ApiProviderRegistryEntry = {
  provider: ApiProviderInternal;
  sourceId?: string;
};

const apiProviderRegistry = new Map<Api, ApiProviderRegistryEntry>();

// #683: every provider stream this runtime takes passes through here, which is
// why the leaked-special-token rule is applied at this seam and nowhere else.
// A token stripped further downstream has already been rendered, persisted and
// replayed by the time anyone sees it. The catalogue's request contract is
// applied here for the same reason: what a model's row says it refuses (an
// effort off its ladder, a refused parameter, an output cap past its own, a
// forced tool choice) is held on every path (request-contract.ts). So is the
// header an endpoint takes its key in (Azure's `api-key`), filled from the
// call's key, the connection's, never from the config (endpoint-key-header.ts).
// And so is the real model behind a Player One AI plan: the adapter is handed
// the real id, so its request and its own id-keyed choices (Gemini's thinking
// config) are the real model's, while the message it yields keeps
// `player-one-ai` for everything Arc records (player-one-plan-models.ts). And so is which account served: the final
// message is linked, in process memory only, to the auth profile id the call carried, for usage.db's hashed
// `account_ref` (served-model-capture.ts).
function wrapStream<TApi extends Api, TOptions extends StreamOptions>(
  api: TApi,
  streamFn: StreamFunction<TApi, TOptions>,
): ApiStreamFunction {
  return (requested, context, options) => {
    if (requested.api !== api) {
      throw new Error(`Mismatched api: ${requested.api} expected ${api}`);
    }
    // A provider's own request facts (GitHub Copilot's host and integration header), whatever path sent it.
    const model = providerDispatchModel(requested, options?.apiKey);
    const authProfileId = readStreamAuthProfileId(options);
    const sendOptions = stripOutboundTransportMarkers(
      stripStreamAuthProfileId(
        withOpenAIResponsesStrictDefault(model, withEndpointKeyHeader(model, withRequestContract(model, options))),
      ),
    ) as TOptions;
    const inner = rememberServedAccountOnStream(
      wrapPlayerOneServedModel(
        model,
        () =>
          streamAsPlayerOnePlanModel(model, (dispatched) => streamFn(dispatched as Model<TApi>, context, sendOptions)),
        { signal: options?.signal, authProfileId },
      ),
      authProfileId,
    );
    return wrapAssistantStreamSpecialTokens(inner, model);
  };
}

function wrapStreamSimple<TApi extends Api>(
  api: TApi,
  streamFn: StreamFunction<TApi, SimpleStreamOptions>,
): ApiStreamSimpleFunction {
  return (requested, context, options) => {
    if (requested.api !== api) {
      throw new Error(`Mismatched api: ${requested.api} expected ${api}`);
    }
    const model = providerDispatchModel(requested, options?.apiKey);
    const authProfileId = readStreamAuthProfileId(options);
    const sendOptions = stripOutboundTransportMarkers(
      stripStreamAuthProfileId(
        withOpenAIResponsesStrictDefault(model, withEndpointKeyHeader(model, withRequestContract(model, options))),
      ),
    );
    const inner = rememberServedAccountOnStream(
      wrapPlayerOneServedModel(
        model,
        () =>
          streamAsPlayerOnePlanModel(model, (dispatched) => streamFn(dispatched as Model<TApi>, context, sendOptions)),
        { signal: options?.signal, authProfileId },
      ),
      authProfileId,
    );
    return wrapAssistantStreamSpecialTokens(inner, model);
  };
}

export function registerApiProvider<TApi extends Api, TOptions extends StreamOptions>(
  provider: ApiProvider<TApi, TOptions>,
  sourceId?: string,
): void {
  apiProviderRegistry.set(provider.api, {
    provider: {
      api: provider.api,
      stream: wrapStream(provider.api, provider.stream),
      streamSimple: wrapStreamSimple(provider.api, provider.streamSimple),
    },
    sourceId,
  });
}

export function getApiProvider(api: Api): ApiProviderInternal | undefined {
  return apiProviderRegistry.get(api)?.provider;
}

export function getApiProviders(): ApiProviderInternal[] {
  return Array.from(apiProviderRegistry.values(), (entry) => entry.provider);
}

export function unregisterApiProviders(sourceId: string): void {
  for (const [api, entry] of apiProviderRegistry.entries()) {
    if (entry.sourceId === sourceId) {
      apiProviderRegistry.delete(api);
    }
  }
}

const anthropicMessagesStreams = anthropicMessagesApi();
const azureOpenAIResponsesStreams = azureOpenAIResponsesApi();
const bedrockConverseStreamStreams = bedrockConverseStreamApi();
const googleGenerativeAIStreams = googleGenerativeAIApi();
const googleVertexStreams = googleVertexApi();
const mistralConversationsStreams = mistralConversationsApi();
const openAICodexResponsesStreams = openAICodexResponsesApi();
const openAICompletionsStreams = openAICompletionsApi();
const openAIResponsesStreams = openAIResponsesApi();
const piMessagesStreams = piMessagesApi();

const BUILTIN_APIS: ReadonlyArray<readonly [Api, ProviderStreams]> = [
  ["anthropic-messages", anthropicMessagesStreams],
  ["openai-completions", openAICompletionsStreams],
  ["openai-responses", openAIResponsesStreams],
  ["openai-codex-responses", openAICodexResponsesStreams],
  ["azure-openai-responses", azureOpenAIResponsesStreams],
  ["google-generative-ai", googleGenerativeAIStreams],
  ["google-vertex", googleVertexStreams],
  ["mistral-conversations", mistralConversationsStreams],
  ["bedrock-converse-stream", bedrockConverseStreamStreams],
  ["pi-messages", piMessagesStreams],
];

/**
 * The fixed adapters as public raw inference calls them: each call's own key
 * also in the header its endpoint names (endpoint-key-header.ts), built once so
 * each adapter keeps one identity.
 */
type BuiltInStreams = Pick<ProviderStreams, "stream" | "streamSimple">;

function withEndpointKeyHeaders(streams: ProviderStreams): BuiltInStreams {
  // The provider's own request facts here too (`providers/provider-dispatch.ts`): Arc's endpoint sends through these
  // fixed adapters, and a GitHub Copilot request without them reached the wrong host with no integration header.
  return {
    stream: (requested, context, options) => {
      const model = providerDispatchModel(requested, options?.apiKey);
      const authProfileId = readStreamAuthProfileId(options);
      const sendOptions = stripOutboundTransportMarkers(
        stripStreamAuthProfileId(withOpenAIResponsesStrictDefault(model, withEndpointKeyHeader(model, options))),
      );
      return rememberServedAccountOnStream(
        wrapPlayerOneServedModel(
          model,
          () => streamAsPlayerOnePlanModel(model, (dispatched) => streams.stream(dispatched, context, sendOptions)),
          { signal: options?.signal, authProfileId },
        ),
        authProfileId,
      );
    },
    streamSimple: (requested, context, options) => {
      const model = providerDispatchModel(requested, options?.apiKey);
      const authProfileId = readStreamAuthProfileId(options);
      const sendOptions = stripOutboundTransportMarkers(
        stripStreamAuthProfileId(withOpenAIResponsesStrictDefault(model, withEndpointKeyHeader(model, options))),
      );
      return rememberServedAccountOnStream(
        wrapPlayerOneServedModel(
          model,
          () =>
            streamAsPlayerOnePlanModel(model, (dispatched) => streams.streamSimple(dispatched, context, sendOptions)),
          { signal: options?.signal, authProfileId },
        ),
        authProfileId,
      );
    },
  };
}

const ENDPOINT_KEY_STREAMS = new Map<Api, BuiltInStreams>(
  BUILTIN_APIS.map(([api, streams]): [Api, BuiltInStreams] => [api, withEndpointKeyHeaders(streams)]),
);

function endpointKeyStreams(api: Api): BuiltInStreams {
  const streams = ENDPOINT_KEY_STREAMS.get(api);
  if (!streams) {
    throw new Error(`No built-in API adapter for api: ${api}`);
  }
  return streams;
}

/**
 * A call tagged with a router account (`<provider>:via:<adapter>:<prefix>`) goes through its router, here as in
 * `stream` below: Arc's endpoint (protocol-proxy-inference.ts) and a harness's list (harness-pool/translated.ts) send
 * through these fixed adapters, and without this they sent the router's key to the provider's own host (T-1206).
 * The router's adapter of the prepared wire is also a fixed one: an extension's adapter never serves the endpoint.
 */
function withRouterAccountTransport(api: Api): BuiltInStreams {
  const route = <K extends keyof BuiltInStreams>(kind: K): BuiltInStreams[K] =>
    ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
      const authProfileId = readStreamAuthProfileId(options);
      if (authProfileId && isVirtualAccountProfileId(authProfileId) && !isOutboundTransportApplied(options)) {
        const prepared = prepareOutboundStreamCall(model, options as Record<PropertyKey, unknown> | undefined);
        if (prepared.handled) {
          const send = endpointKeyStreams(prepared.model.api)[kind] as ApiStreamSimpleFunction;
          return decorateVirtualTransportStream(
            send(prepared.model, context, prepared.options as SimpleStreamOptions | undefined),
            {
              transport: prepared.transport,
              readLastTrace: prepared.readLastTrace,
              readLastResponse: prepared.readLastResponse,
            },
          );
        }
      }
      return (endpointKeyStreams(api)[kind] as ApiStreamSimpleFunction)(model, context, swapRetiredRouterKey(options));
    }) as BuiltInStreams[K];
  return { stream: route("stream"), streamSimple: route("streamSimple") };
}

const BUILTIN_API_MAP = new Map<Api, BuiltInStreams>(
  BUILTIN_APIS.map(([api]): [Api, BuiltInStreams] => [api, withRouterAccountTransport(api)]),
);

/**
 * Resolve only Player One's fixed Pi API adapters.
 *
 * The compatibility registry below is intentionally mutable so installed
 * extensions can replace or add APIs for agent runs. Public raw inference must
 * not inherit that authority, so it uses these fixed adapters (BUILTIN_API_MAP).
 */
export function getBuiltInApiProvider(api: Api): BuiltInStreams | undefined {
  return BUILTIN_API_MAP.get(api);
}

export function registerBuiltInApiProviders(): void {
  for (const [api, streams] of BUILTIN_APIS) {
    if (!getApiProvider(api)) {
      // oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
      registerApiProvider({ api, stream: streams.stream, streamSimple: streams.streamSimple });
    }
  }
}

export function resetApiProviders(): void {
  apiProviderRegistry.clear();
  registerBuiltInApiProviders();
}

registerBuiltInApiProviders();

/** pi-ai's marker for ambient credentials (the host's AWS or Google identity): a stand-in, never a key. */
export const AMBIENT_AUTH_MARKER = "<authenticated>";

// No key is filled in here. pi-ai's own stream layer takes a provider's key
// from the environment when a call carries none; Player One's does not: a call
// carries the key chat's dispatch resolved from the provider's connection
// (model-auth.ts), or none, and a provider key in the environment is never
// used to call a provider (operator, 2026-11-12; plan one-provider-connection,
// phase 7). Bedrock's and Vertex's host credentials are read by their own
// adapters, which is why a call without a key still reaches them.

function resolveApiProvider(api: Api): ApiProviderInternal {
  const provider = getApiProvider(api);
  if (!provider) {
    throw new Error(`No API provider registered for api: ${api}`);
  }
  return provider;
}

export function stream<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: ProviderStreamOptions,
): AssistantMessageEventStream {
  const authProfileId = readStreamAuthProfileId(options);
  if (authProfileId && isVirtualAccountProfileId(authProfileId) && !isOutboundTransportApplied(options)) {
    const prepared = prepareOutboundStreamCall(model, options as Record<PropertyKey, unknown> | undefined);
    if (prepared.handled) {
      return decorateVirtualTransportStream(
        resolveApiProvider(prepared.model.api).stream(
          prepared.model,
          context,
          prepared.options as ProviderStreamOptions | undefined,
        ),
        {
          transport: prepared.transport,
          readLastTrace: prepared.readLastTrace,
          readLastResponse: prepared.readLastResponse,
        },
      );
    }
  }
  // A direct call carrying a router key Arc retired sends the current one (router-key-rotation.ts, T-1206).
  return resolveApiProvider(model.api).stream(model, context, swapRetiredRouterKey(options));
}

export async function complete<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: ProviderStreamOptions,
): Promise<AssistantMessage> {
  return stream(model, context, options).result();
}

export function streamSimple<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const authProfileId = readStreamAuthProfileId(options);
  if (authProfileId && isVirtualAccountProfileId(authProfileId) && !isOutboundTransportApplied(options)) {
    const prepared = prepareOutboundStreamCall(model, options as Record<PropertyKey, unknown> | undefined);
    if (prepared.handled) {
      return decorateVirtualTransportStream(
        resolveApiProvider(prepared.model.api).streamSimple(
          prepared.model,
          context,
          prepared.options as SimpleStreamOptions | undefined,
        ),
        {
          transport: prepared.transport,
          readLastTrace: prepared.readLastTrace,
          readLastResponse: prepared.readLastResponse,
        },
      );
    }
  }
  return resolveApiProvider(model.api).streamSimple(model, context, swapRetiredRouterKey(options));
}

export async function completeSimple<TApi extends Api>(
  model: Model<TApi>,
  context: Context,
  options?: SimpleStreamOptions,
): Promise<AssistantMessage> {
  return streamSimple(model, context, options).result();
}

// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamAnthropic = anthropicMessagesStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleAnthropic = anthropicMessagesStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamAzureOpenAIResponses = azureOpenAIResponsesStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleAzureOpenAIResponses = azureOpenAIResponsesStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamGoogle = googleGenerativeAIStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleGoogle = googleGenerativeAIStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamGoogleVertex = googleVertexStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleGoogleVertex = googleVertexStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamMistral = mistralConversationsStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleMistral = mistralConversationsStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamOpenAICodexResponses = openAICodexResponsesStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleOpenAICodexResponses = openAICodexResponsesStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamOpenAICompletions = openAICompletionsStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleOpenAICompletions = openAICompletionsStreams.streamSimple;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamOpenAIResponses = openAIResponsesStreams.stream;
// oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
export const streamSimpleOpenAIResponses = openAIResponsesStreams.streamSimple;
