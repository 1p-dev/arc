import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  __testing,
  isAnthropicProviderFamily,
  isOpenAiProviderFamily,
  requiresOpenAiCompatibleAnthropicToolPayload,
  resolveProviderCapabilities,
  resolveTranscriptToolCallIdMode,
  shouldDropThinkingBlocksForModel,
  shouldSanitizeGeminiThoughtSignaturesForModel,
  supportsOpenAiCompatTurnValidation,
  usesMoonshotThinkingPayloadCompat,
} from "./provider-capabilities.js";

// Injected through the __testing seam instead of vi.mock: module-identity
// mocking silently missed here before (the real plugin registry loaded inside
// this unit test, minutes per call on a cold jiti cache). The seam makes the
// boundary explicit and interception-proof. Bundled providers resolve from the
// static BUNDLED_PROVIDER_CAPABILITIES table and must NEVER reach this lookup;
// only unknown (workspace / third-party) provider ids may.
const resolveProviderCapabilitiesWithPluginMock = vi.fn(
  (params: {
    provider: string;
  }): Partial<ReturnType<typeof resolveProviderCapabilities>> | undefined => {
    switch (params.provider) {
      case "workspace-fake":
        return {
          openAiCompatTurnValidation: false,
          geminiThoughtSignatureSanitization: true,
          geminiThoughtSignatureModelHints: ["gemini"],
        };
      // A provider with #888 step 2 switched on, as a bundled row would be.
      case "workspace-claude-replay":
        return {
          providerFamily: "anthropic",
          dropThinkingBlockModelHints: ["claude"],
          anthropicThinkingReplay: true,
        };
      default:
        return undefined;
    }
  },
);

beforeEach(() => {
  resolveProviderCapabilitiesWithPluginMock.mockClear();
  __testing.setResolveProviderCapabilitiesWithPluginForTest(
    resolveProviderCapabilitiesWithPluginMock,
  );
});

afterEach(() => {
  __testing.resetDepsForTests();
});

