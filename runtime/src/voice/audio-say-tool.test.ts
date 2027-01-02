import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * The coverage the `audio_say` move owes: the tool had none.
 *
 * Everything here is agent-visible or operator-visible. The error codes are a
 * contract the tool's own description tells the agent to react to
 * (`provider_not_connected` -> the provider is connected on the Accounts page,
 * then retry), and the `audioTag` field is what the web UI renders at the tool
 * call's position.
 *
 * Doubled at the modules the tool imports, not at a seam: it is runtime code
 * now and reaches workspaces, domain events and the voice modules directly.
 */
import { buildElevenLabsSpeechProvider } from "../../extensions/elevenlabs/speech-provider.ts";
import { buildMicrosoftSpeechProvider } from "../../extensions/microsoft/speech-provider.ts";
import { buildOpenAISpeechProvider } from "../../extensions/openai/speech-provider.ts";
import { realCatalogue } from "../../test/helpers/models.js";
import { accountUseRefusalSentence } from "../canon/account-use.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import {
  type OpenAIRealtimeTtsParams,
  setOpenAIRealtimeTtsTransportForTest,
  wrapPcm24kMonoWav,
} from "../tts/openai-realtime-tts.js";
import { installFixtureVoiceProviderAs } from "./voice-models.test-support.js";

// The models come from the real catalogue by purpose: each voice provider's
// reply (`speech`) and `narration` defaults, and a current ElevenLabs row that
// is neither.
const reply = (provider: string) => realCatalogue.kindDefault("speech", provider, "speech").id;
const narration = (provider: string) => realCatalogue.kindDefault("speech", provider, "narration").id;
const otherElevenLabsModel = () => {
  const row = realCatalogue
    .kindRows("speech", "elevenlabs")
    .find((candidate) => candidate.id !== reply("elevenlabs") && candidate.id !== narration("elevenlabs"));
  if (!row) {
    throw new Error("the real catalogue has no third ElevenLabs speech row");
  }
  return row.id;
};

const { ws, files, manager, events, config, credentials, appConfig } = vi.hoisted(() => ({
  ws: { requireWorkspaceAccess: vi.fn() },
  files: { writeWorkspaceFileFromBuffer: vi.fn() },
  manager: { ensureDefaultWorkspace: vi.fn(), getAgentWorkspaceIdSync: vi.fn() },
  events: { emitWorkspaceFilesUpdated: vi.fn() },
  config: { getAgentVoiceConfig: vi.fn() },
  // The voice providers' connections (voice/connection.ts): which can serve, and the key each gives.
  credentials: {
    connectedVoiceProviders: vi.fn((): string[] => []),
    resolveVoiceConnection: vi.fn(),
    voiceConnectionStatus: vi.fn(),
  },
  // The installation's config, which holds its voice models.
  appConfig: { current: {} as Record<string, unknown> },
}));

vi.mock("../workspaces/access.js", () => ws);
vi.mock("../workspaces/files.js", () => files);
vi.mock("../workspaces/manager.js", () => manager);
vi.mock("../infra/domain-events/publishers.js", () => events);
vi.mock("./config.js", () => config);
vi.mock("./connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection.js")>()),
  connectedVoiceProviders: credentials.connectedVoiceProviders,
  resolveVoiceConnection: credentials.resolveVoiceConnection,
  voiceConnectionStatus: credentials.voiceConnectionStatus,
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => appConfig.current,
}));

const { createAudioSayTool, isAudioSaySpokenResult } = await import("./audio-say-tool.js");
const { revalidateWorkspaceCommit } = await import("../workspaces/tools/shared.js");

type Result = { content: Array<{ type: string; text: string }> };

async function run(
  params: Record<string, unknown>,
  context: Record<string, unknown> = { agentId: "main" },
): Promise<Record<string, unknown>> {
  const result = (await createAudioSayTool(context).execute("audio-test", params)) as Result;
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

let openaiRealtimeMock: ReturnType<typeof vi.fn<(params: OpenAIRealtimeTtsParams) => Promise<Buffer>>>;

function stubFetch(body = Buffer.alloc(2048, 7), init: ResponseInit = { status: 200 }) {
  const fetchMock = vi.fn(async (_url: string, _opts?: RequestInit) => new Response(body, init));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  setOpenAIRealtimeTtsTransportForTest(undefined);
});

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  openaiRealtimeMock = vi.fn(async (_params: OpenAIRealtimeTtsParams) => Buffer.alloc(2048, 7));
  setOpenAIRealtimeTtsTransportForTest({ synthesize: openaiRealtimeMock });
  manager.getAgentWorkspaceIdSync.mockReturnValue("ws-agent");
  ws.requireWorkspaceAccess.mockResolvedValue({
    workspace: { id: "ws-agent", localPath: "/workspaces/main" },
  });
  files.writeWorkspaceFileFromBuffer.mockResolvedValue({
    path: "audio/clip.mp3",
    size: 2048,
    modifiedAt: "2026-08-29T00:00:00.000Z",
  });
  credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs"]);
  credentials.resolveVoiceConnection.mockImplementation(async (provider: string) => ({
    provider,
    profileId: `${provider}:default`,
    apiKey: "provider-key", // secret-scan-ok: inert fixture
  }));
  credentials.voiceConnectionStatus.mockImplementation((provider: string) =>
    credentials.connectedVoiceProviders().includes(provider)
      ? { provider, connected: true }
      : {
          provider,
          connected: false,
          reason: "not-connected",
          message: `${provider} is not connected. Connect ${provider} on the Accounts page (Admin → Accounts & Pools).`,
        },
  );
  config.getAgentVoiceConfig.mockReturnValue(null);
  appConfig.current = {};
  // The speech providers the Spoken replies list is made of.
  const registry = createEmptyPluginRegistry();
  registry.speechProviders = [
    { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
    { pluginId: "elevenlabs", provider: buildElevenLabsSpeechProvider(), source: "test" },
    { pluginId: "microsoft", provider: buildMicrosoftSpeechProvider(), source: "test" },
  ];
  setActivePluginRegistry(registry, `audio-say-test-${Math.random()}`);
});

