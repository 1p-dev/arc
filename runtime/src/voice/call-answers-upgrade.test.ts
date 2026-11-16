/**
 * The upgrade that keeps every call's answer (voice routing plan, section 05): what a chained call listened and spoke
 * with before phase 3 is what it does after, written into the agent's own settings where the lists would now differ,
 * and what cannot be kept is said once. A second boot changes nothing.
 */
import { describe, expect, it } from "vitest";
import type { KindOrder } from "../agents/routing/kind-resolver.js";
import {
  callAnswersNotice,
  keepCallAnswers,
  type CallAnswersDeps,
  type CallAnswersRecord,
} from "./call-answers-upgrade.js";
import { callListeningPickKey } from "./call-listening-kind.js";
import type { AgentVoiceConfig } from "./config.js";

/** An order whose candidates are `keys`, first first, as the lists' builders answer it. */
const orderOf = (keys: readonly string[]): KindOrder =>
  ({
    candidates: keys.map((key) => ({ key, provider: key.split("/")[0], tier: 0 })),
    routable: [],
    notRoutable: [],
    passedOver: [],
  }) as unknown as KindOrder;

function world(params: {
  voices: Record<string, AgentVoiceConfig | null>;
  connected?: string[];
  liveCalls?: string[];
  speaking?: string[];
  listening?: string[];
  placedLiveCalls?: string[];
  placedListening?: string[];
  storeReadable?: boolean;
  cannotWrite?: string[];
}) {
  const voices = new Map(Object.entries(params.voices));
  const connected = params.connected ?? ["openai", "elevenlabs"];
  let listening = params.listening ?? connected.map((provider) => `${provider}/pick`);
  let record: CallAnswersRecord = { version: 1, pending: [] };
  const seeded: string[][] = [];
  const deps: CallAnswersDeps = {
    cfg: {},
    agentIds: () => [...voices.keys()],
    readVoice: (agentId) => voices.get(agentId) ?? null,
    writeVoice: (agentId, patch) => {
      if (params.cannotWrite?.includes(agentId)) {
        throw new Error("protected_system_agent");
      }
      voices.set(agentId, { ...voices.get(agentId), ...patch });
    },
    storeReadable: () => params.storeReadable ?? true,
    connected: () => connected,
    liveCallsOrder: () => orderOf(params.liveCalls ?? connected),
    speakingOrder: () => orderOf(params.speaking ?? connected),
    listeningOrder: () => orderOf(listening),
    placedLiveCalls: () => params.placedLiveCalls ?? [],
    placedListening: () => params.placedListening ?? [],
    writeListeningOrder: async (keys) => {
      seeded.push(keys);
      listening = keys;
    },
    readRecord: async () => record,
    writeRecord: async (next) => {
      record = next;
    },
  };
  return { deps, voices, seeded, record: () => record };
}

describe("the upgrade that keeps every call's answer", () => {
  it("keeps the provider an agent's calls listened on, which followed its voice, as its own", async () => {
    const { deps, voices, record } = world({
      voices: {
        pip: { ttsProvider: "elevenlabs", ttsVoiceId: "voice-isla" },
        own: { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" },
      },
    });
    await keepCallAnswers(deps);
    expect(voices.get("pip")).toMatchObject({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs" });
    // An agent that names its listening already keeps it untouched.
    expect(voices.get("own")).toEqual({ ttsProvider: "elevenlabs", sttProvider: "elevenlabs" });
    expect(callAnswersNotice(record())).toContain("pip (listens on calls with ElevenLabs)");
  });

  it("writes nothing for an agent whose answer is the same either way", async () => {
    const { deps, voices, record } = world({ voices: { main: null, mai: { ttsProvider: "openai" } } });
    await keepCallAnswers(deps);
    expect(voices.get("main")).toBeNull();
    expect(voices.get("mai")).toEqual({ ttsProvider: "openai" });
    expect(callAnswersNotice(record())).toBeUndefined();
  });

  it("seeds Listening on calls from a hand-placed Live calls order, so calls still listen where they did", async () => {
    const { deps, voices, seeded } = world({
      voices: { main: null },
      liveCalls: ["elevenlabs", "openai"],
      speaking: ["elevenlabs", "openai"],
      placedLiveCalls: ["elevenlabs", "openai"],
    });
    const done = await keepCallAnswers(deps);
    const elevenlabs = callListeningPickKey({}, "elevenlabs");
    expect(seeded[0]?.[0]).toBe(elevenlabs);
    // With the seed, the agent's calls listen where they did, so nothing is written into it.
    expect(voices.get("main")).toBeNull();
    expect(done.pending.join(" ")).toContain("takes the order you gave Live calls");
  });

  it("says a speaking change for agents with no voice cannot be kept, and writes them no voice", async () => {
    const { deps, voices, record } = world({
      voices: { main: null },
      liveCalls: ["elevenlabs", "openai"],
      speaking: ["openai", "elevenlabs"],
      listening: ["elevenlabs/pick", "openai/pick"],
    });
    await keepCallAnswers(deps);
    expect(voices.get("main")).toBeNull();
    expect(callAnswersNotice(record())).toContain("now speak on OpenAI");
  });

  it("writes no speech provider for a voice of listening settings alone, which would move its replies, and says so", async () => {
    const { deps, voices, record } = world({
      voices: { scout: { sttModel: "a-model-no-one-lists" } },
      connected: ["openai"],
      // OpenAI is kept out of live calls, so the speaking order has no row that can serve.
      speaking: [],
    });
    await keepCallAnswers(deps);
    expect(voices.get("scout")?.ttsProvider).toBeUndefined();
    expect(callAnswersNotice(record())).toContain("scout (nothing that can serve, not OpenAI)");
  });

  it("leaves a Listening on calls order the operator already placed", async () => {
    const { deps, seeded } = world({
      voices: {},
      placedLiveCalls: ["elevenlabs", "openai"],
      placedListening: ["openai/pick"],
    });
    await keepCallAnswers(deps);
    expect(seeded).toEqual([]);
  });

  it("keeps going past an agent whose settings cannot be written, and names it", async () => {
    const { deps, voices, record } = world({
      voices: { system: { ttsProvider: "elevenlabs" }, pip: { ttsProvider: "elevenlabs" } },
      cannotWrite: ["system"],
    });
    await keepCallAnswers(deps);
    expect(voices.get("pip")).toMatchObject({ sttProvider: "elevenlabs" });
    expect(callAnswersNotice(record())).toContain("system (protected_system_agent)");
  });

  it("records nothing when the routing store cannot be read, so the next boot tries again", async () => {
    const { deps, record } = world({ voices: { pip: { ttsProvider: "elevenlabs" } }, storeReadable: false });
    await expect(keepCallAnswers(deps)).rejects.toThrow("routing store");
    expect(record().done).toBeUndefined();
  });

  it("runs once: a second boot changes nothing", async () => {
    const { deps, voices } = world({ voices: { pip: { ttsProvider: "elevenlabs" } } });
    await keepCallAnswers(deps);
    voices.set("pip", { ttsProvider: "elevenlabs" });
    await keepCallAnswers(deps);
    expect(voices.get("pip")).toEqual({ ttsProvider: "elevenlabs" });
  });
});
