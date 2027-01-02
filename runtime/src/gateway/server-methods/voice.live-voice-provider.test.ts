/**
 * Which provider a live call starts on (routable model lists plan, phase 7,
 * the bound kinds). An agent with no voice of its own calls on the first
 * provider of the Live voice list that can serve, read once here before the
 * call starts; an agent with a voice of its own is never moved; a provider that
 * cannot serve fails the start with its reason; and nothing else reads the list,
 * so nothing switches provider during a call.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeKindLists } from "../../agents/routing/store.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { HOUSE_SPEECH_VOICES } from "../../canon/voice-speech-models.js";
import { curatedDefaultFor, curatedProviderIds } from "../../catalog/curated-models.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";

const {
  getAgentVoiceConfig,
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  startVoiceSession,
  assignInitialSessionProject,
  setAgentVoiceConfig,
  voiceLines,
  calls,
  tunnelCapabilities,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  startVoiceSession: vi.fn(),
  assignInitialSessionProject: vi.fn(),
  setAgentVoiceConfig: vi.fn((_agentId: string, patch: Record<string, unknown>) => patch),
  // The voice subsystem's info lines, with their fields.
  voiceLines: [] as Array<{ message: string; meta?: Record<string, unknown> }>,
  // The call a reconnect finds in the registry, when a case is a reconnect.
  calls: { existing: undefined as undefined | { transport: string; ttsProvider: string; sttProvider: string } },
  // The capabilities the connected voice-bot announced.
  tunnelCapabilities: new Set<string>(),
}));

vi.mock("../../sessions/session-project-change.js", () => ({ assignInitialSessionProject }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "voice"
        ? {
            ...logger,
            info: (message: string, meta?: Record<string, unknown>) => voiceLines.push({ message, meta }),
          }
        : logger;
    },
  };
});

vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession: vi.fn(async () => undefined) }));
vi.mock("../../voice/sessions.js", () => ({
  buildVoiceSessionKey: (agentId: string, callId: string) => `agent:${agentId}:voice:${callId}`,
  armVoiceSessionPreparationLease: vi.fn(),
  browserVoiceSession: (record: Record<string, unknown>) => record,
  endVoiceSession: vi.fn(),
  getVoiceSession: () => calls.existing,
  primeVoiceCall: vi.fn(async () => ({ runId: "prime" })),
  recordVoiceCallEnded: vi.fn(),
  startVoiceSession,
}));
vi.mock("../../voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/connection.js")>()),
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  resolveVoiceConnection: vi.fn(),
  voiceConnectionStatuses: vi.fn(() => []),
}));
vi.mock("../../voice/provider-voices.js", () => ({ listProviderVoices: vi.fn() }));
vi.mock("../../voice/config.js", () => ({
  getAgentVoiceConfig,
  setAgentVoiceConfig,
  getVoiceBotUrl: () => "ws://voice.test/tunnel",
  getVoiceBotPublicUrl: () => "https://voice.example",
  hasVoiceBotUrl: () => true,
}));
vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode: vi.fn(),
  setSpeakBackMode: vi.fn(),
  SPEAK_BACK_MODE: "speak-back",
}));
vi.mock("../../voice/tunnel-runtime.js", () => ({
  getVoiceTunnelClient: () => ({
    getGatewayId: () => "gateway-test",
    supportsCapability: (capability: string) => tunnelCapabilities.has(capability),
    isConnected: () => true,
    status: () => ({ configured: true, connected: true }),
    ping: async () => 3,
  }),
}));

const { voiceHandlers } = await import("./voice.js");

type Outcome = { ok: boolean; error?: { code?: string; message?: string } };

async function start(extra: Record<string, unknown> = {}): Promise<Outcome> {
  let outcome: Outcome = { ok: false };
  await voiceHandlers["voice.session.start"]({
    params: { agentId: "main", sessionKey: "agent:main:aa:live-voice", ...extra },
    respond(success: boolean, _payload?: unknown, failure?: Outcome["error"]) {
      outcome = { ok: success, error: failure };
    },
  } as never);
  return outcome;
}

const startedOn = () => startVoiceSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;

/**
 * A call placed both ways (voice routing phase 3): Speech's order for its speaking, Live calls for a call's own
 * switches (a placed row is always used), and each provider's pick row on Listening on calls for its listening.
 */