describe("what audio_say refuses before it spends anything", () => {
  it("requires text, and caps it", async () => {
    const fetchMock = stubFetch();
    expect(await run({ text: "   " })).toMatchObject({ error: "missing_text" });
    expect(await run({ text: "x".repeat(4001) })).toMatchObject({ error: "text_too_long" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("authorises the write target BEFORE making a billable TTS request", async () => {
    const fetchMock = stubFetch();
    ws.requireWorkspaceAccess.mockRejectedValue(new Error("not your workspace"));

    expect(await run({ text: "hello", workspaceId: "ws-someone-else" })).toEqual({
      error: "workspace_access_denied",
      message: "not your workspace",
    });
    // The order is the point: an explicit unrelated Workspace must fail without
    // generating audio first, or a denied call still costs the operator money.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(files.writeWorkspaceFileFromBuffer).not.toHaveBeenCalled();
  });

  it("tells the agent how to recover when no voice provider is connected", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue([]);
    const result = await run({ text: "hello" });
    // The tool's own description instructs the agent to act on this payload, so
    // the shape is a contract and not just a message.
    expect(result).toMatchObject({
      error: "provider_not_connected",
      supportedProviders: ["elevenlabs", "openai"],
      recommended: "elevenlabs",
    });
    expect(String(result.message)).toContain("Accounts page");
    // No key page and no key prompt: a provider is connected once, on the Accounts page.
    expect(result).not.toHaveProperty("keyUrls");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // T-1207 (Done Gate row 3): an outsider's turn whose voice accounts are both off for other people is told the real
  // reason in the seam's words for the turn, never "not connected", with no account, provider, key or "turn it on".
  it("tells an outside turn, both voices off for others, the real reason and names no account", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue([]);
    credentials.voiceConnectionStatus.mockImplementation((provider: string) => ({
      provider,
      connected: false,
      reason: "not-for-others",
      // The seam's sentence for an outside turn (provider-access words it by `accountUseRefusalMessage`).
      message: accountUseRefusalSentence("not_for_others", `${provider} (main)`, { outside: true }),
    }));
    for (const params of [{ text: "hello" }, { text: "hello", provider: "elevenlabs" }]) {
      const result = await run(params);
      expect(result.error).toBe("provider_refused_for_turn");
      expect(String(result.message)).toContain("isn't used for other people's chats");
      expect(JSON.stringify(result)).not.toMatch(/elevenlabs|openai|\(main\)|turn it on|account window|key/i);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an explicit provider audio_say cannot render on, and picks a supported connected provider when none is named", async () => {
    // Note: `no_supported_provider` is live when the Spoken replies list excludes OpenAI and ElevenLabs
    // (covered under the Spoken replies list suite below); here only the explicit vs omitted provider choice is tested.
    credentials.connectedVoiceProviders.mockReturnValue(["deepgram", "openai"]);
    // A provider the call names is chosen on purpose: one this tool cannot render on is refused, never swapped for the
    // list's choice.
    stubFetch();
    expect(await run({ text: "hello", provider: "deepgram" })).toMatchObject({
      error: "unsupported_provider",
      provider: "deepgram",
    });
    expect(await run({ text: "hello" })).toMatchObject({ provider: "openai" });
  });

  it("reports a connection that cannot hand over its key, with the seam's reason, and any other failure", async () => {
    const { VoiceConnectionError } = await import("./connection.js");
    credentials.resolveVoiceConnection.mockRejectedValueOnce(new VoiceConnectionError("elevenlabs", "unavailable"));
    expect(await run({ text: "hello" })).toMatchObject({
      error: "provider_not_connected",
      provider: "elevenlabs",
      reason: "unavailable",
    });
    credentials.resolveVoiceConnection.mockRejectedValueOnce(new Error("store unreadable"));
    expect(await run({ text: "hello" })).toEqual({
      error: "connection_failed",
      message: "store unreadable",
    });
  });

  it("says voice is still starting while the gateway's warm-up says so, and not connected once it is ready", async () => {
    credentials.connectedVoiceProviders.mockReturnValue([]);
    const g = globalThis as Record<string, unknown>;
    const saved = g.__gatewayWarmupState;
    try {
      g.__gatewayWarmupState = { status: "starting" };
      expect(await run({ text: "hello" })).toMatchObject({ error: "voice_starting" });
      g.__gatewayWarmupState = { status: "ready" };
      expect(await run({ text: "hello" })).toMatchObject({ error: "provider_not_connected" });
    } finally {
      if (saved === undefined) {
        delete g.__gatewayWarmupState;
      } else {
        g.__gatewayWarmupState = saved;
      }
    }
  });

  it("names only the chat's own pool when the key read finds the provider outside it, never the seam's account", async () => {
    const { VoiceConnectionError } = await import("./connection.js");
    const seamSentence = "ElevenLabs (API key) isn't in this chat's account pool, G1.";
    credentials.resolveVoiceConnection.mockRejectedValueOnce(
      new VoiceConnectionError("elevenlabs", "not-in-pool", seamSentence, "elevenlabs:default", "G1"),
    );
    const owner = await run({ text: "hello" });
    expect(owner).toMatchObject({
      error: "provider_not_in_pool",
      message: "This chat's pool G1 has no speech account. Switch the chat's pool, or add a speech account to G1.",
    });
    expect(JSON.stringify(owner)).not.toMatch(/\(API key\)|elevenlabs:default/);
    // An outsider's turn: the seam sets no pool name, so the reason only.
    credentials.resolveVoiceConnection.mockRejectedValueOnce(
      new VoiceConnectionError("elevenlabs", "not-in-pool", "This isn't in this chat's account pool."),
    );
    const outsider = await run({ text: "hello" });
    expect(outsider).toMatchObject({
      error: "provider_not_in_pool",
      message: "This chat's account pool has no speech account.",
    });
    expect(JSON.stringify(outsider)).not.toMatch(/G1|elevenlabs:/);
  });
});

describe("which provider, voice and model it picks", () => {
  beforeEach(() => {
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai"]);
  });

  it("prefers the explicit argument, then the agent's config, then what is configured", async () => {
    stubFetch();
    config.getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai" });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      provider: "elevenlabs",
    });
    expect(await run({ text: "hi" })).toMatchObject({ provider: "openai" });
    config.getAgentVoiceConfig.mockReturnValue(null);
    // No voice of its own: the first row of the Spoken replies list that can serve (OpenAI, then ElevenLabs, by default).
    expect(await run({ text: "hi" })).toMatchObject({ provider: "openai" });
  });

  it("refuses an explicit provider whose connection cannot serve, and never switches to another", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue(["openai"]);
    const result = await run({ text: "hi", provider: "elevenlabs" });
    expect(result).toMatchObject({ error: "provider_not_connected", provider: "elevenlabs", reason: "not-connected" });
    expect(String(result.message)).toContain("Accounts page");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to the provider's house voice and reply model", async () => {
    stubFetch();
    // Alice, a premade voice a free ElevenLabs plan renders. Not Rachel
    // (21m00Tcm4TlvDq8ikWAM): a free plan refuses it as a Voice Library voice,
    // so the old default rendered nothing there (measured 2026-10-03).
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      voiceId: "Xb7hH8MSUJpSbSDYk0k2",
      model: reply("elevenlabs"),
    });
    expect(await run({ text: "hi", provider: "openai" })).toMatchObject({
      voiceId: "alloy",
      model: reply("openai"),
    });
  });

  it("uses the agent's stored voice only when it belongs to the chosen provider", async () => {
    stubFetch();
    config.getAgentVoiceConfig.mockReturnValue({
      ttsProvider: "elevenlabs",
      ttsVoiceId: "rachel-custom",
      ttsModel: "eleven_custom",
    });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      voiceId: "rachel-custom",
      model: "eleven_custom",
    });
    // An ElevenLabs voice id is meaningless to OpenAI, so the house default
    // wins rather than a cross-provider value being sent.
    expect(await run({ text: "hi", provider: "openai" })).toMatchObject({
      voiceId: "alloy",
      model: reply("openai"),
    });
  });

  it("lets an explicit voice and model beat everything", async () => {
    stubFetch();
    config.getAgentVoiceConfig.mockReturnValue({
      ttsProvider: "elevenlabs",
      ttsVoiceId: "stored",
      ttsModel: "stored-model",
    });
    expect(
      await run({ text: "hi", provider: "elevenlabs", voiceId: "explicit", model: "explicit-model" }),
    ).toMatchObject({ voiceId: "explicit", model: "explicit-model" });
  });
});

