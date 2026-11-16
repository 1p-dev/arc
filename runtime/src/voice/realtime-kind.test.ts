/**
 * Realtime (voice routing phase 3): the speech-to-speech models a realtime call runs on, `provider/model` rows in order.
 * The provider's Fast voice pick leads and is the one row used by itself, so an installation's realtime calls run on
 * what they ran on before the list; its other models wait below the line.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { realtimeCallProviders } from "../canon/voice-speech-models.js";
import { realtimeKindOrder, realtimeRows } from "./realtime-kind.js";

const none: KindStoredLists = { routable: [], notRoutable: [] };
const sources = (stored: KindStoredLists = none): KindSources => ({
  stored: () => stored,
  providerOrder: () => [],
  ignored: () => new Set(),
});
const authStore = { version: 1, profiles: {} } as never;

describe("the Realtime list", () => {
  const pick = realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id;
  const rows = realCatalogue.kindRows("realtime", "openai").map((row) => row.id);

  it("is OpenAI's realtime models, the pick first and used by itself, the rest below the line", () => {
    expect(realtimeCallProviders()).toEqual(["openai"]);
    const order = realtimeKindOrder({ cfg: {}, connected: ["openai"], sources: sources(), authStore });
    expect(order.candidates.map((row) => row.key)).toEqual([`openai/${pick}`]);
    expect(order.notRoutable.map((state) => state.row.key).toSorted()).toEqual(
      rows
        .filter((id) => id !== pick)
        .map((id) => `openai/${id}`)
        .toSorted(),
    );
  });

  it("leads with the installation's saved pick, which is what Fast voice ran on before the list", () => {
    const other = rows.find((id) => id !== pick);
    expect(other).toBeDefined();
    const cfg = { agents: { defaults: { voiceModels: { realtimeVoice: { openai: other as string } } } } };
    expect(realtimeRows(cfg)[0]).toMatchObject({ key: `openai/${other}`, tier: 0 });
    expect(realtimeKindOrder({ cfg, connected: ["openai"], sources: sources(), authStore }).candidates[0]?.key).toBe(
      `openai/${other}`,
    );
  });

  it("has nothing to run on while OpenAI cannot serve, and follows an order the operator placed", () => {
    expect(realtimeKindOrder({ cfg: {}, connected: [], sources: sources(), authStore }).candidates).toEqual([]);
    const other = rows.find((id) => id !== pick) as string;
    const placed = sources({
      routable: [`openai/${other}`, `openai/${pick}`],
      notRoutable: [],
      allowed: [`openai/${other}`],
    });
    expect(realtimeKindOrder({ cfg: {}, connected: ["openai"], sources: placed, authStore }).candidates[0]?.key).toBe(
      `openai/${other}`,
    );
  });
});

// Fast voice on any provider (2026-11-16): xAI's realtime rows join the list on a voice-bot that runs them.
describe("the Realtime list on a voice-bot that runs xAI realtime", () => {
  const xaiPick = realCatalogue.kindDefault("realtime", "xai", "realtime-voice").id;
  const openaiPick = realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id;
  const runsXai = (capability: string) => capability === "realtime-xai-v1";

  it("offers xAI's rows only when the voice-bot announces realtime-xai-v1", () => {
    expect(realtimeCallProviders(runsXai)).toEqual(["openai", "xai"]);
    expect(realtimeRows({}).some((row) => row.provider === "xai")).toBe(false);
    expect(realtimeRows({}, runsXai, "xai").find((row) => row.provider === "xai")).toMatchObject({
      key: `xai/${xaiPick}`,
      tier: 0,
    });
  });

  it("starts xAI's rows below the line, so no call moves to xAI by itself", () => {
    // Arc coordinator, 2026-11-16: Mai (Realtime) would have moved to xAI on the roll. A new provider's rows start
    // under "Only when you pick it", as xAI's Speech row does.
    expect(
      realtimeRows({}, runsXai)
        .filter((row) => row.provider === "xai")
        .every((row) => row.offeredOnly),
    ).toBe(true);
    const order = realtimeKindOrder({
      cfg: {},
      connected: ["openai", "xai"],
      sources: sources(),
      authStore,
      supports: runsXai,
    });
    expect(order.candidates.map((row) => row.key)).toEqual([`openai/${openaiPick}`]);
    expect(order.notRoutable.map((state) => state.row.key)).toContain(`xai/${xaiPick}`);
  });

  it("brings xAI's pick up for an agent whose own voice is on xAI, and for nobody else", () => {
    const own = realtimeKindOrder({
      cfg: {},
      connected: ["openai", "xai"],
      sources: sources(),
      authStore,
      supports: runsXai,
      ownProvider: "xai",
    });
    expect(own.candidates.map((row) => row.key)).toContain(`xai/${xaiPick}`);
    // Not without the voice-bot's capability, or before xAI is connected.
    const noCapability = realtimeKindOrder({
      cfg: {},
      connected: ["openai", "xai"],
      sources: sources(),
      authStore,
      ownProvider: "xai",
    });
    expect(noCapability.candidates.map((row) => row.key)).not.toContain(`xai/${xaiPick}`);
    const notConnected = realtimeKindOrder({
      cfg: {},
      connected: ["openai"],
      sources: sources(),
      authStore,
      supports: runsXai,
      ownProvider: "xai",
    });
    expect(notConnected.candidates.map((row) => row.key)).not.toContain(`xai/${xaiPick}`);
  });
});