const callRows = (providers: string[]) => ({
  "spoken-replies": providers,
  "live-voice": providers,
  "call-listening": providers.map((provider) => `${provider}/${curatedDefaultFor(provider, "realtime-transcription")}`),
});

/** The provider the catalogue lists first, which the default order picks when nothing is placed. */
const catalogueFirst = (providers: string[]) => {
  const ids = curatedProviderIds();
  return providers.toSorted((a, b) => ids.indexOf(a) - ids.indexOf(b))[0];
};

beforeEach(async () => {
  calls.existing = undefined;
  getAgentVoiceConfig.mockReset().mockReturnValue(undefined);
  connectedVoiceProviders.mockReset().mockReturnValue(["elevenlabs", "openai"]);
  resolveVoiceCallConnections.mockReset().mockResolvedValue({});
  startVoiceSession.mockReset().mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    sessionKey: "agent:main:aa:live-voice",
    callId: "call-1",
  }));
  assignInitialSessionProject.mockReset().mockResolvedValue({});
  setAgentVoiceConfig.mockClear();
  voiceLines.length = 0;
  await placeKindRows({});
});

describe("the project a call's chat is filed in (Frank, 2026-11-16)", () => {
  it("files a new call's chat in the project it was started from", async () => {
    expect((await start({ projectId: "generation-one" })).ok).toBe(true);
    expect(assignInitialSessionProject).toHaveBeenCalledWith("agent:main:aa:live-voice", "generation-one");
  });

  it("leaves a call with no project, and a reconnect, where they are", async () => {
    expect((await start()).ok).toBe(true);
    expect(assignInitialSessionProject).not.toHaveBeenCalled();
    calls.existing = { transport: "pipecat", ttsProvider: "elevenlabs", sttProvider: "elevenlabs" };
    expect((await start({ projectId: "generation-one" })).ok).toBe(true);
    expect(assignInitialSessionProject).not.toHaveBeenCalled();
  });

  it("starts the call when the chat cannot be filed, as for a chat that has started in another project", async () => {
    assignInitialSessionProject.mockRejectedValue(new Error("session_already_started_use_set_project"));
    expect((await start({ projectId: "generation-one" })).ok).toBe(true);
    expect(startVoiceSession).toHaveBeenCalled();
  });
});