describe("which model it renders with (#802)", () => {
  // The order: an explicit model id, then the narration alias (the agent's
  // narrationModel, else the provider's narration default), then the agent's
  // ttsModel, then the provider's reply default. Stored values are
  // provider-specific and count only on the agent's own provider.
  const stored = {
    ttsProvider: "elevenlabs",
    ttsVoiceId: "stored-voice",
    ttsModel: "stored-reply-model",
    narrationModel: "stored-narration-model",
  };

  beforeEach(() => {
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai"]);
  });

  it("walks explicit id > narration alias > agent ttsModel > reply default", async () => {
    stubFetch();
    config.getAgentVoiceConfig.mockReturnValue(stored);
    expect(await run({ text: "hi", model: otherElevenLabsModel() })).toMatchObject({
      model: otherElevenLabsModel(),
    });
    expect(await run({ text: "hi", model: "narration" })).toMatchObject({ model: "stored-narration-model" });
    expect(await run({ text: "hi" })).toMatchObject({ model: "stored-reply-model" });
    config.getAgentVoiceConfig.mockReturnValue(null);
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      model: reply("elevenlabs"),
    });
  });

  it("sends the resolved narration model, never the alias", async () => {
    const fetchMock = stubFetch();
    config.getAgentVoiceConfig.mockReturnValue({ ...stored, narrationModel: undefined });
    const result = await run({ text: "[whispers] Not a word.", model: " Narration " });
    expect(result).toMatchObject({ model: narration("elevenlabs"), voiceId: "stored-voice" });
    expect(JSON.parse(textFromUnknown(fetchMock.mock.calls[0][1]!.body))).toEqual({
      text: "[whispers] Not a word.",
      model_id: narration("elevenlabs"),
    });
  });

  it("keeps an ElevenLabs narration model off OpenAI", async () => {
    stubFetch();
    config.getAgentVoiceConfig.mockReturnValue(stored);
    expect(await run({ text: "hi", provider: "openai", model: "narration" })).toMatchObject({
      provider: "openai",
      model: narration("openai"),
    });
  });

  it("tells the agent the order it will actually get, and names no model", () => {
    // The description named Turbo while every configured agent rendered on the
    // Flash that voice_setup stores. It now names the real order, and no model
    // at all: tool text rides the cached prompt, and the catalogue can move a
    // default between two turns.
    const tool = createAudioSayTool({ agentId: "main" });
    const props = tool.parameters.properties;
    expect(props.model.description).toContain('"narration"');
    expect(props.model.description).toContain("ttsModel from voice setup");
    expect(props.model.description).toContain("the provider's fast reply model");
    for (const row of [
      ...realCatalogue.kindRows("speech", "elevenlabs"),
      ...realCatalogue.kindRows("speech", "openai"),
    ]) {
      expect(props.model.description).not.toContain(row.id);
      expect(props.stability.description).not.toContain(row.id);
    }
    expect(props.text.description).not.toMatch(/short|sentence or two/i);
    expect(tool.description).toContain('model: "narration"');
    expect(tool.description).toMatch(/narration or voiceover/);
  });
});

