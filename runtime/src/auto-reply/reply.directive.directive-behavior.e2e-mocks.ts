import { vi, type Mock } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import openrouterPlugin from "../../extensions/openrouter/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";

export const runEmbeddedPiAgentMock: Mock = vi.fn();

vi.mock("../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  runEmbeddedPiAgent: (...args: unknown[]) => runEmbeddedPiAgentMock(...args),
  queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
}));

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(),
}));

// The cases connect their providers (the router keeps only connected
// providers' rows, #1000), and a connected provider's hooks are read from its
// plugin. Through the loader that is a cold jiti transpile of each extension,
// 40-120 s, which timed these files out in Ops' pool: hand the loader's
// provider snapshot the same plugins imported through vitest instead.
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, ollamaPlugin, openaiPlugin, openrouterPlugin]);