describe("a call for an agent with no voice of its own", () => {
  it("starts on the first provider of the default order when two are connected and nothing is stored, where it was refused", async () => {
    const outcome = await start();
    expect(outcome.ok).toBe(true);
    const expected = catalogueFirst(["elevenlabs", "openai"]);
    expect(startedOn()).toMatchObject({ ttsProvider: expected, sttProvider: expected });
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(
      expect.objectContaining({ sttProvider: expected, ttsProvider: expected }),
    );
  });

  it("starts on the provider the operator placed first", async () => {
    await placeKindRows(callRows(["elevenlabs"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs" });
    await placeKindRows(callRows(["openai"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai", sttProvider: "openai" });
  });

  // mai roll 95: Speech's first call row was ElevenLabs, a call took it with no voice, and the voice service refused it.
  it("speaks on ElevenLabs first in Speech with its house voice when nothing names one, so the call can start", async () => {
    await placeKindRows({ "spoken-replies": ["elevenlabs", "openai"] });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs", ttsVoiceId: HOUSE_SPEECH_VOICES.elevenlabs });
  });

  it("listens from Listening on calls and speaks from Speech, each in its own order", async () => {
    await placeKindRows({
      "spoken-replies": ["elevenlabs"],
      "call-listening": [`openai/${curatedDefaultFor("openai", "realtime-transcription")}`],
    });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs", sttProvider: "openai" });
  });

  it("takes the next row when the first cannot serve, and a lone connected provider as before", async () => {
    await placeKindRows(callRows(["elevenlabs", "openai"]));
    connectedVoiceProviders.mockReturnValue(["openai"]);
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai" });
  });

  it("fails the start with the first provider's own reason when none can serve, and registers no call", async () => {
    await placeKindRows(callRows(["elevenlabs", "openai"]));
    connectedVoiceProviders.mockReturnValue([]);
    const { VoiceConnectionError } = await import("../../voice/connection.js");
    resolveVoiceCallConnections.mockRejectedValue(
      new VoiceConnectionError(
        "elevenlabs",
        "not-connected",
        "ElevenLabs is not connected. Connect it on the Accounts page.",
      ),
    );
    const outcome = await start();
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("voice_session_start_refused");
    expect(outcome.error?.message).toContain("ElevenLabs is not connected");
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(expect.objectContaining({ ttsProvider: "elevenlabs" }));
    expect(startVoiceSession).not.toHaveBeenCalled();
  });
});

// Frank, 2026-11-16: xAI as a call voice. A call on it listens and speaks on xAI's live models, on its connection.
describe("a call on xAI", () => {
  const speaks = () => curatedDefaultFor("xai", "speech");
  const listens = () => curatedDefaultFor("xai", "realtime-transcription");

  it("starts on xAI both ways, with its live models, when the operator placed it first and it is connected", async () => {
    connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai", "xai"]);
    await placeKindRows(callRows(["xai", "openai"]));
    expect((await start()).ok).toBe(true);
    expect(speaks()).toBeTruthy();
    expect(listens()).toBeTruthy();
    expect(startedOn()).toMatchObject({
      ttsProvider: "xai",
      sttProvider: "xai",
      ttsModel: speaks(),
      sttModel: listens(),
    });
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(
      expect.objectContaining({ sttProvider: "xai", ttsProvider: "xai" }),
    );
  });

  it("never starts a call by itself: with nothing placed, a call starts where it did before xAI was a call voice", async () => {
    connectedVoiceProviders.mockReturnValue(["xai", "elevenlabs"]);
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs" });
  });

  it("is no guess for an agent whose voice names no provider: the one other connected provider still is", async () => {
    connectedVoiceProviders.mockReturnValue(["openai", "xai"]);
    getAgentVoiceConfig.mockReturnValue({ sttModel: "a-transcription-model-no-one-lists" });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai" });
  });

  it("is passed over for the next row while it is not connected", async () => {
    await placeKindRows(callRows(["xai", "openai"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai", sttProvider: "openai" });
  });

  it("speaks an agent's own xAI voice, and places a stored xAI voice that names no provider on xAI", async () => {
    connectedVoiceProviders.mockReturnValue(["elevenlabs", "openai", "xai"]);
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "xai", ttsVoiceId: "rex" });
    expect((await start()).ok).toBe(true);
    // Listening no longer follows speaking: with no "listens with" of its own, Listening on calls decides it.
    expect(startedOn()).toMatchObject({
      ttsProvider: "xai",
      sttProvider: catalogueFirst(["elevenlabs", "openai"]),
      ttsVoiceId: "rex",
    });
    // Only xAI's speech row lists the voice, so the catalogue says whose it is.
    getAgentVoiceConfig.mockReturnValue({ ttsVoiceId: "eve" });
    await placeKindRows(callRows(["openai", "elevenlabs"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "xai", ttsVoiceId: "eve" });
  });
});

describe("an agent with a voice of its own", () => {
  it("is never moved by the list: its provider is used from either list, whatever is placed first", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai", sttProvider: "openai" });
    await writeKindLists("live-voice", { routable: ["elevenlabs"], notRoutable: ["openai"] });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai", sttProvider: "openai" });
  });

  it("fails the start with its provider's reason when that provider cannot serve, and does not take another", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai", sttProvider: "openai" });
    connectedVoiceProviders.mockReturnValue(["elevenlabs"]);
    resolveVoiceCallConnections.mockRejectedValue(
      new Error("OpenAI is not connected. Connect it on the Accounts page."),
    );
    await placeKindRows(callRows(["elevenlabs"]));
    const outcome = await start();
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.message).toContain("OpenAI is not connected");
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(expect.objectContaining({ ttsProvider: "openai" }));
    expect(startVoiceSession).not.toHaveBeenCalled();
  });
});

describe("an agent whose voice is set but names no provider", () => {
  it("is not moved to the list's first provider: a stored voice the catalogue can place stays on its provider", async () => {
    // A voice id no fixed voice list names is an ElevenLabs voice: the agent's own voice, whatever the list puts first.
    getAgentVoiceConfig.mockReturnValue({ ttsVoiceId: "a-voice-no-fixed-list-names", ttsInstructions: "warm" });
    await placeKindRows(callRows(["openai", "elevenlabs"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs" });
  });

  it("speaks from the list when only its listening is set: a listening setting alone is no voice (voice routing phase 3)", async () => {
    getAgentVoiceConfig.mockReturnValue({ sttModel: "a-transcription-model-no-one-lists" });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: catalogueFirst(["elevenlabs", "openai"]) });
  });
});

// Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice.
describe("the account a call runs on", () => {
  const automatic = { kind: "live-voice", automatic: true, onPurpose: false };
  const onPurpose = { kind: "live-voice", automatic: false, onPurpose: true };

  it("is chosen for live calls by itself when the list chose the provider, so a key kept out of them never serves", async () => {
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttUse: automatic, ttsUse: automatic }),
    );
  });

  it("is chosen on purpose for an agent's own voice and a reconnect, and as an allowed row for a row the operator allowed", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai", sttProvider: "openai" });
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttUse: onPurpose, ttsUse: onPurpose }),
    );

    getAgentVoiceConfig.mockReturnValue(undefined);
    calls.existing = { transport: "pipecat", ttsProvider: "openai", sttProvider: "openai" };
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttUse: onPurpose, ttsUse: onPurpose }),
    );

    calls.existing = undefined;
    // A placed row is also allowed ("always"): the list's own choice, whose kept-out key serves only if it cannot bill
    // (Frank, 2026-11-16: allowing a model is not the yes for an account that bills).
    await placeKindRows(callRows(["openai"]));
    expect((await start()).ok).toBe(true);
    const allowedRow = { kind: "live-voice", automatic: true, onPurpose: false, allowed: true };
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ ttsProvider: "openai", sttUse: allowedRow, ttsUse: allowedRow }),
    );
  });
});

