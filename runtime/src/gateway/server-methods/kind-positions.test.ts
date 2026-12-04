/**
 * Where an account's provider comes in each kind's order, for its Used for
 * rows: read off the kind lists `models.purposes` answers, once a moment, and
 * read again after a place is written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentProviderOrders,
  forgetProviderOrders,
  providerOrdersOfKinds,
  providerPosition,
} from "./kind-positions.js";
import type { ModelPurposesPayload } from "./model-purposes.js";

const row = (provider: string, key = `${provider}/m`) => ({ key, provider, name: key, usable: true, placed: false });
const lists = (...providers: string[]) => ({
  routable: providers.map((provider) => row(provider)),
  notRoutable: [],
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