describe("the voice settings it sends and echoes", () => {
  // Settings exist so an approved read can be repeated exactly: the call's own
  // go on the wire in ElevenLabs' names, and the result echoes them in this
  // tool's names. Anything unset stays the voice's stored setting, so nothing
  // is sent for it. There is deliberately no stability default: which one keeps
  // a voice's character is found by listening, not assumed.
  function sentBody(fetchMock: ReturnType<typeof stubFetch>) {
    return JSON.parse(textFromUnknown(fetchMock.mock.calls[0][1]!.body)) as Record<string, unknown>;
  }

  it("sends exactly the settings the call sets, and echoes them, to every model whose row does not list its settings", async () => {
    // Today's rows but the v4 ones: their request bodies are as they were.
    const unlisted = realCatalogue.kindRows("speech", "elevenlabs").filter((row) => !row.row.voiceSettings);
    expect(unlisted.map((row) => row.id)).toContain(reply("elevenlabs"));
    for (const { id } of unlisted) {
      const fetchMock = stubFetch();
      const result = await run({
        text: "hi",
        provider: "elevenlabs",
        model: id,
        stability: 0.5,
        similarityBoost: 0.75,
        style: 0,
        speed: 1,
      });
      expect(sentBody(fetchMock), id).toEqual({
        text: "hi",
        model_id: id,
        voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, speed: 1 },
      });
      expect(result, id).toMatchObject({
        model: id,
        voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, speed: 1 },
      });
      expect(result, id).not.toHaveProperty("voiceSettingsNotSent");
    }
  });

  it("sends a model whose row lists its settings only those, and names the ones it did not send", async () => {
    // The narration default lists what it takes (stability and similarity).
    const listed = realCatalogue.kindDefault("speech", "elevenlabs", "narration").row.voiceSettings ?? [];
    expect(listed).toEqual(["stability", "similarity_boost"]);
    const fetchMock = stubFetch();
    const result = await run({
      text: "hi",
      provider: "elevenlabs",
      model: "narration",
      stability: 0.5,
      similarityBoost: 0.75,
      style: 0.2,
      speed: 1.1,
    });
    expect(sentBody(fetchMock).voice_settings).toEqual({ stability: 0.5, similarity_boost: 0.75 });
    expect(result).toMatchObject({
      model: narration("elevenlabs"),
      voiceSettings: { stability: 0.5, similarityBoost: 0.75 },
      voiceSettingsNotSent: ["style", "speed"],
    });
    // Nothing it takes: no voice_settings at all, as when the call sets none.
    const onlyUntaken = stubFetch();
    expect(await run({ text: "hi", model: "narration", speed: 1.1 })).toMatchObject({
      voiceSettings: {},
      voiceSettingsNotSent: ["speed"],
    });
    expect(sentBody(onlyUntaken)).not.toHaveProperty("voice_settings");
  });

  it("sends no settings when none are set, and says so with an empty echo", async () => {
    const fetchMock = stubFetch();
    const result = await run({ text: "hi", provider: "elevenlabs", model: "narration" });
    expect(sentBody(fetchMock)).not.toHaveProperty("voice_settings");
    // No stability default on the narration route either.
    expect(result.voiceSettings).toEqual({});
  });

  it("uses the agent's narrationStability on the narration route only, and the call's own first", async () => {
    const fetchMock = stubFetch();
    config.getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", narrationStability: 0 });
    expect(await run({ text: "hi", model: "narration" })).toMatchObject({ voiceSettings: { stability: 0 } });
    expect(await run({ text: "hi", model: "narration", stability: 1 })).toMatchObject({
      voiceSettings: { stability: 1 },
    });
    expect(await run({ text: "hi" })).toMatchObject({ voiceSettings: {} });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(textFromUnknown(init!.body)).voice_settings)).toEqual([
      { stability: 0 },
      { stability: 1 },
      undefined,
    ]);
  });

  it("refuses a setting out of ElevenLabs' range before anything is billed", async () => {
    const fetchMock = stubFetch();
    for (const bad of [{ stability: 1.5 }, { similarityBoost: -0.1 }, { style: "high" }, { speed: 2 }]) {
      expect(await run({ text: "hi", ...bad })).toMatchObject({ error: "invalid_voice_settings" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing of them to OpenAI, whose speech has no such settings", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue(["openai"]);
    const result = await run({ text: "hi", stability: 0.5 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openaiRealtimeMock).toHaveBeenCalledTimes(1);
    expect(openaiRealtimeMock.mock.calls[0][0]).not.toHaveProperty("voice_settings");
    expect(result).not.toHaveProperty("voiceSettings");
  });
});

describe("a refusal from the plan is not a key fault", () => {
  it("reports subscription_required as the plan's limit", async () => {
    // A 192 kbps MP3 needs the Creator tier: ElevenLabs answers 403 with this
    // code, and "check the key" sends the operator after the wrong thing.
    stubFetch(
      Buffer.from(
        JSON.stringify({
          detail: {
            type: "authorization_error",
            code: "subscription_required",
            message: "A paid subscription is required to access this feature.",
          },
        }),
      ),
      { status: 403, statusText: "Forbidden" },
    );
    const result = await run({ text: "hi", provider: "elevenlabs" });
    expect(result).toMatchObject({ error: "plan_limit", provider: "elevenlabs" });
    expect(result.message).toContain("A paid subscription is required to access this feature.");
    expect(result.message).toMatch(/plan/);
  });

  it("reads the legacy status field the same way", async () => {
    stubFetch(
      Buffer.from(JSON.stringify({ detail: { status: "feature_not_available", message: "Not on your plan." } })),
      {
        status: 403,
      },
    );
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ error: "plan_limit" });
  });

  it("reports an empty account as out of credits", async () => {
    stubFetch(Buffer.from(JSON.stringify({ detail: { code: "insufficient_credits", message: "No credits." } })), {
      status: 402,
    });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ error: "out_of_credits" });
  });

  it("reports a library voice on the free plan as the voice's plan, not as credits", async () => {
    // tenant-1a2b3c4e, 2026-10-02: this 402 reached the agent as out_of_credits.
    stubFetch(
      Buffer.from(
        JSON.stringify({
          detail: {
            type: "payment_required",
            code: "paid_plan_required",
            message:
              "Free users cannot use library voices via the API. Please upgrade your subscription to use this voice.",
            status: "payment_required",
          },
        }),
      ),
      { status: 402, statusText: "Payment Required" },
    );
    const result = await run({ text: "hi", provider: "elevenlabs", voiceId: "library-voice-1" });
    expect(result).toMatchObject({
      error: "voice_needs_paid_plan",
      provider: "elevenlabs",
      voiceId: "library-voice-1",
    });
    expect(result.message).toContain("Free users cannot use library voices via the API.");
    expect(result.message).toContain("not out of credits");
    expect(result.message).toMatch(/pick a voice the plan includes/);
    expect(result.message).toMatch(/upgrade the ElevenLabs plan/);
  });

  it("keeps a real permission refusal an ordinary failure", async () => {
    stubFetch(Buffer.from(JSON.stringify({ detail: { code: "voice_access_denied", message: "No access." } })), {
      status: 403,
    });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ error: "tts_failed" });
  });
});

