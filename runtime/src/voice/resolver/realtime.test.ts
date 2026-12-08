/**
 * The call mode (voice routing phase 3): realtime or chained, the agent's own (`callMode`, else an older file's Fast
 * voice switch), else the installation's (`agents.defaults.callMode`, chained unset); a realtime call runs on the
 * Realtime list's first row that can serve, and runs chained when none can.
 */
import { describe, expect, it, vi } from "vitest";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { VOICE_TUNNEL_CAPABILITY_REALTIME_XAI } from "../../canon/voice-speech-models.js";
import { agentCallMode, callModeOf, realtimeCallChoice, realtimeVoiceFor, realtimeWithOptions } from "./realtime.js";

// The Realtime list as realtime-kind.ts builds it, for the tests that do not hand in an order: OpenAI's pick leads, and
// xAI's joins only on a voice service that runs it, for a call that brings it up (`ownProvider`), as it starts below
// the line.
vi.mock("../realtime-kind.js", async () => {
  const { realtimeCallProviders } = await import("../../canon/voice-speech-models.js");
  return {
    realtimeKindOrder: (deps: {
      connected: readonly string[];
      ownProvider?: string;
      supports?: (capability: string) => boolean;
    }) =>
      ({
        routable: [],
        notRoutable: [],
        off: [],
        customised: false,
        candidates: [
          ...(deps.connected.includes("openai") ? [{ key: "openai/gpt-realtime-x", provider: "openai" }] : []),
          ...(deps.ownProvider === "xai" &&
          deps.connected.includes("xai") &&
          realtimeCallProviders(deps.supports).includes("xai")
            ? [{ key: "xai/grok-voice-think-fast-2.0", provider: "xai" }]
            : []),
        ],
        passedOver: [],
      }) as unknown as KindOrder,
  };
});

const runsXai = (capability: string) => capability === VOICE_TUNNEL_CAPABILITY_REALTIME_XAI;

const order =
  (keys: string[]) =>
  (_connected: readonly string[]): KindOrder =>
    ({
      routable: [],
      notRoutable: [],
      off: [],
      customised: false,
      candidates: keys.map((key) => ({ key, provider: key.split("/")[0] })),
      passedOver: [],
    }) as unknown as KindOrder;

describe("the call mode", () => {
  it("is the agent's own, its older Fast voice switch read as realtime, else none", () => {
    expect(agentCallMode({ callMode: "chained", realtimeMode: true })).toBe("chained");
    expect(agentCallMode({ callMode: "realtime" })).toBe("realtime");
    expect(agentCallMode({ realtimeMode: true })).toBe("realtime");
    expect(agentCallMode({ realtimeMode: false })).toBeUndefined();
    expect(agentCallMode(null)).toBeUndefined();
  });

  it("falls to the installation's, chained unless it is set", () => {
    expect(callModeOf({}, {})).toEqual({ mode: "chained", decidedBy: "config" });
    expect(callModeOf({ agents: { defaults: { callMode: "realtime" } } }, {})).toEqual({
      mode: "realtime",
      decidedBy: "config",
    });
    expect(callModeOf({ agents: { defaults: { callMode: "realtime" } } }, { callMode: "chained" })).toEqual({
      mode: "chained",
      decidedBy: "agent",
    });
  });
});

describe("a realtime call's model", () => {
  it("is the Realtime list's first row that can serve, with who chose realtime", () => {
    expect(
      realtimeCallChoice({}, { callMode: "realtime" }, ["openai"], order(["openai/gpt-realtime-x"])),
    ).toMatchObject({
      provider: "openai",
      model: "gpt-realtime-x",
      decidedBy: "call-mode",
    });
    expect(
      realtimeCallChoice({ agents: { defaults: { callMode: "realtime" } } }, {}, ["openai"], order(["openai/m"])),
    ).toMatchObject({ model: "m", decidedBy: "config" });
  });

  it("is none for a chained call, or when no row can serve, so the call runs chained", () => {
    expect(realtimeCallChoice({}, {}, ["openai"], order(["openai/m"]))).toBeUndefined();
    expect(realtimeCallChoice({}, { callMode: "realtime" }, [], order([]))).toBeUndefined();
  });
});

// Fast voice on any provider (2026-11-16): a realtime call runs on its row's provider, and an agent whose own voice is
// on a provider with a row that can serve runs on that provider's row (Arc coordinator: the per-agent path).
describe("a realtime call on another provider", () => {
  it("runs on the row's provider, with that provider's voice", () => {
    expect(realtimeCallChoice({}, { callMode: "realtime" }, ["xai"], order(["xai/grok-voice-think-fast-2.0"]))).toEqual(
      {
        provider: "xai",
        model: "grok-voice-think-fast-2.0",
        voice: "eve",
        decidedBy: "call-mode",
      },
    );
  });

  it("takes the agent's own voice provider's row over the list's first, with its own voice when the model speaks it", () => {
    const both = order(["openai/gpt-realtime-x", "xai/grok-voice-think-fast-2.0"]);
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "xai", ttsVoiceId: "Rex" }, ["openai", "xai"], both),
    ).toMatchObject({ provider: "xai", model: "grok-voice-think-fast-2.0", voice: "rex" });
    // An agent whose own voice is elsewhere, or whose provider has no row that serves, takes the list's first.
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "elevenlabs" }, ["openai", "xai"], both),
    ).toMatchObject({ provider: "openai", model: "gpt-realtime-x" });
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "xai" }, ["openai"], order(["openai/m"])),
    ).toMatchObject({ provider: "openai", model: "m" });
  });

  it("speaks the provider's default voice when the agent's own is not one the model has", () => {
    expect(realtimeVoiceFor({ ttsProvider: "xai", ttsVoiceId: "not-a-grok-voice" }, "xai")).toBe("eve");
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: "eve" }, "xai")).toBe("eve");
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: "cedar" })).toBe("cedar");
  });
});

