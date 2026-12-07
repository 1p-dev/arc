/**
 * Spoken replies and "Other people's use" (T-1207): a voice whose account is off for other people never speaks in an
 * outside turn, and the next voice of the Spoken replies list that may does, naming the voice that spoke (Mai's ruling
 * 1, D-1206, 7 Dec 2026 11:50). The agent's own voice falls to the list too, for that refusal alone. An inside turn
 * is served as before.
 *
 * The seam is faked by turn: a provider in `othersOff` answers `not-for-others` exactly when the turn the seam is given
 * (joined with the run's scope, `effectiveTurnUseContext`) is outside, so a caller that drops the turn is judged an
 * unknown turn, outside, and an inside turn shows the difference.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildElevenLabsSpeechProvider } from "../../extensions/elevenlabs/speech-provider.ts";
import { buildMicrosoftSpeechProvider } from "../../extensions/microsoft/speech-provider.ts";
import { buildOpenAISpeechProvider } from "../../extensions/openai/speech-provider.ts";
import { fixtureModel } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import * as tts from "./tts.js";

vi.mock("../agents/pi-api-registry.js", () => ({ completeSimple: vi.fn() }));
vi.mock("../agents/model-auth.js", () => ({
  getApiKeyForModel: vi.fn(async () => ({ apiKey: "test-api-key", source: "test", mode: "api-key" })), // secret-scan-ok: inert fixture
  requireApiKey: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
  requireApiKeyUnlessAwsSdk: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
}));

const seam = vi.hoisted(() => ({
  /** Providers whose every account has "Other people's use" off. */
  othersOff: new Set<string>(),
  /** Providers not connected at all. */
  notConnected: new Set<string>(),
  /** The turn each key request was judged by, in order. */
  judged: [] as Array<{ provider: string; outside: boolean }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  const { effectiveTurnUseContext } = await import("../agents/turn-use-scope.js");
  const answer = (params: { provider: string; turnContext?: import("../agents/turn-use-scope.js").TurnContextInput }) => {
    const id = params.provider.trim().toLowerCase();
    const outside = effectiveTurnUseContext(params.turnContext).outside;
    seam.judged.push({ provider: id, outside });
    if (seam.notConnected.has(id)) {
      return { ok: false as const, provider: id, reason: "not-connected" as const };
    }
    if (outside && seam.othersOff.has(id)) {
      return {
        ok: false as const,
        provider: id,
        reason: "not-for-others" as const,
        profileId: `${id}:main`,
        refusal: "not_for_others" as const,
        message: `${id} (main) is not used for other people's work. Turn it on in its account window.`,
      };
    }
    return { ok: true as const, provider: id, profileId: `${id}:main` };
  };
  return {
    ...actual,
    providerAccessStatus: answer,
    resolveProviderAccess: async (params: Parameters<typeof answer>[0]) => {
      const status = answer(params);
      return status.ok
        ? { ...status, apiKey: `${status.provider}-connection-key` } // secret-scan-ok: inert fixture
        : status;
    },
  };
});

const agentVoices = vi.hoisted(() => ({
  byAgent: {} as Record<string, import("../voice/config.js").AgentVoiceConfig | null>,
}));
vi.mock("../voice/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voice/config.js")>()),
  getAgentVoiceConfig: (agentId: string) => agentVoices.byAgent[agentId] ?? null,
}));

const OUTSIDE: TurnUseContext = { outside: true, unattended: false };
const INSIDE: TurnUseContext = { outside: false, unattended: false };
const TEXT = "Hello there, friendly caller.";

const cfg: PlayerOneConfig = {
  agents: { defaults: { model: { primary: fixtureModel("api-mini").ref } } },
  messages: { tts: { auto: "always" } },
};
/** A hosted install: the free Microsoft voice is off. */
const hostedCfg: PlayerOneConfig = {
  ...cfg,
  messages: { tts: { auto: "always", microsoft: { enabled: false } } },
};

const microsoft = vi.fn(async () => ({
  audioBuffer: Buffer.from("x"),
  outputFormat: "mp3",
  fileExtension: ".mp3",
  voiceCompatible: false,
}));

const withFetch = async (run: (fetchMock: ReturnType<typeof vi.fn>) => Promise<void>) => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const prevPrefs = process.env.PLAYER_ONE_TTS_PREFS;
  process.env.PLAYER_ONE_TTS_PREFS = `/tmp/tts-turn-use-${Date.now()}-${Math.random()}.json`;
  try {
    await run(fetchMock);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.PLAYER_ONE_TTS_PREFS = prevPrefs;
  }
};

/** The URL each fetch went to: which provider's API spoke. */
const fetchedUrls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map((call) => String((call as unknown[])[0]));