describe("how long a render may take (#802)", () => {
  // A reply gives up at 30 s; a narration render (the narration route, or any
  // render on the narration model where that is not the reply model, which is
  // how an approved take is repeated) gets 120 s.
  function hangingFetch() {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function settledAfter(params: Record<string, unknown>, ms: number) {
    let settled: Record<string, unknown> | undefined;
    const pending = run(params).then((result) => {
      settled = result;
      return result;
    });
    await vi.advanceTimersByTimeAsync(ms);
    return { pending, settled: () => settled };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives a reply 30 seconds", async () => {
    hangingFetch();
    const { pending } = await settledAfter({ text: "hi", provider: "elevenlabs" }, 30_001);
    expect(await pending).toMatchObject({ error: "tts_failed", message: "ElevenLabs TTS timed out after 30 s." });
  });

  it.each([
    ["the narration route", { model: "narration" }],
    ["an explicit render on the narration model", { model: narration("elevenlabs") }],
  ])("gives %s 120 seconds", async (_label, extra) => {
    hangingFetch();
    const run30 = await settledAfter({ text: "A long script.", provider: "elevenlabs", ...extra }, 30_001);
    expect(run30.settled()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await run30.pending).toMatchObject({
      error: "tts_failed",
      message: "ElevenLabs TTS timed out after 120 s.",
    });
  });
});