describe("no failover during a call", () => {
  it("keeps a reconnect on the providers its call started on, whatever the list says now", async () => {
    calls.existing = { transport: "pipecat", ttsProvider: "openai", sttProvider: "openai" };
    await placeKindRows(callRows(["elevenlabs", "openai"]));
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai", sttProvider: "openai" });
  });

  it("is held by the list being read in one place before the start: no part of the call path reads it", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const readers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") {
            walk(full);
          }
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.includes(".test-")) {
          if (/live-voice-kind/.test(fs.readFileSync(full, "utf8"))) {
            readers.push(path.relative(src, full).split(path.sep).join("/"));
          }
        }
      }
    };
    walk(src);
    // The voice resolver chooses (voice/resolver/, which voice.session.start asks); the call's lists take its switches
    // and its xAI rule; the Voice Models page's answer draws it; the upgrade that keeps every answer reads its order
    // once; the tunnel, the sessions, the voice-bot's path and the reconnect never read it.
    expect(readers.toSorted()).toEqual([
      "gateway/call-answers-notice.ts",
      "gateway/server-methods/model-purposes.ts",
      "voice/call-answers-upgrade.ts",
      "voice/call-listening-kind.ts",
      "voice/call-speaking-order.ts",
      "voice/resolver/call-providers.ts",
      "voice/resolver/call.ts",
    ]);
  });
});

