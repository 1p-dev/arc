import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildElevenLabsSpeechProvider } from "../../extensions/elevenlabs/speech-provider.ts";
import { buildMicrosoftSpeechProvider } from "../../extensions/microsoft/speech-provider.ts";
import { buildOpenAISpeechProvider } from "../../extensions/openai/speech-provider.ts";
import { fixtureModel, realCatalogue } from "../../test/helpers/models.js";
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { withEnv, withEnvAsync } from "../test-utils/env.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import { type OpenAIRealtimeTtsParams, setOpenAIRealtimeTtsTransportForTest } from "./openai-realtime-tts.js";
import * as tts from "./tts.js";

let completeSimple: typeof import("../agents/pi-api-registry.js").completeSimple;

vi.mock("../agents/pi-api-registry.js", () => {
  return {
    completeSimple: vi.fn(),
  };
});

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthProviders: () => [],
    getOAuthApiKey: vi.fn(async () => null),
  };
});

function createResolvedModel(provider: string, modelId: string, api = "openai-completions") {
  return {
    model: {
      provider,
      id: modelId,
      name: modelId,
      api,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    },
    authStorage: { profiles: {} },
    modelRegistry: { find: vi.fn() },
  };
}

vi.mock("../agents/pi-embedded-runner/model.js", () => ({
  resolveModel: vi.fn((provider: string, modelId: string) => createResolvedModel(provider, modelId)),
  resolveModelAsync: vi.fn(async (provider: string, modelId: string) => createResolvedModel(provider, modelId)),
}));

vi.mock("../agents/model-auth.js", () => ({
  getApiKeyForModel: vi.fn(async () => ({
    apiKey: "test-api-key",
    source: "test",
    mode: "api-key",
  })),
  requireApiKey: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
  requireApiKeyUnlessAwsSdk: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
}));

vi.mock("../agents/custom-api-registry.js", () => ({
  ensureCustomApiRegistered: vi.fn(),
}));

// The provider access seam: OpenAI and ElevenLabs speak on their connection
// and on nothing else (one-provider-connection, phase 6).
const access = vi.hoisted(() => ({
  state: new Map<string, string>(),
  fallback: "ok" as const,
  calls: [] as Array<{ provider: string; preferredProfile?: string }>,
  baseUrls: new Map<string, string>(),
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(
    await importOriginal(),
    access as unknown as import("../test-utils/provider-access-fake.js").FakeProviderAccess,
  ),
);

// Agents with a voice of their own, by id (voice/config.ts): the file each keeps in its workspace is not read.
const agentVoices = vi.hoisted(() => ({
  byAgent: {} as Record<string, import("../voice/config.js").AgentVoiceConfig | null>,
}));
vi.mock("../voice/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voice/config.js")>()),
  getAgentVoiceConfig: (agentId: string) => agentVoices.byAgent[agentId] ?? null,
}));
// The ElevenLabs plan's verdict on an agent's voice (voice/voice-plan-check.ts), asked only after a 402.
const planCheck = vi.hoisted(() => ({
  verdict: { refused: false } as import("../voice/voice-plan-check.js").VoicePlanVerdict,
  asked: 0,
}));
vi.mock("../voice/voice-plan-check.js", () => ({
  checkElevenLabsVoicePlan: async () => {
    planCheck.asked += 1;
    return planCheck.verdict;
  },
}));

const { _test, resolveTtsConfig, maybeApplyTtsToPayload, getTtsProvider } = tts;

const {
  isValidVoiceId,
  isValidOpenAIVoice,
  isValidOpenAIModel,
  openaiTtsModels,
  openaiTtsVoices,
  parseTtsDirectives,
  resolveOpenAITtsInstructions,
  resolveModelOverridePolicy,
  summarizeText,
  resolveOutputFormat,
  resolveEdgeOutputFormat,
} = _test;

const mockAssistantMessage = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-completions",
  // A chat model from the fixture: the message's model is informational here.
  provider: fixtureModel("api-mini").provider,
  model: fixtureModel("api-mini").id,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  },
  stopReason: "stop",
  timestamp: Date.now(),
});

function createOpenAiTelephonyCfg(model: string): PlayerOneConfig {
  return {
    messages: {
      tts: {
        provider: "openai",
        openai: {
          model,
          voice: "alloy",
          instructions: "Speak warmly",
        },
      },
    },
  };
}