describe("the provider requests", () => {
  it("calls ElevenLabs with the voice in the path and the key in its own header", async () => {
    const fetchMock = stubFetch();
    await run({ text: "hello there", provider: "elevenlabs", voiceId: "v-1" });
    const [url, init] = fetchMock.mock.calls[0];
    // 128 kbps is ElevenLabs' default and needs no plan; 192 kbps needs Creator.
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/v-1?output_format=mp3_44100_128");
    const headers = init!.headers as Record<string, string>;
    expect(headers["xi-api-key"]).toBe("provider-key");
    expect(headers.Authorization).toBeUndefined();
    expect(JSON.parse(textFromUnknown(init!.body))).toEqual({
      text: "hello there",
      model_id: reply("elevenlabs"),
    });
  });

  it("calls OpenAI over Realtime WebSocket on the same OpenAI key and asks for mp3", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue(["openai"]);
    await run({ text: "hello there", voiceId: "nova" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openaiRealtimeMock).toHaveBeenCalledWith({
      text: "hello there",
      apiKey: "provider-key", // secret-scan-ok: inert fixture
      model: reply("openai"),
      voice: "nova",
      responseFormat: "mp3",
      timeoutMs: 30_000,
    });
  });

  it("keeps custom OpenAI endpoints on HTTP /audio/speech", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue(["openai"]);
    credentials.resolveVoiceConnection.mockResolvedValue({
      provider: "openai",
      profileId: "openai:default",
      apiKey: "custom-openai-key", // secret-scan-ok: inert fixture
      baseUrl: "http://my-server:9000/v1",
    });
    await run({ text: "hello kokoro", voiceId: "nova" });
    expect(openaiRealtimeMock).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://my-server:9000/v1/audio/speech");
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer custom-openai-key");
  });

  it("saves a .wav clip and stays on OpenAI without failing over when OpenAI returns WAV fallback", async () => {
    const fetchMock = stubFetch();
    credentials.connectedVoiceProviders.mockReturnValue(["openai", "elevenlabs"]);
    const wavBytes = wrapPcm24kMonoWav(Buffer.alloc(96_000, 1));
    openaiRealtimeMock.mockResolvedValueOnce(wavBytes);
    files.writeWorkspaceFileFromBuffer.mockResolvedValueOnce({
      path: "audio/greeting.wav",
      size: wavBytes.byteLength,
      modifiedAt: "2026-08-29T00:00:00.000Z",
    });
    const result = await run({ text: "hello without ffmpeg", filename: "greeting.mp3" });
    expect(result).toMatchObject({
      provider: "openai",
      path: "audio/greeting.wav",
      approxSeconds: 2,
      workspaceUrl: "workspace://ws-agent/audio/greeting.wav",
    });
    expect(result.notice).toBeUndefined();
    expect(files.writeWorkspaceFileFromBuffer.mock.calls[0][1]).toBe("audio/greeting.wav");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("formats OpenAI Realtime timeouts with the call timeout budget", async () => {
    credentials.connectedVoiceProviders.mockReturnValue(["openai"]);
    const abortErr = new Error("OpenAI Realtime TTS timed out");
    abortErr.name = "AbortError";
    openaiRealtimeMock.mockRejectedValueOnce(abortErr);
    expect(await run({ text: "hi" })).toMatchObject({
      error: "tts_failed",
      message: "OpenAI TTS timed out after 30 s.",
      provider: "openai",
    });
  });

  it("speaks at the connection's own endpoint, the host its paths start under", async () => {
    const fetchMock = stubFetch();
    credentials.resolveVoiceConnection.mockResolvedValue({
      provider: "elevenlabs",
      profileId: "elevenlabs:default",
      apiKey: "k", // secret-scan-ok: inert fixture
      baseUrl: "https://proxy.internal",
    });
    await run({ text: "hi", provider: "elevenlabs", voiceId: "v" });
    expect(fetchMock.mock.calls[0][0]).toMatch(/^https:\/\/proxy\.internal\/v1\//);
  });

  it("surfaces the provider's own message on a failure", async () => {
    stubFetch(Buffer.from(JSON.stringify({ detail: { message: "voice not found" } })), {
      status: 404,
      statusText: "Not Found",
    });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      error: "tts_failed",
      message: "ElevenLabs TTS failed: voice not found",
      provider: "elevenlabs",
    });
    expect(files.writeWorkspaceFileFromBuffer).not.toHaveBeenCalled();
  });

  it("falls back to the status line when the error body is not JSON", async () => {
    stubFetch(Buffer.from("<html>gateway timeout</html>"), {
      status: 504,
      statusText: "Gateway Timeout",
    });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({
      message: "ElevenLabs TTS failed: 504 Gateway Timeout",
    });
  });
});

