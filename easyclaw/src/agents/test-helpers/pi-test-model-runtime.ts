import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { AuthProfilesCredentialStore } from "../pi-model-discovery.js";

/**
 * ModelRuntime for real-pi-loop tests. pi 0.8x gates AgentSession.prompt on
 * the runtime knowing the model's provider (hasConfiguredAuth/checkAuth), so a
 * synthetic test provider must be registered, not just seeded into the
 * credential store. Returns the store too so tests can rotate runtime keys.
 */
export async function createTestModelRuntime(
  model: Model<Api>,
  credentials /* secret-scan-ok */ : AuthProfilesCredentialStore = new AuthProfilesCredentialStore({
    // secret-scan-ok: fake test store
    [model.provider]: { type: "api_key", key: "test-key" },
  }),
): Promise<{
  runtime: ModelRuntime;
  credentials/* secret-scan-ok */ : AuthProfilesCredentialStore;
}> {
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    deferInitialRefresh: true,
  });
  runtime.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    api: model.api,
    apiKey: "test-key",
    models: [
      {
        id: model.id,
        name: model.name,
        api: model.api,
        reasoning: model.reasoning,
        input: [...model.input] as ("text" | "image")[],
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens, // secret-scan-ok: model row field
      },
    ],
  });
  await runtime.finishBootstrap({ allowNetwork: false });
  return { runtime, credentials };
}
