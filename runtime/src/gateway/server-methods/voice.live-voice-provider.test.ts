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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeKindLists } from "../../agents/routing/store.js";
import { curatedProviderIds } from "../../catalog/curated-models.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";

const {
  getAgentVoiceConfig,
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  startVoiceSession,
  assignInitialSessionProject,
  calls,
} = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  connectedVoiceProviders: vi.fn(),
  resolveVoiceCallConnections: vi.fn(),
  startVoiceSession: vi.fn(),
  assignInitialSessionProject: vi.fn(),
  // The call a reconnect finds in the registry, when a case is a reconnect.
  calls: { existing: undefined as undefined | { ttsProvider: string; sttProvider: string } },
}));

vi.mock("../../sessions/session-project-change.js", () => ({ assignInitialSessionProject }));

vi.mock("../system-entry.js", () => ({ appendSystemEntry: vi.fn() }));
vi.mock("../../voice/realtime-mode.js", () => ({ resolveRealtimeVoiceSession: vi.fn(async () => undefined) }));
vi.mock("../../voice/sessions.js", () => ({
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
  setAgentVoiceConfig: vi.fn(),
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
    supportsCapability: () => false,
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
    calls.existing = { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" };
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
    await placeKindRows({ "live-voice": ["elevenlabs"] });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs" });
    await placeKindRows({ "live-voice": ["openai"] });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai", sttProvider: "openai" });
  });

  it("takes the next row when the first cannot serve, and a lone connected provider as before", async () => {
    await placeKindRows({ "live-voice": ["elevenlabs", "openai"] });
    connectedVoiceProviders.mockReturnValue(["openai"]);
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "openai" });
  });

  it("fails the start with the first provider's own reason when none can serve, and registers no call", async () => {
    await placeKindRows({ "live-voice": ["elevenlabs", "openai"] });
    connectedVoiceProviders.mockReturnValue([]);
    resolveVoiceCallConnections.mockRejectedValue(
      new Error("ElevenLabs is not connected. Connect it on the Accounts page."),
    );
    const outcome = await start();
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("voice_session_start_error");
    expect(outcome.error?.message).toContain("ElevenLabs is not connected");
    expect(resolveVoiceCallConnections).toHaveBeenCalledWith(expect.objectContaining({ ttsProvider: "elevenlabs" }));
    expect(startVoiceSession).not.toHaveBeenCalled();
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
    await placeKindRows({ "live-voice": ["elevenlabs"] });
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
    await placeKindRows({ "live-voice": ["openai", "elevenlabs"] });
    expect((await start()).ok).toBe(true);
    expect(startedOn()).toMatchObject({ ttsProvider: "elevenlabs" });
  });

  it("is not moved either when nothing tells its provider: it is unresolved, as it was with two providers connected", async () => {
    getAgentVoiceConfig.mockReturnValue({ sttModel: "a-transcription-model-no-one-lists" });
    const outcome = await start();
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.message).toMatch(/Voice provider setup is incomplete/);
    expect(startVoiceSession).not.toHaveBeenCalled();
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

  it("is chosen on purpose for an agent's own voice, a reconnect and a row the operator allowed", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "openai", sttProvider: "openai" });
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttUse: onPurpose, ttsUse: onPurpose }),
    );

    getAgentVoiceConfig.mockReturnValue(undefined);
    calls.existing = { ttsProvider: "openai", sttProvider: "openai" };
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ sttUse: onPurpose, ttsUse: onPurpose }),
    );

    calls.existing = undefined;
    // A placed row is also allowed ("always"): used by itself whatever its account's place.
    await placeKindRows({ "live-voice": ["openai"] });
    expect((await start()).ok).toBe(true);
    expect(resolveVoiceCallConnections).toHaveBeenLastCalledWith(
      expect.objectContaining({ ttsProvider: "openai", sttUse: onPurpose, ttsUse: onPurpose }),
    );
  });
});

describe("no failover during a call", () => {
  it("keeps a reconnect on the providers its call started on, whatever the list says now", async () => {
    calls.existing = { ttsProvider: "openai", sttProvider: "openai" };
    await placeKindRows({ "live-voice": ["elevenlabs", "openai"] });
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
    // The start (voice.session.start) chooses; the Voice Models page's answer draws the same order; the tunnel, the
    // sessions, the voice-bot's path and the reconnect never read it.
    expect(readers.toSorted()).toEqual(["gateway/server-methods/model-purposes.ts", "gateway/server-methods/voice.ts"]);
  });
});
