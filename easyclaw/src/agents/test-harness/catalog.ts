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
  compat?: { supportsToolSearch?: boolean };
}

const WINDOWS = [16_000, 32_000, 64_000, 128_000] as const;

const API_LABELS: Record<TestHarnessApi, string> = {
  "openai-completions": "chat",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic",
};

export const TEST_HARNESS_MODELS: readonly TestHarnessModel[] = TEST_HARNESS_APIS.flatMap((api) =>
  WINDOWS.map((contextWindow) => {
    const windowLabel = `${Math.floor(contextWindow / 1000)}k`;
    const transport = API_LABELS[api];
    return {
      id: `${transport}-${windowLabel}`,
      name: `Test Harness ${transport} ${windowLabel}`,
      api,
      contextWindow,
      maxTokens: contextWindow <= 32_000 ? 4_096 : 8_192, // secret-scan-ok: model output limit
      ...(api === "openai-responses" ? { compat: { supportsToolSearch: true } } : {}),
    };
  }),
);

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
