import { expect } from "vitest";

/**
 * The model ref the fixture plugin's missing-auth hint recommends. One
 * constant shared between the fixture message (provider-runtime.test.ts) and
 * the assertion below: these were two hard-coded ids in two files, and an
 * id-rename sweep updated one without the other. The suite tests hook
 * dispatch, not real models, so the id is deliberately synthetic -- a sweep
 * retargeting real catalogue ids has no business matching it.
 */
export const CODEX_MISSING_AUTH_HINT_REF = "openai-codex/test-hint-model";

export const openaiCodexCatalogEntries = [
  { provider: "openai", id: "gpt-5.2", name: "GPT-5.2" },
  { provider: "openai", id: "gpt-5.2-pro", name: "GPT-5.2 Pro" },
  { provider: "openai", id: "gpt-5-mini", name: "GPT-5 mini" },
  { provider: "openai", id: "gpt-5-nano", name: "GPT-5 nano" },
  { provider: "openai-codex", id: "gpt-5.4", name: "GPT-5.4" },
];

export const expectedAugmentedOpenaiCodexCatalogEntries = [
  { provider: "openai", id: "gpt-5.5", name: "gpt-5.5" },
  { provider: "openai", id: "gpt-5.5-pro", name: "gpt-5.5-pro" },
  { provider: "openai", id: "gpt-5.4", name: "gpt-5.4" },
  { provider: "openai", id: "gpt-5.4-pro", name: "gpt-5.4-pro" },
  { provider: "openai", id: "gpt-5.4-mini", name: "gpt-5.4-mini" },
  { provider: "openai", id: "gpt-5.4-nano", name: "gpt-5.4-nano" },
  { provider: "openai-codex", id: "gpt-5.5", name: "gpt-5.5" },
  { provider: "openai-codex", id: "gpt-5.4", name: "gpt-5.4" },
  {
    provider: "openai-codex",
    id: "gpt-5.3-codex-spark",
    name: "gpt-5.3-codex-spark",
  },
];

/**
 * Two callers drive this: provider-runtime.test.ts dispatches through a
 * fixture plugin whose hint names the synthetic ref above, while
 * contracts/catalog.contract.test.ts drives the real bundled openai provider,
 * whose hint names the curated-catalogue default. The expected ref is
 * therefore a parameter -- pinning one literal for both is what let the
 * fixture-side rename break the contract suite.
 */
export function expectCodexMissingAuthHint(
  buildProviderMissingAuthMessageWithPlugin: (params: {
    provider: string;
    env: NodeJS.ProcessEnv;
    context: {
      env: NodeJS.ProcessEnv;
      provider: string;
      listProfileIds: (providerId: string) => string[];
    };
  }) => string | undefined,
  expectedModelRef: string = CODEX_MISSING_AUTH_HINT_REF,
) {
  expect(
    buildProviderMissingAuthMessageWithPlugin({
      provider: "openai",
      env: process.env,
      context: {
        env: process.env,
        provider: "openai",
        listProfileIds: (providerId) => (providerId === "openai-codex" ? ["p1"] : []),
      },
    }),
  ).toContain(expectedModelRef);
}

export function expectCodexBuiltInSuppression(
  resolveProviderBuiltInModelSuppression: (params: {
    env: NodeJS.ProcessEnv;
    context: {
      env: NodeJS.ProcessEnv;
      provider: string;
      modelId: string;
    };
  }) => unknown,
) {
  expect(
    resolveProviderBuiltInModelSuppression({
      env: process.env,
      context: {
        env: process.env,
        provider: "azure-openai-responses",
        modelId: "gpt-5.3-codex-spark",
      },
    }),
  ).toMatchObject({
    suppress: true,
    errorMessage: expect.stringContaining("openai-codex/gpt-5.3-codex-spark"),
  });
}

export async function expectAugmentedCodexCatalog(
  augmentModelCatalogWithProviderPlugins: (params: {
    env: NodeJS.ProcessEnv;
    context: {
      env: NodeJS.ProcessEnv;
      entries: typeof openaiCodexCatalogEntries;
    };
  }) => Promise<unknown>,
) {
  await expect(
    augmentModelCatalogWithProviderPlugins({
      env: process.env,
      context: {
        env: process.env,
        entries: openaiCodexCatalogEntries,
      },
    }),
  ).resolves.toEqual(expectedAugmentedOpenaiCodexCatalogEntries);
}