// Frank, 2026-11-16: the gateway line named neither the providers a call chose nor why; only the voice-bot's did.
describe("the call-start line", () => {
  const routeLine = () => voiceLines.find((line) => line.meta?.evt === "voice-call-route");

  it("names the providers, models and voice a call took, and that the agent's own voice chose them", async () => {
    getAgentVoiceConfig.mockReturnValue({
      ttsProvider: "elevenlabs",
      ttsVoiceId: "voice-isla",
      sttProvider: "elevenlabs",
    });
    expect((await start()).ok).toBe(true);
    const line = routeLine();
    expect(line?.meta).toMatchObject({
      agentId: "main",
      sessionKey: "agent:main:aa:live-voice",
      stt: { provider: "elevenlabs", decidedBy: "agent" },
      tts: { provider: "elevenlabs", voice: "voice-isla", decidedBy: "agent" },
    });
    expect((line?.meta?.tts as { model?: string } | undefined)?.model).toBeTruthy();
    expect(line?.message).toContain("tts_by=agent");
    expect(line?.message).toContain("voice=voice-isla");
  });

  it("says the lists chose them for an agent with no voice of its own, and the request when it names one", async () => {
    await placeKindRows(callRows(["openai"]));
    expect((await start()).ok).toBe(true);
    expect(routeLine()?.meta).toMatchObject({
      stt: { provider: "openai", decidedBy: "list" },
      tts: { provider: "openai", voice: "alloy", decidedBy: "list" },
    });

    voiceLines.length = 0;
    expect((await start({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs", ttsVoiceId: "voice-x" })).ok).toBe(
      true,
    );
    expect(routeLine()?.meta).toMatchObject({
      stt: { decidedBy: "request" },
      tts: { provider: "elevenlabs", decidedBy: "request" },
    });
  });

  // A refused call has to be traceable to an account, so the line names the one each direction runs on.
  it("names the account each direction runs on, never its key", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "xai", sttProvider: "xai", ttsVoiceId: "eve" });
    resolveVoiceCallConnections.mockResolvedValue({
      stt: { provider: "xai", apiKey: "xai-secret-stt", profileId: "xai:api-key" }, // secret-scan-ok: a test value
      tts: { provider: "xai", apiKey: "xai-secret-tts", profileId: "xai:voice" }, // secret-scan-ok: a test value
    });
    expect((await start()).ok).toBe(true);
    const line = routeLine();
    expect(line?.message).toContain("stt_account=xai:api-key");
    expect(line?.message).toContain("tts_account=xai:voice");
    expect(line?.meta).toMatchObject({ stt: { account: "xai:api-key" }, tts: { account: "xai:voice" } });
    expect(JSON.stringify(line)).not.toContain("xai-secret");
  });

  it("says no account when no connection was resolved for a direction", async () => {
    expect((await start()).ok).toBe(true);
    const line = routeLine();
    expect(line?.message).toContain("stt_account=none");
    expect(line?.message).toContain("tts_account=none");
    expect(line?.meta).toMatchObject({ stt: { account: null }, tts: { account: null } });
  });

  // Frank, 2026-11-16: after a reconnect mid-reply the agent says the rest out loud, through a voice-bot that can.
  it("marks the call for the voice-bot's own resume only when the voice-bot announces it", async () => {
    expect((await start()).ok).toBe(true);
    expect(startedOn().voiceResume).toBeUndefined();
    tunnelCapabilities.add("voice-resume-v1");
    try {
      expect((await start()).ok).toBe(true);
      expect(startedOn().voiceResume).toBe(true);
    } finally {
      tunnelCapabilities.clear();
    }
  });

  it("logs once per start", async () => {
    expect((await start()).ok).toBe(true);
    expect(voiceLines.filter((line) => line.meta?.evt === "voice-call-route")).toHaveLength(1);
  });
});

describe("following the voice lists", () => {
  type Reply = { ok: boolean; payload?: Record<string, unknown> };
  async function method(
    name: "voice.config.get" | "voice.config.set",
    params: Record<string, unknown>,
  ): Promise<Reply> {
    let reply: Reply = { ok: false };
    await voiceHandlers[name]({
      params,
      respond(success: boolean, payload?: Record<string, unknown>) {
        reply = { ok: success, payload };
      },
    } as never);
    return reply;
  }

  it("voice.config.get says whether the agent has a voice of its own", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs" });
    expect((await method("voice.config.get", { agentId: "main" })).payload).toMatchObject({ ownVoice: true });
    getAgentVoiceConfig.mockReturnValue({ ttsSpeed: 1.2 });
    expect((await method("voice.config.get", { agentId: "main" })).payload).toMatchObject({ ownVoice: false });
  });

  it("voice.config.set with followLists removes the agent's own voice and writes no patch", async () => {
    const { AGENT_OWN_VOICE_FIELDS } = await import("../../voice/own-voice.js");
    const reply = await method("voice.config.set", {
      agentId: "main",
      followLists: true,
      config: { ttsProvider: "x" },
    });
    expect(reply.ok).toBe(true);
    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", {}, expect.any(String), {
      remove: AGENT_OWN_VOICE_FIELDS,
    });
    expect(reply.payload).toMatchObject({ ownVoice: false });
  });
});