describe("resolveProviderCapabilities", () => {
  it("returns provider-owned anthropic defaults for ordinary providers", () => {
    expect(resolveProviderCapabilities("anthropic")).toEqual({
      anthropicToolSchemaMode: "native",
      anthropicToolChoiceMode: "native",
      openAiPayloadNormalizationMode: "default",
      providerFamily: "anthropic",
      preserveAnthropicThinkingSignatures: true,
      openAiCompatTurnValidation: true,
      geminiThoughtSignatureSanitization: false,
      transcriptToolCallIdMode: "default",
      transcriptToolCallIdModelHints: [],
      geminiThoughtSignatureModelHints: [],
      dropThinkingBlockModelHints: ["claude"],
      anthropicThinkingReplay: false,
      anthropicNativeCacheControl: true,
      anthropicRunToolPlan: true,
      promptCachePolicy: "anthropic-native",
      ollamaCompatNumCtx: false,
      supportsOpenAIWebSocketTransport: false,
      usesAnthropicVertexTransport: false,
      repairMalformedAnthropicToolCallArguments: false,
      transientPlanProfile: true,
    });
    expect(resolveProviderCapabilities("anthropic-vertex")).toEqual({
      anthropicToolSchemaMode: "native",
      anthropicToolChoiceMode: "native",
      openAiPayloadNormalizationMode: "default",
      providerFamily: "anthropic",
      preserveAnthropicThinkingSignatures: true,
      openAiCompatTurnValidation: true,
      geminiThoughtSignatureSanitization: false,
      transcriptToolCallIdMode: "default",
      transcriptToolCallIdModelHints: [],
      geminiThoughtSignatureModelHints: [],
      dropThinkingBlockModelHints: ["claude"],
      anthropicThinkingReplay: false,
      anthropicNativeCacheControl: true,
      anthropicRunToolPlan: false,
      promptCachePolicy: "anthropic-native",
      ollamaCompatNumCtx: false,
      supportsOpenAIWebSocketTransport: false,
      usesAnthropicVertexTransport: true,
      repairMalformedAnthropicToolCallArguments: false,
      transientPlanProfile: false,
    });
    expect(resolveProviderCapabilities("amazon-bedrock")).toEqual({
      anthropicToolSchemaMode: "native",
      anthropicToolChoiceMode: "native",
      openAiPayloadNormalizationMode: "default",
      providerFamily: "anthropic",
      preserveAnthropicThinkingSignatures: true,
      openAiCompatTurnValidation: true,
      geminiThoughtSignatureSanitization: false,
      transcriptToolCallIdMode: "default",
      transcriptToolCallIdModelHints: [],
      geminiThoughtSignatureModelHints: [],
      dropThinkingBlockModelHints: ["claude"],
      anthropicThinkingReplay: false,
      anthropicNativeCacheControl: false,
      anthropicRunToolPlan: false,
      promptCachePolicy: "bedrock-converse",
      ollamaCompatNumCtx: false,
      supportsOpenAIWebSocketTransport: false,
      usesAnthropicVertexTransport: false,
      repairMalformedAnthropicToolCallArguments: false,
      transientPlanProfile: false,
    });
    // Bundled providers resolve statically -- no plugin-registry lookup.
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  it("normalizes kimi aliases to the same capability set", () => {
    expect(resolveProviderCapabilities("kimi")).toEqual(resolveProviderCapabilities("kimi-code"));
    expect(resolveProviderCapabilities("kimi-code")).toEqual({
      anthropicToolSchemaMode: "native",
      anthropicToolChoiceMode: "native",
      openAiPayloadNormalizationMode: "default",
      providerFamily: "default",
      preserveAnthropicThinkingSignatures: false,
      openAiCompatTurnValidation: true,
      geminiThoughtSignatureSanitization: false,
      transcriptToolCallIdMode: "default",
      transcriptToolCallIdModelHints: [],
      geminiThoughtSignatureModelHints: [],
      dropThinkingBlockModelHints: [],
      anthropicThinkingReplay: false,
      anthropicNativeCacheControl: false,
      anthropicRunToolPlan: false,
      promptCachePolicy: "unknown",
      ollamaCompatNumCtx: false,
      supportsOpenAIWebSocketTransport: false,
      usesAnthropicVertexTransport: false,
      repairMalformedAnthropicToolCallArguments: true,
      transientPlanProfile: false,
    });
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  it("flags providers that opt out of OpenAI-compatible turn validation", () => {
    expect(supportsOpenAiCompatTurnValidation("openrouter")).toBe(false);
    expect(supportsOpenAiCompatTurnValidation("opencode")).toBe(false);
    expect(supportsOpenAiCompatTurnValidation("opencode-go")).toBe(false);
    expect(supportsOpenAiCompatTurnValidation("moonshot")).toBe(true);
  });

  it("routes moonshot payload compatibility through the capability registry", () => {
    expect(usesMoonshotThinkingPayloadCompat("moonshot")).toBe(true);
    expect(usesMoonshotThinkingPayloadCompat("openai")).toBe(false);
    // Hot-path guarantee: the moonshot compat check is a static lookup.
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  it("resolves transcript thought-signature and tool-call quirks through the registry", () => {
    expect(
      shouldSanitizeGeminiThoughtSignaturesForModel({
        provider: "openrouter",
        modelId: "google/gemini-2.5-pro-preview",
      }),
    ).toBe(true);
    expect(
      shouldSanitizeGeminiThoughtSignaturesForModel({
        provider: "kilocode",
        modelId: "gemini-2.0-flash",
      }),
    ).toBe(true);
    expect(
      shouldSanitizeGeminiThoughtSignaturesForModel({
        provider: "opencode-go",
        modelId: "google/gemini-2.5-pro-preview",
      }),
    ).toBe(true);
    expect(resolveTranscriptToolCallIdMode("mistral", "mistral-large-latest")).toBe("strict9");
  });

  it("treats kimi aliases as native anthropic tool payload providers", () => {
    expect(requiresOpenAiCompatibleAnthropicToolPayload("kimi")).toBe(false);
    expect(requiresOpenAiCompatibleAnthropicToolPayload("kimi-code")).toBe(false);
    expect(requiresOpenAiCompatibleAnthropicToolPayload("anthropic")).toBe(false);
  });

  it("tracks provider families and model-specific transcript quirks in the registry", () => {
    expect(isOpenAiProviderFamily("openai")).toBe(true);
    expect(isAnthropicProviderFamily("anthropic-vertex")).toBe(true);
    expect(isAnthropicProviderFamily("amazon-bedrock")).toBe(true);
    expect(
      shouldDropThinkingBlocksForModel({
        provider: "anthropic",
        modelId: "claude-opus-4-6",
      }),
    ).toBe(true);
    expect(
      shouldDropThinkingBlocksForModel({
        provider: "anthropic-vertex",
        modelId: "claude-sonnet-4-6",
      }),
    ).toBe(true);
    expect(
      shouldDropThinkingBlocksForModel({
        provider: "amazon-bedrock",
        modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      }),
    ).toBe(true);
    expect(
      shouldDropThinkingBlocksForModel({
        provider: "github-copilot",
        modelId: "claude-3.7-sonnet",
      }),
    ).toBe(true);
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  // #888 step 2 is off until the operator has measured step 1: every bundled
  // Claude provider still strips thinking, and none sends the binding controls.
  it("keeps thinking replay off on every bundled provider", () => {
    for (const provider of ["anthropic", "anthropic-vertex", "amazon-bedrock", "github-copilot"]) {
      expect(resolveProviderCapabilities(provider).anthropicThinkingReplay, provider).toBe(false);
      expect(shouldDropThinkingBlocksForModel({ provider, modelId: "claude-test" }), provider).toBe(
        true,
      );
    }
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  it("stops stripping thinking for a provider whose switch is on", () => {
    const provider = "workspace-claude-replay";
    expect(shouldDropThinkingBlocksForModel({ provider, modelId: "claude-test" })).toBe(false);
  });

  // The operator's switch: `models.thinkingReplayByProvider.<id>` overrides
  // the code default for that provider and no other.
  it("flips the strip for the configured provider only", () => {
    const config = { models: { thinkingReplayByProvider: { anthropic: true } } } as PlayerOneConfig;

    expect(
      shouldDropThinkingBlocksForModel({ provider: "anthropic", modelId: "claude-test", config }),
    ).toBe(false);
    for (const provider of ["anthropic-vertex", "amazon-bedrock", "github-copilot"]) {
      expect(
        shouldDropThinkingBlocksForModel({ provider, modelId: "claude-test", config }),
        provider,
      ).toBe(true);
    }
    // Without the config the code default holds.
    expect(
      shouldDropThinkingBlocksForModel({ provider: "anthropic", modelId: "claude-test" }),
    ).toBe(true);
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });

  it("lets the config turn a provider's replay off as well as on", () => {
    const config = {
      models: { thinkingReplayByProvider: { "workspace-claude-replay": false } },
    } as PlayerOneConfig;
    const provider = "workspace-claude-replay";

    expect(shouldDropThinkingBlocksForModel({ provider, modelId: "claude-test", config })).toBe(
      true,
    );
  });

  it("consults the plugin lookup only for providers unknown to the gateway", () => {
    const config = { plugins: { enabled: true } };
    const env = { PLAYER_ONE_HOME: "/tmp/player-one-home" } as NodeJS.ProcessEnv;

    const resolved = resolveProviderCapabilities("workspace-fake", {
      config,
      workspaceDir: "/tmp/workspace",
      env,
    });

    expect(resolveProviderCapabilitiesWithPluginMock).toHaveBeenLastCalledWith({
      provider: "workspace-fake",
      config,
      workspaceDir: "/tmp/workspace",
      env,
    });
    expect(resolved.openAiCompatTurnValidation).toBe(false);
    expect(resolved.geminiThoughtSignatureSanitization).toBe(true);

    // A bundled provider id with the same options must NOT reach the lookup,
    // whether it has static overrides or inherits default capabilities.
    resolveProviderCapabilitiesWithPluginMock.mockClear();
    resolveProviderCapabilities("anthropic", { config, workspaceDir: "/tmp/workspace", env });
    resolveProviderCapabilities("vercel-ai-gateway", {
      config,
      workspaceDir: "/tmp/workspace",
      env,
    });
    resolveProviderCapabilities("xai", { config, workspaceDir: "/tmp/workspace", env });
    resolveProviderCapabilities("openai-codex", { config, workspaceDir: "/tmp/workspace", env });
    expect(resolveProviderCapabilitiesWithPluginMock).not.toHaveBeenCalled();
  });
});
