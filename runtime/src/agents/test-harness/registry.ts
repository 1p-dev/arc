import type { ModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import {
  TEST_HARNESS_API_KEY,
  TEST_HARNESS_MODELS,
  TEST_HARNESS_PROVIDER_ID,
  isTestHarnessProviderEnabled,
  resolveTestHarnessPort,
  testHarnessBaseUrl,
} from "./catalog.js";
import { createTestHarnessServer, type TestHarnessServerHandle } from "./server.js";

type ProviderConfigInput = Parameters<ModelRegistry["registerProvider"]>[1];

interface GlobalHarnessState {
  handle?: TestHarnessServerHandle;
  port?: number;
}

function globalHarnessState(): GlobalHarnessState {
  const globals = globalThis as typeof globalThis & {
    __playerOneTestHarnessProvider?: GlobalHarnessState;
  };
  globals.__playerOneTestHarnessProvider ??= {};
  return globals.__playerOneTestHarnessProvider;
}

export function ensureTestHarnessServerStarted(): TestHarnessServerHandle | undefined {
  if (!isTestHarnessProviderEnabled()) {
    return undefined;
  }
  const globals = globalHarnessState();
  if (globals.handle) {
    return globals.handle;
  }

  const port = resolveTestHarnessPort();
  const handle = createTestHarnessServer({
    logger: {
      info: (message) => console.info(message),
      warn: (message) => console.warn(message),
    },
  });
  globals.handle = handle;
  globals.port = port;
  handle.server.on("error", (error) => {
    console.warn(
      `[test-harness] server error on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  handle.server.listen(port, "127.0.0.1", () => {
    console.info(`[test-harness] listening on http://127.0.0.1:${port}`);
  });
  handle.server.unref();
  return handle;
}

/**
 * The running harness's capture store, when the provider is enabled in this
 * process. `undefined` means the gate is off and nothing is listening -- a
 * different answer from "this session made no requests", and the only one of
 * the two that is not a defect to report as empty.
 */
export function testHarnessServerState(): TestHarnessServerHandle["state"] | undefined {
  return globalHarnessState().handle?.state;
}

export function registerTestHarnessProvider(registry: Pick<ModelRegistry, "registerProvider">): boolean {
  if (!isTestHarnessProviderEnabled()) {
    return false;
  }
  ensureTestHarnessServerStarted();
  registry.registerProvider(TEST_HARNESS_PROVIDER_ID, buildTestHarnessProviderConfig());
  return true;
}

export function buildTestHarnessProviderConfig(port: number = resolveTestHarnessPort()): ProviderConfigInput {
  const models = TEST_HARNESS_MODELS.map((model) => ({
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: testHarnessBaseUrl(model.api, port),
    reasoning: false,
    input: model.input ?? ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens, // secret-scan-ok: model output-token limit
    compat: model.compat,
  })) as NonNullable<ProviderConfigInput["models"]>;
  return {
    name: "Player One Test Harness",
    baseUrl: testHarnessBaseUrl("openai-completions", port),
    api: "openai-completions",
    apiKey: TEST_HARNESS_API_KEY, // secret-scan-ok: inert loopback fixture
    models,
  };
}

export async function stopTestHarnessServer(): Promise<void> {
  const globals = globalHarnessState();
  const server = globals.handle?.server;
  globals.handle = undefined;
  globals.port = undefined;
  if (!server?.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
