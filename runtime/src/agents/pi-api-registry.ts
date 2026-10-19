import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import { detectAwsCredentialSource } from "./aws-credentials.js";
import { wrapAssistantStreamSpecialTokens } from "./model-special-token-stream.js";
import { withReasoningEffortContract } from "./reasoning-effort-contract.js";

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
// replayed by the time anyone sees it. The catalogue's effort contract is
// applied here for the same reason: a model whose effort is not adjustable gets
// no reasoning effort on any path (reasoning-effort-contract.ts).
function wrapStream<TApi extends Api, TOptions extends StreamOptions>(
  api: TApi,
  streamFn: StreamFunction<TApi, TOptions>,
): ApiStreamFunction {
  return (model, context, options) => {
    if (model.api !== api) {
      throw new Error(`Mismatched api: ${model.api} expected ${api}`);
    }
    const sendOptions = withReasoningEffortContract(model, options) as TOptions;
    return wrapAssistantStreamSpecialTokens(streamFn(model as Model<TApi>, context, sendOptions), model);
  };
}

function wrapStreamSimple<TApi extends Api>(
  api: TApi,
  streamFn: StreamFunction<TApi, SimpleStreamOptions>,
): ApiStreamSimpleFunction {
  return (model, context, options) => {
    if (model.api !== api) {
      throw new Error(`Mismatched api: ${model.api} expected ${api}`);
    }
    const sendOptions = withReasoningEffortContract(model, options);
    return wrapAssistantStreamSpecialTokens(streamFn(model as Model<TApi>, context, sendOptions), model);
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

const BUILTIN_API_MAP = new Map<Api, ProviderStreams>(BUILTIN_APIS);

/**
 * Resolve only Player One's fixed Pi API adapters.
 *
 * The compatibility registry below is intentionally mutable so installed
 * extensions can replace or add APIs for agent runs. Public raw inference must
 * not inherit that authority, so it uses these original function references.
 */
export function getBuiltInApiProvider(api: Api): Pick<ProviderStreams, "stream" | "streamSimple"> | undefined {
  const streams = BUILTIN_API_MAP.get(api);
  // oxlint-disable-next-line typescript/unbound-method -- pi-ai's `lazyApi` returns arrow functions, so there is no `this` to lose.
  return streams ? { stream: streams.stream, streamSimple: streams.streamSimple } : undefined;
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

function hasExplicitApiKey(apiKey: string | undefined): boolean {
  return typeof apiKey === "string" && apiKey.trim().length > 0;
}

export const AMBIENT_AUTH_MARKER = "<authenticated>";

const API_KEY_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  "ant-ling": ["ANT_LING_API_KEY"],
  anthropic: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  "azure-openai-responses": ["AZURE_OPENAI_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  google: ["GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  huggingface: ["HF_TOKEN"],
  "kimi-coding": ["KIMI_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_CN_API_KEY"],
  radius: ["RADIUS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  xai: ["XAI_API_KEY"],
  xiaomi: ["XIAOMI_API_KEY"],
  "xiaomi-token-plan-ams": ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
  "xiaomi-token-plan-cn": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  "xiaomi-token-plan-sgp": ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
};

function readEnvValue(name: string, env?: Record<string, string>): string | undefined {
  return env?.[name] || process.env[name] || undefined;
}

function hasGoogleVertexAdc(env?: Record<string, string>): boolean {
  const explicitCredentialsPath = readEnvValue("GOOGLE_APPLICATION_CREDENTIALS", env);
  const credentialsExist = explicitCredentialsPath
    ? existsSync(explicitCredentialsPath)
    : existsSync(join(homedir(), ".config", "gcloud", "application_default_credentials.json"));
  const hasProject = Boolean(readEnvValue("GOOGLE_CLOUD_PROJECT", env) || readEnvValue("GCLOUD_PROJECT", env));
  const hasLocation = Boolean(readEnvValue("GOOGLE_CLOUD_LOCATION", env));
  return credentialsExist && hasProject && hasLocation;
}

/** The shared AWS credential detector, over the call's scoped env laid on the process env (readEnvValue's order). */
function hasAmazonBedrockAuth(env?: Record<string, string>): boolean {
  const scoped = Object.fromEntries(Object.entries(env ?? {}).filter(([, value]) => Boolean(value)));
  return detectAwsCredentialSource({ ...process.env, ...scoped }) !== undefined;
}

export function getEnvApiKey(provider: string, env?: Record<string, string>): string | undefined {
  const candidates = API_KEY_ENV_VARS[provider];
  if (candidates) {
    for (const envVar of candidates) {
      // A platform credential (GROQ_API_KEY, Player One Provider's voice key) never
      // authenticates a model request (canon/player-one-voice.ts).
      if (isPlatformCredentialEnvironmentKey(envVar)) {
        continue;
      }
      const value = readEnvValue(envVar, env);
      if (value) {
        return value;
      }
    }
  }
  if (provider === "google-vertex") {
    const apiKey = readEnvValue("GOOGLE_CLOUD_API_KEY", env); // secret-scan-ok: runtime environment lookup
    return apiKey || (hasGoogleVertexAdc(env) ? AMBIENT_AUTH_MARKER : undefined);
  }
  if (provider === "amazon-bedrock" && hasAmazonBedrockAuth(env)) {
    return AMBIENT_AUTH_MARKER;
  }
  return undefined;
}

function withEnvApiKey<TOptions extends StreamOptions>(
  model: Model<Api>,
  options: TOptions | undefined,
): TOptions | undefined {
  if (hasExplicitApiKey(options?.apiKey)) {
    return options;
  }
  const apiKey = getEnvApiKey(model.provider, options?.env); // secret-scan-ok: runtime environment lookup
  if (!apiKey || apiKey === AMBIENT_AUTH_MARKER) {
    return options;
  }
  return { ...options, apiKey } as TOptions;
}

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
  return resolveApiProvider(model.api).stream(model, context, withEnvApiKey(model, options));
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
  return resolveApiProvider(model.api).streamSimple(model, context, withEnvApiKey(model, options));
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