describe("spoken replies in a turn from outside (T-1207)", () => {
  beforeEach(async () => {
    seam.othersOff.clear();
    seam.notConnected.clear();
    seam.judged.length = 0;
    agentVoices.byAgent = {};
    microsoft.mockClear();
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [
      { pluginId: "openai", provider: buildOpenAISpeechProvider(), source: "test" },
      {
        pluginId: "microsoft",
        provider: { ...buildMicrosoftSpeechProvider(), synthesize: microsoft as never },
        source: "test",
      },
      { pluginId: "elevenlabs", provider: buildElevenLabsSpeechProvider(), source: "test" },
    ];
    setActivePluginRegistry(registry, `tts-turn-use-${Math.random()}`);
    // mai's list: ElevenLabs, then the free Microsoft voice; OpenAI not connected.
    seam.notConnected.add("openai");
    await placeKindRows({ "spoken-replies": ["elevenlabs", "microsoft", "openai"] });
  });

  it("passes over a voice whose account is off for others, speaks on the next that may, and says which spoke", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, turnContext: OUTSIDE });
      expect(result).toMatchObject({ success: true, provider: "microsoft" });
      expect(result.notice).toContain("Spoken on Microsoft");
      expect(result.notice).toContain("ElevenLabs (its account is not used for other people's work)");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("serves an inside turn on the same voice, as before", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeech({ text: TEXT, cfg, turnContext: INSIDE });
      expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
      expect(result.notice).toBeUndefined();
      expect(fetchedUrls(fetchMock)[0]).toContain("elevenlabs");
      expect(microsoft).not.toHaveBeenCalled();
    });
  });

  it("sends text only when no voice may speak in the turn (a hosted install, the free voice off)", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async (fetchMock) => {
      const payload = await tts.maybeApplyTtsToPayload({
        payload: { text: TEXT },
        cfg: hostedCfg,
        kind: "final",
        turnContext: OUTSIDE,
      });
      expect(payload.mediaUrl).toBeUndefined();
      expect(payload.text).toBe(TEXT);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(microsoft).not.toHaveBeenCalled();
    });
  });

  it("speaks a dispatched reply by the turn it is given, inside and outside", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async () => {
      const inside = await tts.maybeApplyTtsToPayload({
        payload: { text: TEXT },
        cfg,
        kind: "final",
        turnContext: INSIDE,
      });
      expect(inside.mediaUrl).toBeDefined();
      expect(inside.ttsNotice).toBeUndefined();
      const outside = await tts.maybeApplyTtsToPayload({
        payload: { text: TEXT },
        cfg,
        kind: "final",
        turnContext: OUTSIDE,
      });
      expect(outside.mediaUrl).toBeDefined();
      expect(outside.ttsNotice).toContain("Spoken on Microsoft");
    });
  });

  it("judges every key a reply asks for by its turn, never as no turn", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async () => {
      await tts.textToSpeech({ text: TEXT, cfg, turnContext: INSIDE });
    });
    expect(seam.judged.length).toBeGreaterThan(0);
    expect(seam.judged.filter((entry) => entry.outside)).toEqual([]);
  });

  describe("an agent with a voice of its own", () => {
    beforeEach(() => {
      agentVoices.byAgent = { narrator: { ttsProvider: "elevenlabs" } };
    });

    it("falls to the next voice of the list when its own voice's account is off for others, and says so", async () => {
      seam.othersOff.add("elevenlabs");
      await withFetch(async (fetchMock) => {
        const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator", turnContext: OUTSIDE });
        expect(result).toMatchObject({ success: true, provider: "microsoft" });
        expect(result.notice).toContain("Spoken on Microsoft, not on this agent's own voice on ElevenLabs");
        expect(result.notice).toContain("elevenlabs (main) is not used for other people's work");
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    it("keeps its own voice in an inside turn", async () => {
      seam.othersOff.add("elevenlabs");
      await withFetch(async (fetchMock) => {
        const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator", turnContext: INSIDE });
        expect(result).toMatchObject({ success: true, provider: "elevenlabs" });
        expect(result.notice).toBeUndefined();
        expect(fetchedUrls(fetchMock)[0]).toContain("elevenlabs");
      });
    });

    it("goes unspoken, naming the switch, when no voice of the list may speak either", async () => {
      seam.othersOff.add("elevenlabs");
      await withFetch(async (fetchMock) => {
        const result = await tts.textToSpeech({
          text: TEXT,
          cfg: hostedCfg,
          agentId: "narrator",
          turnContext: OUTSIDE,
        });
        expect(result.success).toBe(false);
        expect(result.notSpokenNotice).toContain("own voice is on ElevenLabs");
        expect(result.notSpokenNotice).toContain("not used for other people's work");
        expect(result.notSpokenNotice).toContain("no other voice in the Spoken replies list may speak");
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    it("is never moved for any other refusal: a voice that cannot serve at all leaves the reply unspoken", async () => {
      seam.notConnected.add("elevenlabs");
      await withFetch(async (fetchMock) => {
        const result = await tts.textToSpeech({ text: TEXT, cfg, agentId: "narrator", turnContext: OUTSIDE });
        expect(result.success).toBe(false);
        expect(result.notSpokenNotice).toContain("never moved to another provider");
        expect(microsoft).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });
  });

  it("never moves Talk's chosen voice (disableFallback): refused, not swapped", async () => {
    seam.othersOff.add("elevenlabs");
    await withFetch(async (fetchMock) => {
      const result = await tts.synthesizeSpeech({
        text: TEXT,
        cfg,
        overrides: { provider: "elevenlabs" },
        disableFallback: true,
        turnContext: OUTSIDE,
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("not used for other people's work");
      expect(microsoft).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("speaks a caller's phone line on the next voice that can speak on a call and may", async () => {
    seam.othersOff.add("elevenlabs");
    seam.notConnected.delete("openai");
    await placeKindRows({ "spoken-replies": ["elevenlabs", "openai", "microsoft"] });
    await withFetch(async (fetchMock) => {
      const result = await tts.textToSpeechTelephony({ text: TEXT, cfg, turnContext: OUTSIDE });
      expect(result).toMatchObject({ success: true, provider: "openai" });
      expect(fetchedUrls(fetchMock).filter((url) => url.includes("elevenlabs"))).toEqual([]);
    });
  });
});
