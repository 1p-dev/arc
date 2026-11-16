import { TEST_HARNESS_PROVIDER_ID } from "../../canon/fixture-providers.js";
import type { ModelCatalogEntry } from "../model-catalog.js";

export { TEST_HARNESS_PROVIDER_ID };
export const TEST_HARNESS_API_KEY = "player-one-test-harness-local"; // secret-scan-ok: inert loopback fixture
export const TEST_HARNESS_DEFAULT_PORT = 19791;

/**
 * The model APIs the harness answers, one set of rows each. Every API a chat
 * turn can reach has one, so a test of any of them runs without a real
 * provider. Three speak a wire another API speaks too, through an SDK of their
 * own: Azure OpenAI Responses is the Responses wire with Azure's query and key
 * header, Gemini on Vertex is Google's wire on Vertex's path, and Mistral's
 * conversations adapter posts to the chat completions path.
 */
export const TEST_HARNESS_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "openai-codex-responses",
  "google-generative-ai",
  "ollama",
  "bedrock-converse-stream",
  "azure-openai-responses",
  "google-vertex",
  "mistral-conversations",
] as const;

export type TestHarnessApi = (typeof TEST_HARNESS_APIS)[number];

export interface TestHarnessModel {
  id: string;
  name: string;
  api: TestHarnessApi;
  contextWindow: number;
  maxTokens: number;
  /** Declared input modalities; every model is text-only unless it says otherwise. */
  input?: Array<"text" | "image">;
  compat?: { supportsToolSearch?: boolean; supportsTools?: boolean };
}

const WINDOWS = [16_000, 32_000, 64_000, 128_000] as const;

/** The label each API's row ids start with: `chat-64k`, `vertex-128k-notools`. */
export const TEST_HARNESS_API_LABELS: Readonly<Record<TestHarnessApi, string>> = {
  "openai-completions": "chat",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic",
  "openai-codex-responses": "codex",
  "google-generative-ai": "google",
  ollama: "ollama",
  "bedrock-converse-stream": "bedrock",
  "azure-openai-responses": "azure",
  "google-vertex": "vertex",
  "mistral-conversations": "mistral",
};

/**
 * A model the runner must treat as unable to carry tools. `supportsTools: false`
 * empties the whole per-turn tool array, so this is the fixture for the
 * fallback-drops-its-tools path behind old tracker #283. One per wire path at
 * the widest window; the context size is irrelevant to what it exercises.
 */
const TOOL_LESS_WINDOW = 128_000;

/**
 * The one model that declares image input. Every other harness row is text-only,
 * which makes this the primary half of a multimodal fallback chain: put it ahead
 * of any sized model and the chain has an image surface to lose, which is the
 * fixture for old tracker #242. Same window as the tool-less row, and for the
 * same reason -- the context size is irrelevant to what it exercises.
 */
const VISION_WINDOW = 128_000;

export const TEST_HARNESS_MODELS: readonly TestHarnessModel[] = TEST_HARNESS_APIS.flatMap((api) => {
  const transport = TEST_HARNESS_API_LABELS[api];
  const sized = WINDOWS.map((contextWindow) => {
    const windowLabel = `${Math.floor(contextWindow / 1000)}k`;
    return {
      id: `${transport}-${windowLabel}`,
      name: `Test Harness ${transport} ${windowLabel}`,
      api,
      contextWindow,
      maxTokens: contextWindow <= 32_000 ? 4_096 : 8_192, // secret-scan-ok: model output limit
      ...(api === "openai-responses" ? { compat: { supportsToolSearch: true } } : {}),
    };
  });
  const windowLabel = `${Math.floor(TOOL_LESS_WINDOW / 1000)}k`;
  return [
    ...sized,
    {
      id: `${transport}-${windowLabel}-notools`,
      name: `Test Harness ${transport} ${windowLabel} (no tools)`,
      api,
      contextWindow: TOOL_LESS_WINDOW,
      maxTokens: 8_192, // secret-scan-ok: model output limit
      compat: { supportsTools: false },
    },
    {
      id: `${transport}-${Math.floor(VISION_WINDOW / 1000)}k-vision`,
      name: `Test Harness ${transport} ${Math.floor(VISION_WINDOW / 1000)}k (vision)`,
      api,
      contextWindow: VISION_WINDOW,
      maxTokens: 8_192, // secret-scan-ok: model output limit
      input: ["text", "image"],
    },
  ];
});

