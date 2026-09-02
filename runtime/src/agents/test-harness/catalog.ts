export const TEST_HARNESS_PROVIDER_ID = "easy-test-harness";
export const TEST_HARNESS_API_KEY = "easy-test-harness-local"; // secret-scan-ok: inert loopback fixture
export const TEST_HARNESS_DEFAULT_PORT = 19791;

export const TEST_HARNESS_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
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

const API_LABELS: Record<TestHarnessApi, string> = {
  "openai-completions": "chat",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic",
};

/**
 * A model the runner must treat as unable to carry tools. `supportsTools: false`
 * empties the whole per-turn tool array, so this is the fixture for the
 * fallback-drops-its-tools path behind agency-agent#283. One per wire path at
 * the widest window; the context size is irrelevant to what it exercises.
 */
const TOOL_LESS_WINDOW = 128_000;

/**
 * The one model that declares image input. Every other harness row is text-only,
 * which makes this the primary half of a multimodal fallback chain: put it ahead
 * of any sized model and the chain has an image surface to lose, which is the
 * fixture for agency-agent#242. Same window as the tool-less row, and for the
 * same reason -- the context size is irrelevant to what it exercises.
 */
const VISION_WINDOW = 128_000;

export const TEST_HARNESS_MODELS: readonly TestHarnessModel[] = TEST_HARNESS_APIS.flatMap((api) => {
  const transport = API_LABELS[api];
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

export function isTestHarnessProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.EASY_TEST_HARNESS_PROVIDER ?? "").trim() === "1";
}

export function resolveTestHarnessPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.EASY_TEST_HARNESS_PROVIDER_PORT ?? "").trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65_536
    ? parsed
    : TEST_HARNESS_DEFAULT_PORT;
}

export function testHarnessOrigin(port: number = resolveTestHarnessPort()): string {
  return `http://127.0.0.1:${port}`;
}

export function testHarnessBaseUrl(
  api: TestHarnessApi,
  port: number = resolveTestHarnessPort(),
): string {
  const origin = testHarnessOrigin(port);
  return api === "anthropic-messages" ? origin : `${origin}/v1`;
}

export function testHarnessContextWindow(modelId: string): number | undefined {
  return TEST_HARNESS_MODELS.find((model) => model.id === modelId.trim())?.contextWindow;
}

export function isTestHarnessAnthropicModel(provider: string, modelId: string): boolean {
  return provider === TEST_HARNESS_PROVIDER_ID && modelId.startsWith("anthropic-");
}