describe("tts", () => {
  beforeEach(async () => {
    ({ completeSimple } = await import("../agents/pi-api-registry.js"));
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [
      { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
      { pluginId: "microsoft", provider: buildMicrosoftSpeechProvider(), source: "test" },
      { pluginId: "elevenlabs", provider: buildElevenLabsSpeechProvider(), source: "test" },
    ];
    setActivePluginRegistry(registry, "tts-test");
    vi.clearAllMocks();
    access.state.clear();
    access.baseUrls.clear();
    access.calls.length = 0;
    vi.mocked(completeSimple).mockResolvedValue(mockAssistantMessage([{ type: "text", text: "Summary" }]));
  });

  describe("isValidVoiceId", () => {
    it("validates ElevenLabs voice ID length and character rules", () => {
      const cases = [
        { value: "pMsXgVXv3BLzUgSXRplE", expected: true },
        { value: "21m00Tcm4TlvDq8ikWAM", expected: true },
        { value: "EXAVITQu4vr4xnSDxMaL", expected: true },
        { value: "a1b2c3d4e5", expected: true },
        { value: "a".repeat(40), expected: true },
        { value: "", expected: false },
        { value: "abc", expected: false },
        { value: "123456789", expected: false },
        { value: "a".repeat(41), expected: false },
        { value: "a".repeat(100), expected: false },
        { value: "pMsXgVXv3BLz-gSXRplE", expected: false },
        { value: "pMsXgVXv3BLz_gSXRplE", expected: false },
        { value: "pMsXgVXv3BLz gSXRplE", expected: false },
        { value: "../../../etc/passwd", expected: false },
        { value: "voice?param=value", expected: false },
      ] as const;
      for (const testCase of cases) {
        expect(isValidVoiceId(testCase.value), testCase.value).toBe(testCase.expected);
      }
    });
  });

  // The OpenAI speech rows of the real catalogue, by what each is: which
  // voices it takes and whether it takes speaking instructions.
  const openaiSpeechRows = () => realCatalogue.kindRows("speech", "openai");
  const withInstructions = () => {
    const row = openaiSpeechRows().find((candidate) => candidate.row.instructions === true);
    if (!row) {
      throw new Error("no OpenAI speech row takes instructions");
    }
    return row;
  };
  const withoutInstructions = () => {
    const row = openaiSpeechRows().find((candidate) => candidate.row.instructions !== true);
    if (!row) {
      throw new Error("every OpenAI speech row takes instructions");
    }
    return row;
  };

  describe("isValidOpenAIVoice", () => {
    it("accepts every voice an OpenAI speech row lists, and each row's own voices for that row", () => {
      expect(openaiTtsVoices().length).toBeGreaterThan(0);
      for (const { id, row } of openaiSpeechRows()) {
        for (const voice of row.voices ?? []) {
          expect(isValidOpenAIVoice(voice), voice).toBe(true);
          expect(isValidOpenAIVoice(voice, undefined, id), `${id} ${voice}`).toBe(true);
        }
      }
    });

    it("refuses a voice for a model whose row does not list it", () => {
      const rows = openaiSpeechRows();
      const narrow = rows.find((candidate) =>
        openaiTtsVoices().some((voice) => !(candidate.row.voices ?? []).includes(voice)),
      );
      expect(narrow).toBeDefined();
      const missing = openaiTtsVoices().find((voice) => !(narrow?.row.voices ?? []).includes(voice)) ?? "";
      expect(isValidOpenAIVoice(missing)).toBe(true);
      expect(isValidOpenAIVoice(missing, undefined, narrow?.id)).toBe(false);
    });

    it("rejects invalid voice names", () => {
      expect(isValidOpenAIVoice("invalid")).toBe(false);
      expect(isValidOpenAIVoice("")).toBe(false);
      expect(isValidOpenAIVoice("ALLOY")).toBe(false);
      expect(isValidOpenAIVoice("alloy ")).toBe(false);
      expect(isValidOpenAIVoice(" alloy")).toBe(false);
    });

    it("treats the default endpoint with trailing slash as the default endpoint", () => {
      expect(isValidOpenAIVoice("kokoro-custom-voice", "https://api.openai.com/v1/")).toBe(false);
    });
  });

  describe("isValidOpenAIModel", () => {
    it("accepts the catalogue's OpenAI speech models and their dated snapshots, and nothing else", () => {
      expect(openaiTtsModels()).toEqual(openaiSpeechRows().map((row) => row.id));
      for (const { id } of openaiSpeechRows()) {
        expect(isValidOpenAIModel(id), id).toBe(true);
      }
      expect(isValidOpenAIModel(`${withInstructions().id}-2025-12-15`)).toBe(true);
      expect(isValidOpenAIModel("invalid")).toBe(false);
      expect(isValidOpenAIModel("")).toBe(false);
      // A chat model is not a speech model.
      expect(isValidOpenAIModel(realCatalogue.recommended("openai").id)).toBe(false);
    });

    it("treats the default endpoint with trailing slash as the default endpoint", () => {
      expect(isValidOpenAIModel("kokoro-custom-model", "https://api.openai.com/v1/")).toBe(false);
    });
  });

  describe("resolveOpenAITtsInstructions", () => {
    it("keeps instructions only for a model whose catalogue row takes them", () => {
      const taker = withInstructions().id;
      expect(resolveOpenAITtsInstructions(taker, " Speak warmly ")).toBe("Speak warmly");
      expect(resolveOpenAITtsInstructions(`${taker}-2025-12-15`, "Speak warmly")).toBe("Speak warmly");
      for (const { id, row } of openaiSpeechRows().filter((candidate) => candidate.row.instructions !== true)) {
        expect(resolveOpenAITtsInstructions(id, "Speak warmly"), `${id} ${String(row.instructions)}`).toBeUndefined();
      }
      expect(resolveOpenAITtsInstructions(taker, "   ")).toBeUndefined();
    });
  });

  describe("resolveOutputFormat", () => {
    it("selects opus for voice-bubble channels (telegram/feishu/whatsapp/matrix) and mp3 for others", () => {
      const cases = [
        {
          channel: "telegram",
          expected: {
            openai: "opus",
            elevenlabs: "opus_48000_64",
            extension: ".opus",
            voiceCompatible: true,
          },
        },
        {
          channel: "feishu",
          expected: {
            openai: "opus",
            elevenlabs: "opus_48000_64",
            extension: ".opus",
            voiceCompatible: true,
          },
        },
        {
          channel: "whatsapp",
          expected: {
            openai: "opus",
            elevenlabs: "opus_48000_64",
            extension: ".opus",
            voiceCompatible: true,
          },
        },
        {
          channel: "matrix",
          expected: {
            openai: "opus",
            elevenlabs: "opus_48000_64",
            extension: ".opus",
            voiceCompatible: true,
          },
        },
        {
          channel: "discord",
          expected: {
            openai: "mp3",
            elevenlabs: "mp3_44100_128",
            extension: ".mp3",
            voiceCompatible: false,
          },
        },
      ] as const;
      for (const testCase of cases) {
        const output = resolveOutputFormat(testCase.channel);
        expect(output.openai, testCase.channel).toBe(testCase.expected.openai);
        expect(output.elevenlabs, testCase.channel).toBe(testCase.expected.elevenlabs);
        expect(output.extension, testCase.channel).toBe(testCase.expected.extension);
        expect(output.voiceCompatible, testCase.channel).toBe(testCase.expected.voiceCompatible);
      }
    });
  });

  describe("resolveEdgeOutputFormat", () => {
    const baseCfg: PlayerOneConfig = {
      agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
      messages: { tts: {} },
    };

    it("uses default edge output format unless overridden", () => {
      const cases = [
        {
          name: "default",
          cfg: baseCfg,
          expected: "audio-24khz-48kbitrate-mono-mp3",
        },
        {
          name: "override",
          cfg: {
            ...baseCfg,
            messages: {
              tts: {
                edge: { outputFormat: "audio-24khz-96kbitrate-mono-mp3" },
              },
            },
          } as PlayerOneConfig,
          expected: "audio-24khz-96kbitrate-mono-mp3",
        },
      ] as const;
      for (const testCase of cases) {
        const config = resolveTtsConfig(testCase.cfg);
        expect(resolveEdgeOutputFormat(config), testCase.name).toBe(testCase.expected);
      }
    });
  });

  describe("parseTtsDirectives", () => {
    it("extracts overrides and strips directives when enabled", () => {
      const policy = resolveModelOverridePolicy({ enabled: true, allowProvider: true });
      const input =
        "Hello [[tts:provider=elevenlabs voiceId=pMsXgVXv3BLzUgSXRplE stability=0.4 speed=1.1]] world\n\n" +
        "[[tts:text]](laughs) Read the song once more.[[/tts:text]]";
      const result = parseTtsDirectives(input, policy);

      expect(result.cleanedText).not.toContain("[[tts:");
      expect(result.ttsText).toBe("(laughs) Read the song once more.");
      expect(result.overrides.provider).toBe("elevenlabs");
      expect(result.overrides.elevenlabs?.voiceId).toBe("pMsXgVXv3BLzUgSXRplE");
      expect(result.overrides.elevenlabs?.voiceSettings?.stability).toBe(0.4);
      expect(result.overrides.elevenlabs?.voiceSettings?.speed).toBe(1.1);
    });

    it("accepts edge as a legacy microsoft provider override", () => {
      const policy = resolveModelOverridePolicy({ enabled: true, allowProvider: true });
      const input = "Hello [[tts:provider=edge]] world";
      const result = parseTtsDirectives(input, policy);

      expect(result.overrides.provider).toBe("edge");
    });

    it("rejects provider override by default while keeping voice overrides enabled", () => {
      const policy = resolveModelOverridePolicy({ enabled: true });
      const input = "Hello [[tts:provider=edge voice=alloy]] world";
      const result = parseTtsDirectives(input, policy);

      expect(result.overrides.provider).toBeUndefined();
      expect(result.overrides.openai?.voice).toBe("alloy");
    });

    it("keeps text intact when overrides are disabled", () => {
      const policy = resolveModelOverridePolicy({ enabled: false });
      const input = "Hello [[tts:voice=alloy]] world";
      const result = parseTtsDirectives(input, policy);

      expect(result.cleanedText).toBe(input);
      expect(result.overrides.provider).toBeUndefined();
    });

    it("accepts custom voices and models when openaiBaseUrl is a non-default endpoint", () => {
      const policy = resolveModelOverridePolicy({ enabled: true });
      const input = "Hello [[tts:voice=kokoro-chinese model=kokoro-v1]] world";
      const customBaseUrl = "http://localhost:8880/v1";

      const result = parseTtsDirectives(input, policy, customBaseUrl);

      expect(result.overrides.openai?.voice).toBe("kokoro-chinese");
      expect(result.overrides.openai?.model).toBe("kokoro-v1");
      expect(result.warnings).toHaveLength(0);
    });

    it("rejects unknown voices and models when openaiBaseUrl is the default OpenAI endpoint", () => {
      const policy = resolveModelOverridePolicy({ enabled: true });
      const input = "Hello [[tts:voice=kokoro-chinese model=kokoro-v1]] world";
      const defaultBaseUrl = "https://api.openai.com/v1";

      const result = parseTtsDirectives(input, policy, defaultBaseUrl);

      expect(result.overrides.openai?.voice).toBeUndefined();
      expect(result.warnings).toContain('invalid OpenAI voice "kokoro-chinese"');
    });
  });

  describe("summarizeText", () => {
    let summarizeTextForTest: typeof summarizeText;
    let resolveTtsConfigForTest: typeof resolveTtsConfig;
    let completeSimpleForTest: typeof import("../agents/pi-api-registry.js").completeSimple;
    let getApiKeyForModelForTest: typeof import("../agents/model-auth.js").getApiKeyForModel;
    let resolveModelAsyncForTest: typeof import("../agents/pi-embedded-runner/model.js").resolveModelAsync;
    let ensureCustomApiRegisteredForTest: typeof import("../agents/custom-api-registry.js").ensureCustomApiRegistered;

    // The summary model is the router's default (no model is written in code),
    // so each case routes one; the fresh module graph gets a fresh store.
    const routed = realCatalogue.recommended("openai");
    // The routed model's provider is connected through an auth profile: the router
    // keeps only connected providers' rows, and a curated id has no config row that counts.
    const baseCfg: PlayerOneConfig = {
      messages: { tts: {} },
      auth: { profiles: { [`${routed.provider}:default`]: { provider: routed.provider, mode: "api_key" } } },
    };
    let seedRoute: (models: string[]) => void;

    beforeEach(async () => {
      vi.resetModules();
      vi.doMock("../agents/pi-api-registry.js", () => {
        return {
          completeSimple: vi.fn(),
        };
      });
      vi.doMock("@earendil-works/pi-ai/oauth", async () => {
        const actual =
          await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
        return {
          ...actual,
          getOAuthProviders: () => [],
          getOAuthApiKey: vi.fn(async () => null),
        };
      });
      vi.doMock("../agents/pi-embedded-runner/model.js", () => ({
        resolveModel: vi.fn((provider: string, modelId: string) => createResolvedModel(provider, modelId)),
        resolveModelAsync: vi.fn(async (provider: string, modelId: string) => createResolvedModel(provider, modelId)),
      }));
      vi.doMock("../agents/model-auth.js", () => ({
        getApiKeyForModel: vi.fn(async () => ({
          apiKey: "test-api-key",
          source: "test",
          mode: "api-key",
        })),
        requireApiKey: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
        requireApiKeyUnlessAwsSdk: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
      }));
      vi.doMock("../agents/custom-api-registry.js", () => ({
        ensureCustomApiRegistered: vi.fn(),
      }));
      ({ completeSimple: completeSimpleForTest } = await import("../agents/pi-api-registry.js"));
      ({ getApiKeyForModel: getApiKeyForModelForTest } = await import("../agents/model-auth.js"));
      ({ resolveModelAsync: resolveModelAsyncForTest } = await import("../agents/pi-embedded-runner/model.js"));
      ({ ensureCustomApiRegistered: ensureCustomApiRegisteredForTest } =
        await import("../agents/custom-api-registry.js"));
      const fsMod = await import("node:fs");
      const osMod = await import("node:os");
      const pathMod = await import("node:path");
      const { writeRoutingTable } = await import("../agents/routing/store.js");
      const { setProvidersDbPathForTests, upsertProvider } = await import("../agents/providers/store.js");
      const { flushRouterCaches } = await import("../agents/routing/router.js");
      const providersDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "tts-providers-"));
      setProvidersDbPathForTests(pathMod.join(providersDir, "providers.db"));
      upsertProvider({ id: routed.provider, type: routed.provider, enabled: true, discovery: false }, "operator");
      seedRoute = (models) => {
        writeRoutingTable({ default: { models } });
        flushRouterCaches();
      };
      seedRoute([routed.ref]);
      const ttsModule = await import("./tts.js");
      summarizeTextForTest = ttsModule._test.summarizeText;
      resolveTtsConfigForTest = ttsModule.resolveTtsConfig;
      vi.mocked(completeSimpleForTest).mockResolvedValue(mockAssistantMessage([{ type: "text", text: "Summary" }]));
    });

    it("summarizes text and returns result with metrics", async () => {
      const mockSummary = "This is a summarized version of the text.";
      const baseConfig = resolveTtsConfigForTest(baseCfg);
      vi.mocked(completeSimpleForTest).mockResolvedValue(mockAssistantMessage([{ type: "text", text: mockSummary }]));

      const longText = "A".repeat(2000);
      const result = await summarizeTextForTest({
        text: longText,
        targetLength: 1500,
        cfg: baseCfg,
        config: baseConfig,
        timeoutMs: 30_000,
      });

      expect(result.summary).toBe(mockSummary);
      expect(result.inputLength).toBe(2000);
      expect(result.outputLength).toBe(mockSummary.length);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(completeSimpleForTest).toHaveBeenCalledTimes(1);
      // The summary is the cheap pick on the account the route names: the same
      // provider as the routed model, not another account's.
      const { cheapestFor } = await import("../agents/model-picks.js");
      const cheap = cheapestFor({ provider: routed.provider }, { cfg: baseCfg, attended: true });
      expect(cheap.ref?.provider).toBe(routed.provider);
      expect(resolveModelAsyncForTest).toHaveBeenCalledWith(routed.provider, cheap.ref?.model, undefined, baseCfg);
    });

    it("does not summarise when nothing is routed", async () => {
      seedRoute([]);
      const baseConfig = resolveTtsConfigForTest(baseCfg);

      await expect(
        summarizeTextForTest({
          text: "Long text to summarize",
          targetLength: 500,
          cfg: baseCfg,
          config: baseConfig,
          timeoutMs: 30_000,
        }),
      ).rejects.toThrow("No model to summarise with: no model provider is connected");
      expect(completeSimpleForTest).not.toHaveBeenCalled();
    });

    it("calls the summary model with the expected parameters", async () => {
      const baseConfig = resolveTtsConfigForTest(baseCfg);
      await summarizeTextForTest({
        text: "Long text to summarize",
        targetLength: 500,
        cfg: baseCfg,
        config: baseConfig,
        timeoutMs: 30_000,
      });

      const callArgs = vi.mocked(completeSimpleForTest).mock.calls[0];
      expect(callArgs?.[1]?.messages?.[0]?.role).toBe("user");
      expect(callArgs?.[2]?.maxTokens).toBe(250);
      // No temperature: a model may refuse one (the catalogue's refusedParams), and a summary gains nothing from it.
      expect(callArgs?.[2]).not.toHaveProperty("temperature");
      expect(getApiKeyForModelForTest).toHaveBeenCalledTimes(1);
    });

    it("uses summaryModel override when configured", async () => {
      const cfg: PlayerOneConfig = {
        messages: { tts: { summaryModel: fixtureModel("api-flagship").ref } },
      };
      const config = resolveTtsConfigForTest(cfg);
      await summarizeTextForTest({
        text: "Long text to summarize",
        targetLength: 500,
        cfg,
        config,
        timeoutMs: 30_000,
      });

      const summary = fixtureModel("api-flagship");
      expect(resolveModelAsyncForTest).toHaveBeenCalledWith(summary.provider, summary.id, undefined, cfg);
    });

    it("registers the Ollama api before direct summarization", async () => {
      const baseConfig = resolveTtsConfigForTest(baseCfg);
      vi.mocked(resolveModelAsyncForTest).mockResolvedValue({
        ...createResolvedModel("ollama", "local-chat-fixture", "ollama"),
        model: {
          ...createResolvedModel("ollama", "local-chat-fixture", "ollama").model,
          baseUrl: "http://127.0.0.1:11434",
        },
      } as never);

      await summarizeTextForTest({
        text: "Long text to summarize",
        targetLength: 500,
        cfg: baseCfg,
        config: baseConfig,
        timeoutMs: 30_000,
      });

      // Its own api for the provider, base URL and level (the cheap pick's), not the shared `ollama` one.
      expect(ensureCustomApiRegisteredForTest).toHaveBeenCalledWith(
        expect.stringMatching(/^player-one-ollama-simple:ollama:http%3A%2F%2F127\.0\.0\.1%3A11434:/),
        expect.any(Function),
      );
    });

    it("validates targetLength bounds", async () => {
      const baseConfig = resolveTtsConfigForTest(baseCfg);
      const cases = [
        { targetLength: 99, shouldThrow: true },
        { targetLength: 100, shouldThrow: false },
        { targetLength: 10000, shouldThrow: false },
        { targetLength: 10001, shouldThrow: true },
      ] as const;
      for (const testCase of cases) {
        const call = summarizeTextForTest({
          text: "text",
          targetLength: testCase.targetLength,
          cfg: baseCfg,
          config: baseConfig,
          timeoutMs: 30_000,
        });
        if (testCase.shouldThrow) {
          await expect(call, String(testCase.targetLength)).rejects.toThrow(
            `Invalid targetLength: ${testCase.targetLength}`,
          );
        } else {
          await expect(call, String(testCase.targetLength)).resolves.toBeDefined();
        }
      }
    });

    it("throws when summary output is missing or empty", async () => {
      const baseConfig = resolveTtsConfigForTest(baseCfg);
      const cases = [
        { name: "no summary blocks", message: mockAssistantMessage([]) },
        {
          name: "empty summary content",
          message: mockAssistantMessage([{ type: "text", text: "   " }]),
        },
      ] as const;
      for (const testCase of cases) {
        vi.mocked(completeSimpleForTest).mockResolvedValue(testCase.message);
        await expect(
          summarizeTextForTest({
            text: "text",
            targetLength: 500,
            cfg: baseCfg,
            config: baseConfig,
            timeoutMs: 30_000,
          }),
          testCase.name,
        ).rejects.toThrow("No summary returned");
      }
    });
  });

  describe("getTtsProvider: the Spoken replies list", () => {
    const baseCfg: PlayerOneConfig = {
      agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
      messages: { tts: {} },
    };

    beforeEach(() => {
      installSpeechProviders();
    });

    it("is the first row of the list whose connection serves, never one on an environment key", () => {
      // Keys in the environment, which the old resolver read: never a provider's key now.
      const env = { OPENAI_API_KEY: "env-openai-key", ELEVENLABS_API_KEY: "env-eleven-key", XI_API_KEY: "env-xi" }; // secret-scan-ok: inert fixture
      withEnv(env, () => {
        access.state.set("openai", "ok");
        expect(getTtsProvider(baseCfg)).toBe("openai");
        access.state.set("openai", "not-connected");
        access.state.set("elevenlabs", "ok");
        expect(getTtsProvider(baseCfg)).toBe("elevenlabs");
        // A sign-in serves no speech, and nothing connected leaves the free Microsoft voice, a row of the list.
        access.state.set("elevenlabs", "needs-api-key");
        expect(getTtsProvider(baseCfg)).toBe("microsoft");
      });
    });

    it("follows the order the operator placed, and no longer the provider the old setting names", async () => {
      access.state.set("openai", "ok");
      access.state.set("elevenlabs", "ok");
      const cfg: PlayerOneConfig = { ...baseCfg, messages: { tts: { provider: "openai" } } };
      expect(getTtsProvider(cfg)).toBe("openai");
      await placeKindRows({ "spoken-replies": ["elevenlabs"] });
      expect(getTtsProvider(cfg)).toBe("elevenlabs");
    });

    it("puts a provider first in the list when it is chosen, the placed rows staying behind it", async () => {
      access.state.set("openai", "ok");
      access.state.set("elevenlabs", "ok");
      await placeKindRows({ "spoken-replies": ["microsoft", "openai"] });
      await tts.placeSpeechProviderFirst("edge");
      expect(getTtsProvider(baseCfg)).toBe("microsoft");
      await tts.placeSpeechProviderFirst("elevenlabs");
      expect(getTtsProvider(baseCfg)).toBe("elevenlabs");
      expect(tts.readSpeechOrder(baseCfg).candidates).toEqual(["elevenlabs", "microsoft", "openai"]);
    });

    it("refuses to put first a provider in the Not routable list, as models set does, and lifts no block", async () => {
      access.state.set("openai", "ok");
      access.state.set("elevenlabs", "ok");
      const { readKindLists, writeKindLists } = await import("../agents/routing/store.js");
      await writeKindLists("spoken-replies", { routable: ["openai"], notRoutable: ["elevenlabs"] });
      const answer = await tts.placeSpeechProviderFirst("elevenlabs", baseCfg);
      expect(answer).toMatchObject({ ok: false });
      expect(answer.ok ? "" : answer.reason).toContain("Admin > Voice > Services, What speaks");
      expect(readKindLists("spoken-replies")).toMatchObject({ routable: ["openai"], notRoutable: ["elevenlabs"] });
      expect(getTtsProvider(baseCfg)).toBe("openai");
    });
  });

  // 4.0.35: one rule for unnamed speech (voice/unnamed-speech-voice.ts), a reply's as a call's and audio_say's.
  describe("the voice a spoken reply speaks with when nothing names one", () => {
    it("is the speech settings' voice for the provider, else its house voice, Alice on ElevenLabs", () => {
      expect(resolveTtsConfig({}).elevenlabs.voiceId).toBe(HOUSE_SPEECH_VOICES.elevenlabs);
      expect(resolveTtsConfig({}).openai.voice).toBe(HOUSE_SPEECH_VOICES.openai);
      const settings = { messages: { tts: { elevenlabs: { voiceId: "settings-voice" }, openai: { voice: "nova" } } } };
      expect(resolveTtsConfig(settings).elevenlabs.voiceId).toBe("settings-voice");
      expect(resolveTtsConfig(settings).openai.voice).toBe("nova");
      // A padded voice is the voice; a blank one is no voice.
      const padded = { messages: { tts: { elevenlabs: { voiceId: " settings-voice " }, openai: { voice: "  " } } } };
      expect(resolveTtsConfig(padded).elevenlabs.voiceId).toBe("settings-voice");
      expect(resolveTtsConfig(padded).openai.voice).toBe(HOUSE_SPEECH_VOICES.openai);
    });
  });

  describe("resolveTtsConfig provider normalization", () => {
    it("normalizes legacy edge provider ids to microsoft", () => {
      const config = resolveTtsConfig({
        agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
        messages: {
          tts: {
            provider: "edge",
            edge: {
              enabled: true,
            },
          },
        },
      });

      expect(config.provider).toBe("microsoft");
    });
  });

  describe("speech on the provider's connection", () => {
    const withFetch = async (run: (fetchMock: ReturnType<typeof vi.fn>) => Promise<void>) => {
      const originalFetch = globalThis.fetch;
      const fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      try {
        await run(fetchMock);
      } finally {
        globalThis.fetch = originalFetch;
      }
    };

    it("sends the connection's key to the connection's endpoint, never one of the settings' or the environment's", async () => {
      access.baseUrls.set("openai", "http://my-server:9000/v1");
      const env = { OPENAI_TTS_BASE_URL: "http://env-server:8880/v1", OPENAI_API_KEY: "env-openai-key" }; // secret-scan-ok: inert fixture
      await withEnvAsync(env, async () => {
        await withFetch(async (fetchMock) => {
          const result = await tts.textToSpeechTelephony({
            text: "Hello there, friendly caller.",
            cfg: createOpenAiTelephonyCfg(withInstructions().id),
          });
          expect(result.success).toBe(true);
          const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
          expect(url).toBe("http://my-server:9000/v1/audio/speech");
          expect((init.headers as Record<string, string>).Authorization).toBe("Bearer openai-connection-key");
          expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("env-");
        });
      });
    });

    it("says why when a provider the call names cannot serve, and never swaps in another voice", async () => {
      access.state.set("elevenlabs", "not-connected");
      const microsoft = vi.fn();
      installSpeechProviders({ microsoft });
      await withFetch(async (fetchMock) => {
        const result = await tts.textToSpeech({
          text: "Hello there, friendly caller.",
          cfg: { messages: { tts: {} } },
          prefsPath: `/tmp/tts-prefs-chosen-${Date.now()}.json`,
          overrides: { provider: "elevenlabs" },
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("ElevenLabs is not connected. Connect ElevenLabs on the Accounts page");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(microsoft).not.toHaveBeenCalled();
      });
    });

    it("reports a chosen provider's connection where speech status is shown", () => {
      access.state.set("elevenlabs", "needs-api-key");
      expect(tts.speechProviderConnectionStatus("elevenlabs")).toMatchObject({
        connection: "elevenlabs",
        connected: false,
        reason: "needs-api-key",
        message: expect.stringContaining("Add an API key to ElevenLabs on the Accounts page"),
      });
      access.state.set("elevenlabs", "ok");
      expect(tts.speechProviderConnectionStatus("elevenlabs")).toEqual({ connection: "elevenlabs", connected: true });
      // A voice that needs no key has no connection to report.
      expect(tts.speechProviderConnectionStatus("microsoft")).toBeUndefined();
    });
  });

  describe("textToSpeechTelephony – openai instructions", () => {
    const withMockedTelephonyRealtime = async (
      run: (
        realtimeMock: ReturnType<typeof vi.fn<(params: OpenAIRealtimeTtsParams) => Promise<Buffer>>>,
      ) => Promise<void>,
    ) => {
      const realtimeMock = vi.fn(async (_params: OpenAIRealtimeTtsParams) => Buffer.alloc(2));
      setOpenAIRealtimeTtsTransportForTest({ synthesize: realtimeMock });
      try {
        await run(realtimeMock);
      } finally {
        setOpenAIRealtimeTtsTransportForTest(undefined);
      }
    };

    async function expectTelephonyInstructions(model: string, expectedInstructions: string | undefined) {
      await withMockedTelephonyRealtime(async (realtimeMock) => {
        const result = await tts.textToSpeechTelephony({
          text: "Hello there, friendly caller.",
          cfg: createOpenAiTelephonyCfg(model),
        });

        expect(result.success).toBe(true);
        expect(realtimeMock).toHaveBeenCalledTimes(1);
        const [req] = realtimeMock.mock.calls[0];
        expect(req.instructions).toBe(expectedInstructions);
        expect(req.responseFormat).toBe("pcm");
      });
    }

    it("only includes instructions for supported telephony models", async () => {
      for (const testCase of [
        { model: withoutInstructions().id, expectedInstructions: undefined },
        { model: withInstructions().id, expectedInstructions: "Speak warmly" },
      ]) {
        await expectTelephonyInstructions(testCase.model, testCase.expectedInstructions);
      }
    });
  });

  describe("maybeApplyTtsToPayload", () => {
    const baseCfg: PlayerOneConfig = {
      agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
      messages: {
        tts: {
          auto: "inbound",
          provider: "openai",
          openai: {
            model: realCatalogue.kindDefault("speech", "openai", "speech").id,
            voice: "alloy",
          },
        },
      },
    };

    const withMockedAutoTtsFetch = async (
      run: (synthMock: ReturnType<typeof vi.fn<(params: OpenAIRealtimeTtsParams) => Promise<Buffer>>>) => Promise<void>,
    ) => {
      const prevPrefs = process.env.PLAYER_ONE_TTS_PREFS;
      process.env.PLAYER_ONE_TTS_PREFS = `/tmp/tts-test-${Date.now()}.json`;
      const synthMock = vi.fn(async (_params: OpenAIRealtimeTtsParams) => Buffer.alloc(1));
      setOpenAIRealtimeTtsTransportForTest({ synthesize: synthMock });
      try {
        await run(synthMock);
      } finally {
        setOpenAIRealtimeTtsTransportForTest(undefined);
        process.env.PLAYER_ONE_TTS_PREFS = prevPrefs;
      }
    };

    const taggedCfg: PlayerOneConfig = {
      ...baseCfg,
      messages: {
        ...baseCfg.messages!,
        tts: { ...baseCfg.messages!.tts, auto: "tagged" },
      },
    };

    it("applies inbound auto-TTS gating by audio status and cleaned text length", async () => {
      const cases = [
        {
          name: "inbound gating blocks non-audio",
          payload: { text: "Hello world" },
          inboundAudio: false,
          expectedFetchCalls: 0,
          expectSamePayload: true,
        },
        {
          name: "inbound gating blocks too-short cleaned text",
          payload: { text: "### **bold**" },
          inboundAudio: true,
          expectedFetchCalls: 0,
          expectSamePayload: true,
        },
        {
          name: "inbound gating allows audio with real text",
          payload: { text: "Hello world" },
          inboundAudio: true,
          expectedFetchCalls: 1,
          expectSamePayload: false,
        },
      ] as const;

      for (const testCase of cases) {
        await withMockedAutoTtsFetch(async (fetchMock) => {
          const result = await maybeApplyTtsToPayload({
            payload: testCase.payload,
            cfg: baseCfg,
            kind: "final",
            inboundAudio: testCase.inboundAudio,
          });
          expect(fetchMock, testCase.name).toHaveBeenCalledTimes(testCase.expectedFetchCalls);
          if (testCase.expectSamePayload) {
            expect(result, testCase.name).toBe(testCase.payload);
          } else {
            expect(result.mediaUrl, testCase.name).toBeDefined();
          }
        });
      }
    });

    it("respects tagged-mode auto-TTS gating", async () => {
      for (const testCase of [
        {
          name: "plain text is skipped",
          payload: { text: "Hello world" },
          expectedFetchCalls: 0,
          expectSamePayload: true,
        },
        {
          name: "tagged text is synthesized",
          payload: { text: "[[tts:text]]Hello world[[/tts:text]]" },
          expectedFetchCalls: 1,
          expectSamePayload: false,
        },
      ] as const) {
        await withMockedAutoTtsFetch(async (fetchMock) => {
          const result = await maybeApplyTtsToPayload({
            payload: testCase.payload,
            cfg: taggedCfg,
            kind: "final",
          });

          expect(fetchMock, testCase.name).toHaveBeenCalledTimes(testCase.expectedFetchCalls);
          if (testCase.expectSamePayload) {
            expect(result, testCase.name).toBe(testCase.payload);
          } else {
            expect(result.mediaUrl, testCase.name).toBeDefined();
          }
        });
      }
    });
  });
});

function installSpeechProviders(synthesize: { microsoft?: ReturnType<typeof vi.fn> } = {}) {
  const registry = createEmptyPluginRegistry();
  registry.speechProviders = [
    { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
    {
      pluginId: "microsoft",
      provider: synthesize.microsoft
        ? { ...buildMicrosoftSpeechProvider(), synthesize: synthesize.microsoft as never }
        : buildMicrosoftSpeechProvider(),
      source: "test",
    },
    { pluginId: "elevenlabs", provider: buildElevenLabsSpeechProvider(), source: "test" },
  ];
  setActivePluginRegistry(registry, `tts-test-list-${Math.random()}`);
}

describe("spoken replies choose by one list (routable model lists plan, phase 6)", () => {
  const cfg: PlayerOneConfig = {
    agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
    messages: { tts: { auto: "always" } },
  };
  const TEXT = "Hello there, friendly caller.";

  const withFetch = async (
    run: (
      fetchMock: ReturnType<typeof vi.fn>,
      openaiRealtimeMock: ReturnType<typeof vi.fn<(params: OpenAIRealtimeTtsParams) => Promise<Buffer>>>,
    ) => Promise<void>,
  ) => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const openaiRealtimeMock = vi.fn(async (_params: OpenAIRealtimeTtsParams) => Buffer.alloc(2));
    setOpenAIRealtimeTtsTransportForTest({ synthesize: openaiRealtimeMock });
    const prevPrefs = process.env.PLAYER_ONE_TTS_PREFS;
    process.env.PLAYER_ONE_TTS_PREFS = `/tmp/tts-list-${Date.now()}-${Math.random()}.json`;
    try {
      await run(fetchMock, openaiRealtimeMock);
    } finally {
      setOpenAIRealtimeTtsTransportForTest(undefined);
      globalThis.fetch = originalFetch;
      process.env.PLAYER_ONE_TTS_PREFS = prevPrefs;
    }
  };

  beforeEach(() => {
    access.state.clear();
    access.state.set("openai", "ok");
    access.state.set("elevenlabs", "ok");
    agentVoices.byAgent = {};
    installSpeechProviders();
  });

  it("speaks on the first row, and says nothing, when it can serve", async () => {
    await withFetch(async (fetchMock, openaiRealtimeMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg });
      expect(result).toMatchObject({ success: true, provider: "openai" });
      expect(result.notice).toBeUndefined();
      expect(openaiRealtimeMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("speaks on the next row when the first cannot, and says which was passed over and why", async () => {
    access.state.set("openai", "switched-off");
    await withFetch(async () => {
      const result = await tts.textToSpeech({ text: TEXT, cfg });
      expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
      expect(result.notice).toContain("Spoken on ElevenLabs");
      expect(result.notice).toContain("OpenAI (switched off)");
    });
  });

  it("says nothing under a reply spoken on the only provider connected, which never was first in use", async () => {
    access.state.set("openai", "not-connected");
    await withFetch(async () => {
      const result = await tts.textToSpeech({ text: TEXT, cfg });
      expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
      expect(result.notice).toBeUndefined();
    });
  });

  it("puts the notice on the reply, under its text, so nothing is spoken on another provider unsaid", async () => {
    access.state.set("openai", "switched-off");
    await withFetch(async () => {
      const payload = await maybeApplyTtsToPayload({ payload: { text: TEXT }, cfg, kind: "final" });
      expect(payload.mediaUrl).toBeDefined();
      expect(payload.text).toContain(TEXT);
      expect(payload.text).toContain("Spoken on ElevenLabs, not on OpenAI (switched off)");
    });
  });

  it("says nothing under a reply spoken on the one provider connected for speech, when the other is only a sign-in", async () => {
    access.state.set("openai", "needs-api-key");
    await withFetch(async () => {
      expect((await tts.textToSpeech({ text: TEXT, cfg })).notice).toBeUndefined();
    });
  });

  it("puts the notice under the final reply only, not under every block", async () => {
    access.state.set("openai", "switched-off");
    const blockCfg: PlayerOneConfig = { ...cfg, messages: { tts: { auto: "always", mode: "all" } } };
    await withFetch(async () => {
      const block = await maybeApplyTtsToPayload({ payload: { text: TEXT }, cfg: blockCfg, kind: "block" });
      expect(block.mediaUrl).toBeDefined();
      expect(block.text).toBe(TEXT);
      expect(block.ttsNotice).toBeUndefined();
      const final = await maybeApplyTtsToPayload({ payload: { text: TEXT }, cfg: blockCfg, kind: "final" });
      expect(final.ttsNotice).toContain("Spoken on ElevenLabs");
    });
  });

  it("uses the free Microsoft voice as a row, last, and says why the others were passed over", async () => {
    access.state.set("openai", "switched-off");
    access.state.set("elevenlabs", "unavailable");
    const microsoft = vi.fn(async () => ({
      audioBuffer: Buffer.from("x"),
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: false,
    }));
    installSpeechProviders({ microsoft });
    const result = await tts.synthesizeSpeech({ text: TEXT, cfg });
    expect(result).toMatchObject({ success: true, provider: "microsoft" });
    expect(result.notice).toContain("OpenAI (switched off)");
    expect(result.notice).toContain("ElevenLabs (no account that can serve right now)");
    expect(microsoft).toHaveBeenCalledTimes(1);
  });

  it("follows the order the operator placed, and a provider placed first that fails is said so", async () => {
    await placeKindRows({ "spoken-replies": ["elevenlabs", "openai"] });
    const elevenlabs = vi.fn(async () => {
      throw new Error("quota exceeded");
    });
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [
      { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
      {
        pluginId: "elevenlabs",
        provider: { ...buildElevenLabsSpeechProvider(), synthesize: elevenlabs },
        source: "test",
      },
      { pluginId: "microsoft", provider: buildMicrosoftSpeechProvider(), source: "test" },
    ];
    setActivePluginRegistry(registry, `tts-test-placed-${Math.random()}`);
    await withFetch(async () => {
      const result = await tts.synthesizeSpeech({ text: TEXT, cfg });
      expect(elevenlabs).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: true, provider: "openai" });
      expect(result.notice).toContain("ElevenLabs (its request failed)");
      // The provider's own message stays out of what a reply is shown.
      expect(result.notice).not.toContain("quota exceeded");
    });
  });

  it("never moves an agent with a voice of its own to another provider's, and says why the reply is not spoken", async () => {
    agentVoices.byAgent = { narrator: { ttsProvider: "elevenlabs" } };
    access.state.set("elevenlabs", "not-connected");
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
      expect(result.success).toBe(false);
      expect(result.notSpokenNotice).toContain("own voice is on ElevenLabs");
      expect(result.notSpokenNotice).toContain("ElevenLabs is not connected");
      expect(result.notSpokenNotice).toContain("never moved to another provider");
      // OpenAI is connected and first in the list, and is never asked.
      expect(fetchMock).not.toHaveBeenCalled();

      const payload = await maybeApplyTtsToPayload({
        payload: { text: TEXT },
        cfg,
        kind: "final",
        session: { agentId: "narrator" },
      });
      expect(payload.mediaUrl).toBeUndefined();
      expect(payload.text).toContain("This reply was not spoken");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("speaks an agent with a voice of its own on its provider, whatever the list puts first", async () => {
    agentVoices.byAgent = { narrator: { ttsProvider: "elevenlabs" } };
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
      expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
      expect(result.notice).toBeUndefined();
      expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("elevenlabs");
    });
  });

  // Frank, 2026-11-16: an agent's voice is its own identity, so its replies sound like its calls.
  it("speaks an agent's replies in its own voice and model on its provider", async () => {
    const model = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    agentVoices.byAgent = {
      narrator: { ttsProvider: "elevenlabs", ttsVoiceId: "IslaVoice0123456789x", ttsModel: model },
    };
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
      expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/v1/text-to-speech/IslaVoice0123456789x");
      expect(JSON.parse(init.body as string).model_id).toBe(model);
    });
  });

  it("speaks with the house voice, and says so, when the ElevenLabs plan refuses the agent's own voice", async () => {
    const model = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    agentVoices.byAgent = {
      narrator: {
        ttsProvider: "elevenlabs",
        ttsVoiceId: "LibraryVoice01234567",
        ttsVoiceName: "Isla",
        ttsModel: model,
      },
    };
    planCheck.asked = 0;
    planCheck.verdict = {
      refused: true,
      provider: "elevenlabs",
      voiceId: "LibraryVoice01234567",
      tier: "free",
      category: "professional",
      fallbackVoiceId: "HouseVoice0123456789",
      message: "refused",
    };
    try {
      await withFetch(async (fetchMock) => {
        fetchMock.mockImplementationOnce(async () => ({
          ok: false,
          status: 402,
          arrayBuffer: async () => new ArrayBuffer(0),
        }));
        const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
        expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
        expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/v1/text-to-speech/LibraryVoice01234567");
        const [retryUrl, retry] = fetchMock.mock.calls[1] as [string, RequestInit];
        expect(retryUrl).toContain("/v1/text-to-speech/HouseVoice0123456789");
        // Only the voice changes: the agent's model still speaks.
        expect(JSON.parse(retry.body as string).model_id).toBe(model);
        expect(result.notice).toContain("premade voices");
        expect(result.notice).toContain('"Isla"');
      });
      // Out of credits is a 402 too: the plan check says the voice is not refused, and nothing speaks in its place.
      planCheck.verdict = { refused: false };
      await withFetch(async (fetchMock) => {
        fetchMock.mockImplementationOnce(async () => ({
          ok: false,
          status: 402,
          arrayBuffer: async () => new ArrayBuffer(0),
        }));
        const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
        expect(result.success).toBe(false);
        expect(result.notSpokenNotice).toContain("own voice is on ElevenLabs");
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      expect(planCheck.asked).toBe(2);
    } finally {
      planCheck.verdict = { refused: false };
    }
  });

  it("speaks an agent's OpenAI voice where the model takes it, and the settings' voice where it does not", async () => {
    const rows = realCatalogue.kindRows("speech", "openai");
    const full = rows.find((row) => (row.row.voices?.length ?? 0) > 0);
    const narrow = rows.find(
      (row) => row.row.voices && full?.row.voices?.some((voice) => !row.row.voices?.includes(voice)),
    );
    const onlyFull = full?.row.voices?.find((voice) => !narrow?.row.voices?.includes(voice)) as string;
    agentVoices.byAgent = { nova: { ttsProvider: "openai", ttsVoiceId: onlyFull } };
    const on = (model: string): PlayerOneConfig => ({
      ...cfg,
      messages: { tts: { auto: "always", openai: { model, voice: narrow?.row.voices?.[0] } } },
    });
    await withFetch(async (_fetchMock, openaiRealtimeMock) => {
      expect(await tts.textToSpeech({ text: TEXT, cfg: on(full?.id as string), agentId: "nova" })).toMatchObject({
        success: true,
        provider: "openai",
      });
      expect(openaiRealtimeMock.mock.calls[0][0].voice).toBe(onlyFull);
      // The settings name a model without the agent's voice: the reply speaks in the settings' voice, as before.
      expect(await tts.textToSpeech({ text: TEXT, cfg: on(narrow?.id as string), agentId: "nova" })).toMatchObject({
        success: true,
      });
      expect(openaiRealtimeMock.mock.calls[1][0]).toMatchObject({
        model: narrow?.id,
        voice: narrow?.row.voices?.[0],
      });
    });
  });

  it("speaks with the Speech row's model pick for an agent with no voice of its own", async () => {
    const picked = realCatalogue.kindRows("speech", "openai").at(-1)?.id as string;
    agentVoices.byAgent = { plain: null };
    const picking: PlayerOneConfig = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, voiceModels: { speech: { openai: picked } } } },
    };
    await withFetch(async (_fetchMock, openaiRealtimeMock) => {
      expect(await tts.textToSpeech({ text: TEXT, cfg: picking, agentId: "plain" })).toMatchObject({
        provider: "openai",
      });
      expect(openaiRealtimeMock.mock.calls[0][0].model).toBe(picked);
    });
  });

  // mai, roll 92: an agent whose own voice is on a provider with no speech here said nothing in the chat.
  it("says why a reply goes unspoken when the agent's own voice is on a provider with no speech here", async () => {
    agentVoices.byAgent = { narrator: { ttsProvider: "acme" } };
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator" });
      expect(result.success).toBe(false);
      expect(result.error).toContain("has no speech on this instance");
      expect(result.notSpokenNotice).toContain("own voice is on acme");
      expect(result.notSpokenNotice).toContain("it has no speech on this instance");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("leaves an agent with no voice of its own to the list", async () => {
    agentVoices.byAgent = { plain: null };
    await withFetch(async () => {
      expect(await tts.textToSpeech({ text: TEXT, cfg, agentId: "plain" })).toMatchObject({ provider: "openai" });
    });
  });

  it("names every row's reason when no provider can serve", async () => {
    access.state.set("openai", "not-connected");
    access.state.set("elevenlabs", "switched-off");
    const result = await tts.synthesizeSpeech({
      text: TEXT,
      cfg: { ...cfg, messages: { tts: { auto: "always", microsoft: { enabled: false } } } },
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("openai: not connected");
    expect(result.error).toContain("elevenlabs: switched off");
    expect(result.error).toContain("microsoft: switched off");
  });
});
