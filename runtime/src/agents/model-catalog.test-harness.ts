import { afterEach, beforeEach, vi } from "vitest";
import { resetProviderRuntimeHookCacheForTest } from "../plugins/provider-runtime.js";
import { __setModelCatalogImportForTest, resetModelCatalogCacheForTest } from "./model-catalog.js";

export type PiSdkModule = typeof import("./pi-model-discovery.js");

// NOTE: vi.mock calls for modules that model-catalog.ts imports STATICALLY
// must live in the test file itself (vitest hoists them above its imports);
// registering them here is too late -- model-catalog.js links against the
// real modules before this harness module evaluates. The mocks are at the
// top of model-catalog.test.ts.

export function installModelCatalogTestHooks() {
  beforeEach(() => {
    resetModelCatalogCacheForTest();
    resetProviderRuntimeHookCacheForTest();
    // Isolate the curated-media emission (loadModelCatalog now emits curated
    // image rows for CONNECTED providers) from the host machine's credentials,
    // so these tests assert catalogue assembly, not the dev box's API keys.
    for (const envVar of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "OPENAI_API_KEY",
      "OPENAI_API_KEYS",
      "FAL_KEY",
    ]) {
      vi.stubEnv(envVar, "");
    }
  });

  afterEach(() => {
    __setModelCatalogImportForTest();
    resetModelCatalogCacheForTest();
    resetProviderRuntimeHookCacheForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
}

export function mockCatalogImportFailThenRecover() {
  let call = 0;
  __setModelCatalogImportForTest(async () => {
    call += 1;
    if (call === 1) {
      throw new Error("boom");
    }
    return {
      discoverAuthStorage: () => ({}),
      AuthStorage: class {},
      discoverModels: () => ({
        getAll: () => [{ id: "gpt-4.1", name: "GPT-4.1", provider: "openai" }],
      }),
    } as unknown as PiSdkModule;
  });
  return () => call;
}
