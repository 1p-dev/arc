/**
 * Where an account's provider comes in each kind's order, for its Used for
 * rows: read off the kind lists `models.purposes` answers, once a moment, and
 * read again after a place is written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentProviderOrders,
  forgetProviderOrders,
  providerModelsOff,
  providerOrdersOfKinds,
  providerPosition,
} from "./kind-positions.js";
import type { ModelPurposesPayload } from "./model-purposes.js";

const row = (provider: string, key = `${provider}/m`) => ({ key, provider, name: key, usable: true, placed: false });
const lists = (...providers: string[]) => ({
  routable: providers.map((provider) => row(provider)),
  notRoutable: [],
  off: [],
  customised: false,
});

function payload(): ModelPurposesPayload {
  return {
    revision: 1,
    purposes: {
      speech: { providers: [], lists: lists("openai", "openai", "microsoft") },
      embedding: { providers: [], lists: lists("google", "openai") },
      transcription: { providers: [] },
    },
    liveVoice: { lists: lists("xai") },
    pdfReading: { lists: lists("anthropic", "openai") },
  } as unknown as ModelPurposesPayload;
}

afterEach(() => forgetProviderOrders());

describe("a provider's place in a kind's order", () => {
  it("is where its first row stands among the providers of the upper list, 1 first", () => {
    const orders = providerOrdersOfKinds(payload());
    expect(providerPosition(orders, "spoken-replies", "openai")).toBe(1);
    expect(providerPosition(orders, "spoken-replies", "microsoft")).toBe(2);
    expect(providerPosition(orders, "embedding", "openai")).toBe(2);
    expect(providerPosition(orders, "live-voice", "xai")).toBe(1);
    expect(providerPosition(orders, "pdf-reading", "openai")).toBe(2);
  });

  it("is nothing for a provider not in the upper list, a kind with no lists, and chat, whose order is a chain of models", () => {
    const orders = providerOrdersOfKinds(payload());
    expect(providerPosition(orders, "embedding", "voyage")).toBeUndefined();
    expect(providerPosition(orders, "transcription", "openai")).toBeUndefined();
    expect(providerPosition(orders, "chat", "openai")).toBeUndefined();
  });

  it("says a provider's models are switched off when a switch leaves it none in the upper list", () => {
    const switched = (provider: string, key: string, value: "never" | "off") => ({
      ...row(provider, key),
      switch: value,
    });
    const orders = providerOrdersOfKinds({
      revision: 1,
      purposes: {
        embedding: {
          providers: [],
          lists: {
            ...lists("openai"),
            // Memory search's setting calls Google `gemini`; the row's provider is the catalogue's.
            notRoutable: [
              switched("google", "gemini/one", "never"),
              switched("openai", "openai/two", "never"),
              row("voyage"),
            ],
            off: [switched("mistral", "mistral/three", "off")],
          },
        },
      },
    } as unknown as ModelPurposesPayload);
    expect(providerModelsOff(orders, "embedding", "google")).toBe(true);
    expect(providerModelsOff(orders, "embedding", "mistral")).toBe(true);
    // One model is still automatic; no switch was touched; a kind with no lists says nothing.
    expect(providerModelsOff(orders, "embedding", "openai")).toBe(false);
    expect(providerModelsOff(orders, "embedding", "voyage")).toBe(false);
    expect(providerModelsOff(orders, "chat", "google")).toBe(false);
  });

  it("asks every list Live calls covers before it says a provider's models are switched off", () => {
    const off = (provider: string) => ({ ...row(provider, provider), switch: "off" });
    const orders = providerOrdersOfKinds({
      revision: 1,
      purposes: {
        "realtime-voice": { providers: [], lists: lists("openai") },
        "realtime-transcription": { providers: [], lists: lists("xai") },
      },
      liveVoice: { lists: { ...lists(), off: [off("openai"), off("xai"), off("elevenlabs")] } },
    } as unknown as ModelPurposesPayload);
    // OpenAI still runs realtime calls and xAI still listens on calls; ElevenLabs serves nothing of a call.
    expect(providerModelsOff(orders, "live-voice", "openai")).toBe(false);
    expect(providerModelsOff(orders, "live-voice", "xai")).toBe(false);
    expect(providerModelsOff(orders, "live-voice", "elevenlabs")).toBe(true);
    expect(providerModelsOff(new Map(), "live-voice", "elevenlabs")).toBe(false);
  });

  it("is read once a moment, again after a write forgets it, and never from an answer that fails", async () => {
    const read = vi.fn(payload);
    await currentProviderOrders({ now: 1_000, read });
    await currentProviderOrders({ now: 1_500, read });
    expect(read).toHaveBeenCalledTimes(1);
    forgetProviderOrders();
    await currentProviderOrders({ now: 1_600, read });
    expect(read).toHaveBeenCalledTimes(2);
    forgetProviderOrders();
    const failed = await currentProviderOrders({
      now: 2_000,
      read: () => {
        throw new Error("no catalogue");
      },
    });
    expect(failed.size).toBe(0);
  });

  it("shares one in-flight read across concurrent callers and drops stale results after forgetProviderOrders", async () => {
    let release!: (value: ModelPurposesPayload) => void;
    const firstRead = vi.fn(
      () =>
        new Promise<ModelPurposesPayload>((resolve) => {
          release = resolve;
        }),
    );
    const pending = Promise.all([
      currentProviderOrders({ now: 3_000, read: firstRead }),
      currentProviderOrders({ now: 3_000, read: firstRead }),
      currentProviderOrders({ now: 3_000, read: firstRead }),
    ]);
    expect(firstRead).toHaveBeenCalledTimes(1);
    forgetProviderOrders();
    release(payload());
    const [a, b, c] = await pending;
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(providerPosition(a, "embedding", "google")).toBe(1);

    const secondRead = vi.fn(payload);
    await currentProviderOrders({ now: 3_050, read: secondRead });
    expect(secondRead).toHaveBeenCalledTimes(1);
  });
});