describe("what it writes and what the UI is told", () => {
  it("names the clip by timestamp and slug, under audio/", async () => {
    stubFetch();
    await run({ text: "Hello, World! -- testing" });
    const relPath = files.writeWorkspaceFileFromBuffer.mock.calls[0][1] as string;
    expect(relPath).toMatch(/^audio\/\d{8}\d{6}-hello-world-testing\.mp3$/);
  });

  it("takes an explicit filename and does not double the extension", async () => {
    stubFetch();
    await run({ text: "hi", filename: "greeting.MP3" });
    expect(files.writeWorkspaceFileFromBuffer.mock.calls[0][1]).toBe("audio/greeting.mp3");
  });

  it("writes through the guarded commit the workspace file tools use", async () => {
    // Physical containment and no linked component, asserted again just before
    // the bytes land: an `audio` folder that is a symlink out of the Workspace
    // is refused rather than written through.
    stubFetch();
    await run({ text: "hi", filename: "greeting" });
    const [ref, relPath, , overwrite, beforeCommit] = files.writeWorkspaceFileFromBuffer.mock.calls[0];
    expect(ref).toEqual({ provider: "local", uri: "/workspaces/main" });
    expect(relPath).toBe("audio/greeting.mp3");
    expect(overwrite).toBe(true);
    expect(beforeCommit).toBe(revalidateWorkspaceCommit);
  });

  it.each([
    "../engram/inbox/x", // identity-scan-ok: synthetic path-traversal test input
    "a/../../x",
    "/abs",
    "notes/clip",
    "..\\engram\\x",
    "..",
    ".",
  ])("refuses %j as a filename, before anything is billed or written", async (filename) => {
    // The name was joined unchecked: `../engram/inbox/x` wrote (identity-scan-ok: traversal example)
    // engram/inbox/x.mp3 for any agent, past every guard the workspace file (identity-scan-ok: traversal example)
    // tools ask. It names the clip; the clip always lands in audio/.
    const fetchMock = stubFetch();

    const result = await run({ text: "hi", filename });

    expect(result).toMatchObject({ error: "invalid_filename" });
    expect(String(result.message)).toContain("audio/<filename>.mp3");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ws.requireWorkspaceAccess).not.toHaveBeenCalled();
    expect(files.writeWorkspaceFileFromBuffer).not.toHaveBeenCalled();
  });

  it("still takes a name with dots and spaces in it, which is not a path", async () => {
    stubFetch();
    await run({ text: "hi", filename: "take 2..final" });
    expect(files.writeWorkspaceFileFromBuffer.mock.calls[0][1]).toBe("audio/take 2..final.mp3");
  });

  it("announces the write on the domain-event bus", async () => {
    stubFetch();
    await run({ text: "hi" });
    expect(events.emitWorkspaceFilesUpdated).toHaveBeenCalledWith("ws-agent", {
      action: "write",
      path: expect.stringMatching(/^audio\/.*\.mp3$/),
    });
  });

  it("reports a failed write rather than claiming a player", async () => {
    stubFetch();
    files.writeWorkspaceFileFromBuffer.mockRejectedValue(new Error("disk full"));
    expect(await run({ text: "hi" })).toEqual({ error: "write_failed", message: "disk full" });
    expect(events.emitWorkspaceFilesUpdated).not.toHaveBeenCalled();
  });

  it("gives a short clip the compact player and opts it into autoplay", async () => {
    stubFetch();
    files.writeWorkspaceFileFromBuffer.mockResolvedValue({
      path: "audio/short.mp3",
      size: 32_000,
      modifiedAt: "2026-08-29T00:00:00.000Z",
    });
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ approxSeconds: 2 });
    // These exact attributes are what the web UI keys its compact player and
    // its autoplay gate on.
    expect(result.audioTag).toBe(
      `<audio controls data-compact="1" data-autoplay="1" src="${textFromUnknown(result.workspaceUrl)}"></audio>`,
    );
  });

  // #77: a 66 s Speak back reply (1,059,569 bytes) crossed the old 1 MiB cutoff,
  // got the full file viewer and stayed silent. Length never picks the player.
  it("gives a clip over 1 MiB the same compact player and autoplay", async () => {
    stubFetch();
    files.writeWorkspaceFileFromBuffer.mockResolvedValue({
      path: "audio/long.mp3",
      size: 1_059_569,
      modifiedAt: "2026-08-29T00:00:00.000Z",
    });
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ approxSeconds: 66 });
    expect(result.audioTag).toBe(
      `<audio controls data-compact="1" data-autoplay="1" src="${textFromUnknown(result.workspaceUrl)}"></audio>`,
    );
  });

  it("addresses the clip by workspace URL, and links it by basename", async () => {
    stubFetch();
    const result = await run({ text: "hi", filename: "greeting" });
    expect(result.workspaceUrl).toBe("workspace://ws-agent/audio/greeting.mp3");
    expect(result.workspaceLink).toBe("[greeting.mp3](workspace://ws-agent/audio/greeting.mp3)");
  });

  it("encodes a clip name with spaces in its URL and link (#871)", async () => {
    stubFetch();
    const result = await run({ text: "hi", filename: "Morning greeting (v2)" });
    expect(result.workspaceUrl).toBe("workspace://ws-agent/audio/Morning%20greeting%20%28v2%29.mp3");
    expect(result.workspaceLink).toBe(
      "[Morning greeting (v2).mp3](workspace://ws-agent/audio/Morning%20greeting%20%28v2%29.mp3)",
    );
  });

  it("falls back to the default workspace when the agent has none", async () => {
    stubFetch();
    manager.getAgentWorkspaceIdSync.mockReturnValue(null);
    manager.ensureDefaultWorkspace.mockResolvedValue({ id: "ws-default" });
    ws.requireWorkspaceAccess.mockResolvedValue({
      workspace: { id: "ws-default", localPath: "/workspaces/default" },
    });
    const result = await run({ text: "hi" });
    expect(manager.ensureDefaultWorkspace).toHaveBeenCalled();
    expect(result.workspaceId).toBe("ws-default");
  });
});

describe("whether a result spoke (#748)", () => {
  // Speak back stops asking for the clip once audio_say has spoken in a run, so
  // the predicate has to read what the tool actually returns. A repeat call is
  // the model's to make and is spoken like any other: there is no guard here.
  async function call(tool: ReturnType<typeof createAudioSayTool>, text: string) {
    return (await tool.execute("audio-test", { text })) as Result;
  }

  it("is true for a clip, and every call speaks", async () => {
    const fetchMock = stubFetch();
    const tool = createAudioSayTool({ agentId: "main" });

    expect(isAudioSaySpokenResult(await call(tool, "Your meeting is at three."))).toBe(true);
    expect(isAudioSaySpokenResult(await call(tool, "Your meeting is at three."))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("is false for a failure and for no result at all", async () => {
    stubFetch(Buffer.from("nope"), { status: 500 });
    const tool = createAudioSayTool({ agentId: "main" });

    expect(isAudioSaySpokenResult(await call(tool, "Hello."))).toBe(false);
    expect(isAudioSaySpokenResult(await call(tool, "   "))).toBe(false);
    expect(isAudioSaySpokenResult(undefined)).toBe(false);
    expect(isAudioSaySpokenResult({ content: [{ type: "text", text: "not json" }] })).toBe(false);
  });
});

describe("the installation's voice models", () => {
  // audio_say runs only on a real voice provider, so the fixture's voice
  // provider is served under ElevenLabs' id: its rows, and its superseded ids,
  // are fake.
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureVoiceProviderAs("elevenlabs");
  });
  afterEach(() => {
    restore?.();
  });

  function withVoiceModels(voiceModels: Record<string, Record<string, string>>) {
    appConfig.current = { agents: { defaults: { voiceModels } } };
  }

  it("renders on the installation's speech and narration models when the agent has none", async () => {
    stubFetch();
    withVoiceModels({ speech: { elevenlabs: "am-speech-alt" }, narration: { elevenlabs: "am-speech-fast" } });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ model: "am-speech-alt" });
    expect(await run({ text: "hi", provider: "elevenlabs", model: "narration" })).toMatchObject({
      model: "am-speech-fast",
    });
  });

  it("renders an installation pick the catalogue superseded on its successor, for speech and narration", async () => {
    stubFetch();
    withVoiceModels({ speech: { elevenlabs: "am-speech-old" }, narration: { elevenlabs: "am-speech-old" } });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ model: "am-speech-alt" });
    expect(await run({ text: "hi", provider: "elevenlabs", model: "narration" })).toMatchObject({
      model: "am-speech-alt",
    });
  });

  it("renders the agent's own superseded pins on their successors, ahead of the installation's", async () => {
    stubFetch();
    withVoiceModels({ speech: { elevenlabs: "am-speech-fast" }, narration: { elevenlabs: "am-speech-story" } });
    config.getAgentVoiceConfig.mockReturnValue({
      ttsProvider: "elevenlabs",
      ttsModel: "am-speech-old",
      narrationModel: "am-speech-old",
    });
    expect(await run({ text: "hi" })).toMatchObject({ model: "am-speech-alt" });
    expect(await run({ text: "hi", model: "narration" })).toMatchObject({ model: "am-speech-alt" });
  });

  it("falls to the catalogue's default when the installation's pick is not offered", async () => {
    stubFetch();
    withVoiceModels({ speech: { elevenlabs: "am-speech-gone" } });
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ model: "am-speech-fast" });
  });
});

