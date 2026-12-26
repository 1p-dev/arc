import { beforeEach, describe, expect, it, vi } from "vitest";
import { setModelIgnored, setModelSwitch } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import { loadEmbeddingProvider } from "./binding.js";
import { defaultEmbeddingModelFor } from "./catalogue.js";
import { openKindEmbedder } from "./kind-embedder.js";
import type { EmbeddingProvider } from "./provider.js";
import { EmbeddingModelTurnedOffError } from "./turned-off-error.js";
import { embeddingModelOff, embeddingRowKeys } from "./turned-off.js";

/** A model the operator turned off for Memory search, or ignored, embeds nothing, for an index that is built on it too. */

const created = vi.hoisted(() => ({ requests: [] as Array<{ provider: string; model: string }> }));
vi.mock("./provider.js", () => ({
  createEmbeddingProvider: async (options: { provider: string; model: string }) => {
    created.requests.push({ provider: options.provider, model: options.model });
    return {
      requestedProvider: options.provider,
      provider: {
        id: options.provider,
        model: options.model,
        embedQuery: async () => [1],
        embedBatch: async () => [[1]],
      },
    };
  },
}));

const cfg = {} as PlayerOneConfig;
const GEMINI = { provider: "gemini", model: defaultEmbeddingModelFor("gemini") ?? "", outputDimensionality: 768 };
const GEMINI_ROW = `gemini/${GEMINI.model}`;
/** The key an ignore is stored under: the provider as the catalogue names it. */
const GEMINI_IGNORED = `google/${GEMINI.model}`;
/** The account serves: only the model's own switch decides here. */
const account = { accountReason: () => undefined, accountCanBill: () => true };
const load = (binding: { provider: string; model: string }) => loadEmbeddingProvider({ cfg, binding, account });

beforeEach(async () => {
  created.requests = [];
  await placeKindRows({});
  setModelIgnored(GEMINI_IGNORED, false);
});

describe("a model turned off for Memory search", () => {
  it("is known by its row under either spelling of its provider", () => {
    expect(embeddingRowKeys({ provider: "google", model: GEMINI.model })).toContain(GEMINI_ROW);
    expect(embeddingModelOff(GEMINI)).toBeUndefined();
    setModelSwitch("embedding", GEMINI_ROW, "off");
    expect(embeddingModelOff(GEMINI)).toBe("turned-off");
    expect(embeddingModelOff({ provider: "google", model: GEMINI.model })).toBe("turned-off");
    expect(embeddingModelOff({ provider: "openai", model: GEMINI.model })).toBeUndefined();
  });

  it("is told apart from one that is ignored, and from one that is both", () => {
    setModelIgnored(GEMINI_IGNORED, true);
    expect(embeddingModelOff(GEMINI)).toBe("ignored");
    setModelSwitch("embedding", GEMINI_ROW, "off");
    expect(embeddingModelOff(GEMINI)).toBe("turned-off-and-ignored");
    setModelIgnored(GEMINI_IGNORED, false);
    expect(embeddingModelOff(GEMINI)).toBe("turned-off");
  });

  it.each([
    ["ignored", false],
    ["turned-off-and-ignored", true],
  ] as const)("pauses the index built on it when it is %s, and says what undoes that", async (cause, off) => {
    setModelIgnored(GEMINI_IGNORED, true);
    if (off) {
      setModelSwitch("embedding", GEMINI_ROW, "off");
    }
    const result = await load(GEMINI);
    expect(result.provider).toBeNull();
    expect(result.unavailable).toMatchObject({ reason: "index-bound", cause });
    expect(result.providerUnavailableReason).toContain("sk your main assistant to stop ignoring it");
    expect(result.providerUnavailableReason?.includes('under "Turned off"')).toBe(off);
    expect(created.requests).toEqual([]);

    setModelIgnored(GEMINI_IGNORED, false);
    setModelSwitch("embedding", GEMINI_ROW, null);
    expect((await load(GEMINI)).provider).toMatchObject({ model: GEMINI.model });
  });

  it("pauses the index built on it: no provider is opened, and the reason names the switch and the rebuild", async () => {
    setModelSwitch("embedding", GEMINI_ROW, "off");
    const result = await load(GEMINI);
    expect(result.provider).toBeNull();
    expect(result.unavailable).toEqual({
      reason: "index-bound",
      provider: "google",
      model: GEMINI.model,
      cause: "turned-off",
    });
    expect(result.providerUnavailableReason).toContain('Turn it back on under "Turned off"');
    expect(result.providerUnavailableReason).toContain("rebuild on another model");
    expect(result.providerUnavailableReason).toContain("Keyword search keeps working");
    expect(created.requests).toEqual([]);
  });

  it("serves the same index again, on the same model, once it is turned back on", async () => {
    setModelSwitch("embedding", GEMINI_ROW, "off");
    await load(GEMINI);
    setModelSwitch("embedding", GEMINI_ROW, null);
    expect((await load(GEMINI)).provider).toMatchObject({ id: "gemini", model: GEMINI.model });
  });

  it("leaves the index alone when it is only used when picked, or another model is off", async () => {
    setModelSwitch("embedding", GEMINI_ROW, "never");
    setModelSwitch("embedding", `openai/${defaultEmbeddingModelFor("openai")}`, "off");
    expect((await load(GEMINI)).provider).toMatchObject({ model: GEMINI.model });
  });

  it.each([
    ["turned off", () => setModelSwitch("embedding", GEMINI_ROW, "off")],
    ["ignored", () => setModelIgnored(GEMINI_IGNORED, true)],
  ])("is not called by an embedder opened before it was %s", async (_what, takeAway) => {
    const calls: string[] = [];
    const provider: EmbeddingProvider = {
      id: "gemini",
      model: GEMINI.model,
      embedQuery: async () => (calls.push("query"), [1]),
      embedBatch: async (texts) => (calls.push("batch"), texts.map(() => [1])),
      embedBatchInputs: async (inputs) => (calls.push("inputs"), inputs.map(() => [1])),
    };
    const opened = await openKindEmbedder(
      { cfg, binding: GEMINI, agentDir: "/agent" },
      { load: async () => ({ provider, requestedProvider: "gemini" }) },
    );
    if (!opened.ok) {
      throw new Error("expected an embedder");
    }
    const embedder = opened.embedder.provider;
    await embedder.embedQuery("a");
    expect(calls).toEqual(["query"]);

    takeAway();
    await expect(embedder.embedQuery("a")).rejects.toBeInstanceOf(EmbeddingModelTurnedOffError);
    await expect(embedder.embedBatch(["a"])).rejects.toBeInstanceOf(EmbeddingModelTurnedOffError);
    await expect(embedder.embedBatchInputs?.([{ text: "a" }])).rejects.toBeInstanceOf(EmbeddingModelTurnedOffError);
    expect(calls).toEqual(["query"]);
  });
});