// The operator could not find where to make an agent's realtime calls run on Grok (2026-11-17): Realtime with, under
// Call mode, names the provider and voice, outranking the agent's own voice's provider and the Realtime list.
describe("an agent's Realtime with", () => {
  it("runs its realtime calls on the provider it names, over its own voice's provider, decided by the agent", () => {
    const agent = {
      callMode: "realtime" as const,
      ttsProvider: "openai",
      ttsVoiceId: "cedar",
      realtimeProvider: "xai",
      realtimeVoice: "Rex",
    };
    expect(realtimeCallChoice({}, agent, ["openai", "xai"], undefined, runsXai)).toEqual({
      provider: "xai",
      model: "grok-voice-think-fast-2.0",
      voice: "rex",
      decidedBy: "agent",
    });
    // The installation's call mode runs it realtime: the agent's Realtime with still names the row.
    expect(
      realtimeCallChoice(
        { agents: { defaults: { callMode: "realtime" } } },
        { realtimeProvider: "xai" },
        ["openai", "xai"],
        undefined,
        runsXai,
      ),
    ).toMatchObject({ provider: "xai", voice: "eve", decidedBy: "agent" });
  });

  it("decides nothing while its calls run chained", () => {
    expect(
      realtimeCallChoice({}, { callMode: "chained", realtimeProvider: "xai" }, ["xai"], undefined, runsXai),
    ).toBeUndefined();
  });

  it("speaks the provider's default voice when its saved voice is not one the model lists", () => {
    expect(
      realtimeCallChoice(
        {},
        { callMode: "realtime", ttsProvider: "elevenlabs", realtimeProvider: "xai", realtimeVoice: "marin" },
        ["openai", "xai"],
        undefined,
        runsXai,
      ),
    ).toMatchObject({ provider: "xai", voice: "eve" });
    // A voice saved for one provider never reaches another's call.
    expect(realtimeVoiceFor({ realtimeProvider: "xai", realtimeVoice: "rex" }, "openai")).toBe("marin");
  });

  it("leaves the call to Default when its provider cannot serve, and says why", () => {
    const agent = { callMode: "realtime" as const, realtimeProvider: "xai", realtimeVoice: "rex" };
    // A voice service that does not run xAI's realtime calls.
    const notRun = realtimeCallChoice({}, agent, ["openai", "xai"]);
    expect(notRun).toMatchObject({
      provider: "openai",
      model: "gpt-realtime-x",
      voice: "marin",
      decidedBy: "call-mode",
    });
    expect(notRun?.passedBy).toEqual({
      key: "xai",
      why: "the voice service does not run its realtime calls",
    });
    // xAI not connected for voice.
    expect(realtimeCallChoice({}, agent, ["openai"], undefined, runsXai)?.passedBy?.why).toBe(
      "its connection cannot serve voice now",
    );
    // Nothing named, nothing passed by.
    expect(realtimeCallChoice({}, { callMode: "realtime" }, ["openai"])?.passedBy).toBeUndefined();
    // xAI's account off for this turn's use (T-1207): the voice lists' words, never the raw reason.
    const refusedForTurn = () => ({
      routable: [],
      notRoutable: [],
      off: [],
      customised: false,
      candidates: [{ key: "openai/gpt-realtime-x", provider: "openai" }],
      passedOver: [
        {
          row: { key: "xai/grok-realtime", provider: "xai" },
          drop: "provider_unavailable" as const,
          detail: "not-for-others",
        },
      ],
    });
    expect(realtimeCallChoice({}, agent, ["openai", "xai"], refusedForTurn, runsXai)?.passedBy?.why).toBe(
      "not used for other people's work (its account window can turn it on)",
    );
  });
});

describe("what Realtime with can name", () => {
  it("is each provider of the Realtime list whose row would serve a call naming it, with that row's voices", () => {
    const options = realtimeWithOptions({}, null, ["openai", "xai"], runsXai);
    expect(options.map((option) => [option.provider, option.model, option.defaultVoice])).toEqual([
      ["openai", "gpt-realtime-x", "marin"],
      ["xai", "grok-voice-think-fast-2.0", "eve"],
    ]);
    const xai = options[1];
    expect(xai.voices).toEqual(expect.arrayContaining(["eve", "rex"]));
    expect(xai.modelName).toMatch(/Grok/);
  });

  it("names as each provider's default the voice this agent's call there speaks with: its own when the model lists it", () => {
    const agent = { ttsProvider: "openai", ttsVoiceId: "Cedar", realtimeVoice: "marin" };
    expect(realtimeWithOptions({}, agent, ["openai"])[0]?.defaultVoice).toBe("cedar");
  });

  it("leaves out a provider the voice service does not run, or whose connection cannot serve", () => {
    expect(realtimeWithOptions({}, null, ["openai", "xai"]).map((option) => option.provider)).toEqual(["openai"]);
    expect(realtimeWithOptions({}, null, ["xai"], runsXai).map((option) => option.provider)).toEqual(["xai"]);
  });
});