describe("one list for the providers it speaks on (routable model lists plan, phase 6)", () => {
  beforeEach(() => {
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai"]);
  });

  /** Stubs ElevenLabs HTTP and OpenAI Realtime: each fails when listed in `failing`. */
  function stubProviders(failing: Array<"openai" | "elevenlabs"> = []) {
    const fetchMock = vi.fn(async () =>
      failing.includes("elevenlabs")
        ? new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 429 })
        : new Response(Buffer.alloc(2048, 7), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    openaiRealtimeMock.mockImplementation(async () => {
      if (failing.includes("openai")) {
        throw new Error("OpenAI Realtime TTS failed: quota exceeded");
      }
      return Buffer.alloc(2048, 7);
    });
    return fetchMock;
  }

  it("follows the order the operator placed, and says nothing when the first row spoke", async () => {
    stubProviders();
    await placeKindRows({ "spoken-replies": ["elevenlabs", "openai"] });
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ provider: "elevenlabs" });
    expect(result.notice).toBeUndefined();
  });

  it("chooses the provider a spoken reply would: both read the one Spoken replies list", async () => {
    stubProviders();
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai"]);
    const { readSpeechOrder } = await import("../tts/tts.js");
    const replyFirst = () =>
      readSpeechOrder(
        {},
        {
          blockOf: (provider) =>
            provider.connection && !credentials.connectedVoiceProviders().includes(provider.connection)
              ? "not-connected"
              : undefined,
        },
      ).candidates[0];
    for (const order of [
      ["openai", "elevenlabs"],
      ["elevenlabs", "openai"],
    ]) {
      await placeKindRows({ "spoken-replies": order });
      expect(replyFirst()).toBe(order[0]);
      expect(await run({ text: "hi" })).toMatchObject({ provider: order[0] });
    }
  });

  it("speaks on the next row when the first fails, and says which failed and why", async () => {
    const fetchMock = stubProviders(["openai"]);
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ provider: "elevenlabs" });
    expect(String(result.notice)).toContain("Spoken on ElevenLabs, not on OpenAI (its request failed)");
    // The provider's own message is for the failure answer, never for a notice.
    expect(String(result.notice)).not.toContain("quota exceeded");
    expect(openaiRealtimeMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers with the first provider's own failure when every row fails", async () => {
    stubProviders(["openai", "elevenlabs"]);
    expect(await run({ text: "hi" })).toMatchObject({ error: "tts_failed", provider: "openai" });
  });

  it("never moves a provider the call names to another, even when it fails", async () => {
    const fetchMock = stubProviders(["elevenlabs"]);
    expect(await run({ text: "hi", provider: "elevenlabs" })).toMatchObject({ error: "tts_failed" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never moves an agent with a voice of its own: its provider speaks, or the clip is not made, with the reason", async () => {
    const fetchMock = stubProviders();
    config.getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai" });
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs"]);
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ error: "agent_voice_unavailable", provider: "openai", reason: "not-connected" });
    expect(String(result.message)).toContain("never moved to another provider");
    expect(fetchMock).not.toHaveBeenCalled();

    // Connected again, it speaks on its own provider though the list puts the other first, and a failure stays its own.
    credentials.connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai"]);
    await placeKindRows({ "spoken-replies": ["elevenlabs"] });
    expect(await run({ text: "hi" })).toMatchObject({ provider: "openai" });
    stubProviders(["openai"]);
    expect(await run({ text: "hi" })).toMatchObject({ error: "tts_failed", provider: "openai" });
  });

  it("keeps a voice or a model the call names on the first row: it belongs to one provider", async () => {
    const fetchMock = stubProviders(["openai"]);
    expect(await run({ text: "hi", voiceId: "nova" })).toMatchObject({ error: "tts_failed", provider: "openai" });
    expect(openaiRealtimeMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the list when no provider it renders on is left in it", async () => {
    stubProviders();
    // Moved to the Not routable list: never picked by itself.
    const { writeKindLists } = await import("../agents/routing/store.js");
    await writeKindLists("spoken-replies", { routable: [], notRoutable: ["openai", "elevenlabs"] });
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ error: "no_supported_provider" });
    expect(String(result.message)).toContain("Spoken replies list");
  });

  it("says so when the list's first row is a voice it does not render on, and a later one speaks", async () => {
    stubProviders();
    await placeKindRows({ "spoken-replies": ["microsoft"] });
    const result = await run({ text: "hi" });
    expect(result).toMatchObject({ provider: "openai" });
    expect(String(result.notice)).toContain("audio_say renders on OpenAI or ElevenLabs only");
  });
});