// 2026-11-17: Realtime with, on the agent's voice page, names the provider and voice its realtime calls run on.
describe("an agent's Realtime with", () => {
  type Reply = { ok: boolean; payload?: Record<string, unknown> };
  async function method(name: "voice.config.get" | "voice.config.set", params: Record<string, unknown>) {
    let reply: Reply = { ok: false };
    await voiceHandlers[name]({
      params,
      respond(success: boolean, payload?: Record<string, unknown>) {
        reply = { ok: success, payload };
      },
    } as never);
    return reply;
  }

  it("is Default again when set to null: its provider and voice go", async () => {
    getAgentVoiceConfig.mockReturnValue({ realtimeProvider: "xai", realtimeVoice: "rex" });
    await method("voice.config.set", { agentId: "main", config: { realtimeProvider: null, realtimeVoice: null } });
    expect(setAgentVoiceConfig).toHaveBeenLastCalledWith(
      "main",
      { realtimeProvider: null, realtimeVoice: null },
      expect.any(String),
      { remove: ["realtimeProvider", "realtimeVoice"] },
    );
  });

  it("drops the voice another provider left when it names a new provider with no voice", async () => {
    getAgentVoiceConfig.mockReturnValue({ realtimeProvider: "openai", realtimeVoice: "cedar" });
    await method("voice.config.set", { agentId: "main", config: { realtimeProvider: "xai" } });
    expect(setAgentVoiceConfig).toHaveBeenLastCalledWith("main", { realtimeProvider: "xai" }, expect.any(String), {
      remove: ["realtimeVoice"],
    });
  });

  it("answers, when asked, the providers it can name now, each with its realtime model and voices", async () => {
    const reply = await method("voice.config.get", { agentId: "main", realtimeWith: true });
    const options = reply.payload?.realtimeWith as Array<{ provider: string; voices: string[]; defaultVoice: string }>;
    // A voice service that does not announce xAI's realtime calls: OpenAI's row alone.
    expect(options.map((option) => option.provider)).toEqual(["openai"]);
    expect(options[0]?.voices).toContain(options[0]?.defaultVoice);
    expect((await method("voice.config.get", { agentId: "main" })).payload).not.toHaveProperty("realtimeWith");
  });
});

describe("voice.config.get forwards callerRunId for live-run turn resolution (T-1207)", () => {
  afterEach(() => {
    resetRunTurnOriginsForTest();
  });

  it("judges an operator dashboard chat with no stored row origin as inside via its held live run", async () => {
    const dashboardSession = "agent:main:main";
    const runId = "run-dashboard-op-voice-config";
    holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, dashboardSession, {
      unattended: false,
      outside: false,
    });
    connectedVoiceProviders.mockClear();
    let reply: { ok: boolean; payload?: Record<string, unknown> } = { ok: false };
    await voiceHandlers["voice.config.get"]({
      params: {
        agentId: "main",
        realtimeWith: true,
        callerSessionKey: dashboardSession,
        callerRunId: runId,
      },
      client: {
        connId: "loopback",
        connect: { scopes: ["operator.admin", "operator.read", "operator.write"] },
      },
      respond(success: boolean, payload?: Record<string, unknown>) {
        reply = { ok: success, payload };
      },
    } as never);
    expect(reply.ok).toBe(true);
    expect(connectedVoiceProviders).toHaveBeenCalledWith({
      turnContext: { unattended: false, outside: false },
    });
  });
});