/**
 * The harness's image generation model. It returns avatars from the runtime's
 * avatar pool as test images (see image-generation.ts); it is not a chat model
 * and is not on the chat registry.
 */
export const TEST_HARNESS_IMAGE_MODEL_ID = "avatar-image";

/**
 * What the harness's models declare, for the model list (`models.list`),
 * when the harness is enabled. The harness is not in the curated catalogue, so
 * without this its models declare nothing, and a list that shows an
 * undeclared provider's models wholesale (the Image Models page's "imported"
 * rows) showed every harness chat model as a possible image generator.
 *
 * - The chat models declare only that they make no images. Nothing else, so
 *   routing, badges and tool support read them exactly as before.
 * - The avatar model declares what a catalogue image-generation row declares:
 *   it makes images and does nothing else, so chat pickers leave it out and
 *   the router never leads with it.
 */
export function testHarnessCatalogEntries(env: NodeJS.ProcessEnv = process.env): ModelCatalogEntry[] {
  if (!isTestHarnessProviderEnabled(env)) {
    return [];
  }
  return [
    ...TEST_HARNESS_MODELS.map(
      (model): ModelCatalogEntry => ({
        id: model.id,
        name: model.name,
        provider: TEST_HARNESS_PROVIDER_ID,
        capabilities: { image: "unsupported" },
      }),
    ),
    {
      id: TEST_HARNESS_IMAGE_MODEL_ID,
      name: "Test Harness avatar image",
      provider: TEST_HARNESS_PROVIDER_ID,
      input: ["text"],
      capabilities: {
        agentic: "limited",
        vision: "unsupported",
        image: "native",
        chat: "unsupported",
        "tool-use": "unsupported",
      },
      tagline: "Test images: a random avatar from the runtime's avatar pool, at no cost.",
    },
  ];
}

export function isTestHarnessProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PLAYER_ONE_TEST_HARNESS_PROVIDER ?? "").trim() === "1";
}

export function resolveTestHarnessPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT ?? "").trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65_536 ? parsed : TEST_HARNESS_DEFAULT_PORT;
}

export function testHarnessOrigin(port: number = resolveTestHarnessPort()): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * Each adapter appends its own path: Anthropic's `/v1/messages`, Ollama's
 * `/api/chat`, Bedrock's `/model/...`, Mistral's `/v1/chat/completions`, and
 * Vertex's `publishers/google/models/...` after the version its base names.
 */
export function testHarnessBaseUrl(api: TestHarnessApi, port: number = resolveTestHarnessPort()): string {
  const origin = testHarnessOrigin(port);
  if (
    api === "anthropic-messages" ||
    api === "ollama" ||
    api === "bedrock-converse-stream" ||
    api === "mistral-conversations"
  ) {
    return origin;
  }
  return api === "google-generative-ai" ? `${origin}/v1beta` : `${origin}/v1`;
}

/**
 * The inert key the harness's Codex rows are sent with. pi-ai's Codex adapter
 * reads the ChatGPT account id out of its key as a JWT and refuses a key that
 * is not one, so the harness's plain key would not do. This one carries a
 * fixture account id, is unsigned, and means nothing outside the loopback.
 */
export function testHarnessCodexToken(): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    part({ alg: "none", typ: "JWT" }),
    part({ "https://api.openai.com/auth": { chatgpt_account_id: TEST_HARNESS_PROVIDER_ID } }),
    "harness",
  ].join(".");
}

export function testHarnessContextWindow(modelId: string): number | undefined {
  return TEST_HARNESS_MODELS.find((model) => model.id === modelId.trim())?.contextWindow;
}

export function isTestHarnessAnthropicModel(provider: string, modelId: string): boolean {
  return provider === TEST_HARNESS_PROVIDER_ID && modelId.startsWith("anthropic-");
}
