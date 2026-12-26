import { beforeEach, describe, expect, it } from "vitest";
import { currentTurnUseScope, runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { EmbeddingBinding } from "../../embeddings/binding.js";
import type { KindEmbedder, KindEmbedderResult } from "../../embeddings/kind-embedder.js";
import { embeddingModelKey } from "../../embeddings/model-key.js";
import { EmbeddingModelTurnedOffError } from "../../embeddings/turned-off-error.js";
import type { EmbeddingModelOff } from "../../embeddings/turned-off.js";
import { BACKFILL_BATCH, BACKFILL_BATCHES_PER_ROUND, runChatMeaningRound } from "./backfill.js";
import { chatMeaningStatus, rebuildChatMeaning, setChatMeaning } from "./control.js";
import type { ChatMeaningDeps } from "./deps.js";
import type { VectorUnit } from "./indexer-vectors.js";
import { mergeKeywordAndMeaningHits } from "./merge.js";
import { resetChatMeaningPaceForTests } from "./pace.js";
import { noteChatMeaningProblem } from "./problem.js";
import { chatMeaningQueryVector, resetChatMeaningQueryCacheForTests } from "./query.js";
import { type ChatMeaningState, parseChatMeaningState } from "./state.js";

const OPENAI: EmbeddingBinding = { provider: "openai", model: "text-embedding-3-small" };
const GEMINI: EmbeddingBinding = { provider: "gemini", model: "gemini-embedding-001" };

function embedder(binding: EmbeddingBinding): KindEmbedder {
  return {
    provider: { id: binding.provider, model: binding.model, embedQuery: async () => [], embedBatch: async () => [] },
    binding,
    modelKey: embeddingModelKey(binding),
    providerName: binding.provider === "gemini" ? "google" : binding.provider,
    account: "API",
  };
}

/** An instance: the switch's file, the indexer's pending units and stored vectors, and the embeddings list's first model. */
function world() {
  let state: ChatMeaningState = { on: false, binding: null };
  const w = {
    /** The first routable row that can serve, or null when none can. */
    first: OPENAI as EmbeddingBinding | null,
    /** Models that cannot serve now, by `provider/model`. */
    down: new Set<string>(),
    /** Models turned off for Memory search, ignored, or both, by `provider/model`. */
    off: new Map<string, EmbeddingModelOff>(),
    pending: [] as VectorUnit[],
    stored: new Map<string, { model: string; vector: number[]; textKey?: string }>(),
    embedded: [] as string[][],
    failEmbedding: false,
    /** What the indexer reports as the newest `embedded_at` on the bound model, if it holds any. */
    indexerLastEmbeddedAt: undefined as string | undefined,
    indexer: true,
    clock: 0,
    /** The accounts, providers and lists as they stand; undefined while just written. */
    stamp: "same" as string | undefined,
    get state() {
      return state;
    },
  };
  const open = async (binding: EmbeddingBinding | null): Promise<KindEmbedderResult> => {
    const target = binding ?? w.first;
    if (!target) {
      return { ok: false, reason: "No embedding provider is connected." };
    }
    const cause = w.off.get(`${target.provider}/${target.model}`);
    if (cause) {
      const { provider, model } = target;
      return {
        ok: false,
        reason: `${model} is turned off for Memory search.`,
        unavailable: { reason: "index-bound", provider, model, cause },
      };
    }
    if (w.down.has(`${target.provider}/${target.model}`)) {
      return { ok: false, reason: `The index is built on ${target.model}, and it cannot serve.` };
    }
    return { ok: true, embedder: embedder(binding ? target : { provider: target.provider, model: target.model }) };
  };
  const deps: ChatMeaningDeps = {
    store: {
      read: () => state,
      write: (next) => {
        state = next;
      },
    },
    vectors: {
      pending: async (model, limit) => {
        if (!w.indexer) {
          return null;
        }
        const units = w.pending.filter((unit) => w.stored.get(unit.docId)?.model !== model).slice(0, limit);
        return { units, swept: 0 };
      },
      upsert: async (model, items) => {
        for (const item of items) {
          w.stored.set(item.docId, { model, vector: item.vector, textKey: item.textKey });
        }
        return { stored: items.length };
      },
      status: async (model) => ({
        units: w.pending.length,
        embedded: [...w.stored.values()].filter((row) => row.model === model).length,
        ...(w.indexerLastEmbeddedAt ? { lastEmbeddedAt: w.indexerLastEmbeddedAt } : {}),
      }),
    },
    open,
    preferShort: async (binding) =>
      binding.provider === "gemini" ? { ...binding, outputDimensionality: 768 } : binding,
    embedDocuments: async (_embedder, texts) => {
      if (w.failEmbedding) {
        throw new Error("429 too many requests");
      }
      w.embedded.push(texts);
      return texts.map(() => [1, 0]);
    },
    embedQuery: async () => [0, 1],
    now: () => new Date(Date.UTC(2026, 10, 15, 12, 0, w.clock++)),
    accountsStamp: () => w.stamp,
  };
  return { w, deps };
}

const units = (n: number): VectorUnit[] =>
  Array.from({ length: n }, (_, i) => ({
    docId: `session:${i}`,
    type: "session",
    text: `Chat ${i}`,
    textKey: `Chat ${i}`,
  }));

beforeEach(() => {
  noteChatMeaningProblem(undefined);
  resetChatMeaningQueryCacheForTests();
  resetChatMeaningPaceForTests();
});

describe("the switch", () => {
  it("is off until the operator switches it on, and then binds to the first model that can serve", async () => {
    const { w, deps } = world();
    expect((await chatMeaningStatus(deps)).on).toBe(false);
    w.first = GEMINI;
    const answer = await setChatMeaning(true, deps);
    expect(answer).toMatchObject({
      ok: true,
      status: { on: true, bound: { provider: "google", key: "gemini/gemini-embedding-001@768" } },
    });
    // Where the model offers short vectors they are asked for, and kept with the binding.
    expect(w.state.binding).toEqual({ ...GEMINI, outputDimensionality: 768 });
  });

  it("stays off and says why when no embedding model can serve", async () => {
    const { w, deps } = world();
    w.first = null;
    expect(await setChatMeaning(true, deps)).toEqual({ ok: false, error: "No embedding provider is connected." });
    expect(w.state.on).toBe(false);
  });

  it("keeps the binding when switched off, and switching on again carries on with it", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    await setChatMeaning(false, deps);
    expect(w.state).toMatchObject({ on: false, binding: OPENAI });
    w.first = GEMINI;
    await setChatMeaning(true, deps);
    expect(w.state).toMatchObject({ on: true, binding: OPENAI });
  });
});

describe("a model change", () => {
  it("moves nothing by itself: the card offers to rebuild on the first model", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.first = GEMINI; // the operator reordered the embeddings list
    const status = await chatMeaningStatus(deps);
    expect(w.state.binding).toEqual(OPENAI);
    expect(status).toMatchObject({
      bound: { key: "openai/text-embedding-3-small" },
      rebuildTo: { provider: "google", model: "gemini-embedding-001", key: "gemini/gemini-embedding-001" },
      serving: true,
    });
  });

  it("while the bound model cannot serve, says why and still moves nothing", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.down.add("openai/text-embedding-3-small");
    w.first = GEMINI;
    const status = await chatMeaningStatus(deps);
    expect(status).toMatchObject({
      serving: false,
      reason: expect.stringContaining("cannot serve"),
      rebuildTo: { model: "gemini-embedding-001" },
    });
    expect(w.state.binding).toEqual(OPENAI);
  });

  it("a switch-off pressed while a rebuild opens its model stays off", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.first = GEMINI;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: ChatMeaningDeps = {
      ...deps,
      open: async (binding) => {
        await gate;
        return await deps.open(binding);
      },
    };
    const rebuilding = rebuildChatMeaning("gemini/gemini-embedding-001", slow);
    const off = setChatMeaning(false, deps);
    release();
    await Promise.all([rebuilding, off]);
    expect(w.state).toMatchObject({ on: false, binding: GEMINI });
  });

  it("rebuilds only onto the model the operator confirmed", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.first = GEMINI;
    const stale = await rebuildChatMeaning("voyage/voyage-3.5", deps);
    expect(stale).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was rebuilt") });
    expect(w.state.binding).toEqual(OPENAI);

    const moved = await rebuildChatMeaning("gemini/gemini-embedding-001", deps);
    expect(moved).toMatchObject({
      ok: true,
      status: { rebuildTo: null, bound: { key: "gemini/gemini-embedding-001@768" } },
    });
    expect(w.state).toMatchObject({ on: true, binding: { ...GEMINI, outputDimensionality: 768 } });
  });
});

describe("the back-fill", () => {
  it("does nothing while the switch is off", async () => {
    const { w, deps } = world();
    w.pending = units(5);
    expect(await runChatMeaningRound(deps)).toEqual({ ran: false, why: "off" });
    expect(w.embedded).toEqual([]);
  });

  it("embeds the pending units in small batches, up to its cap a round, and finishes on a later round", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    const total = BACKFILL_BATCH * BACKFILL_BATCHES_PER_ROUND + 3;
    w.pending = units(total);
    expect(await runChatMeaningRound(deps)).toEqual({
      ran: true,
      embedded: BACKFILL_BATCH * BACKFILL_BATCHES_PER_ROUND,
      batches: BACKFILL_BATCHES_PER_ROUND,
      done: false,
    });
    expect(w.embedded.every((batch) => batch.length === BACKFILL_BATCH)).toBe(true);
    expect(await runChatMeaningRound(deps)).toEqual({ ran: true, embedded: 3, batches: 1, done: true });
    expect([...w.stored.values()].every((row) => row.model === "openai/text-embedding-3-small")).toBe(true);
    // Each vector goes back with the text key it was made from, so a unit that changed meanwhile stays pending.
    expect(w.stored.get("session:5")?.textKey).toBe("Chat 5");
    expect((await chatMeaningStatus(deps)).embedded).toBe(total);
  });

  it("re-embeds onto the new model after a rebuild, and never onto another by itself", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(3);
    await runChatMeaningRound(deps);
    w.first = GEMINI;
    await runChatMeaningRound(deps);
    expect([...w.stored.values()].map((row) => row.model)).toEqual(Array(3).fill("openai/text-embedding-3-small"));

    await rebuildChatMeaning("gemini/gemini-embedding-001", deps);
    await runChatMeaningRound(deps);
    expect([...w.stored.values()].map((row) => row.model)).toEqual(Array(3).fill("gemini/gemini-embedding-001@768"));
  });

  it("holds while the bound model cannot serve, and the card says why", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(2);
    w.down.add("openai/text-embedding-3-small");
    expect(await runChatMeaningRound(deps)).toEqual({ ran: false, why: "cannot-serve" });
    expect(w.embedded).toEqual([]);
    expect((await chatMeaningStatus(deps)).problem).toContain("cannot serve");
  });

  it("fails the round on an embedding error, shows it on the card, and clears it when a round works", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(2);
    w.failEmbedding = true;
    await expect(runChatMeaningRound(deps)).rejects.toThrow(/429/);
    expect((await chatMeaningStatus(deps)).problem).toContain("Embedding failed on text-embedding-3-small");
    w.failEmbedding = false;
    await runChatMeaningRound(deps);
    expect((await chatMeaningStatus(deps)).problem).toBeUndefined();
  });

  it("does nothing without an indexer", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.indexer = false;
    expect(await runChatMeaningRound(deps)).toEqual({ ran: false, why: "no-indexer" });
  });
});

describe("the page's progress", () => {
  const PER_ROUND = BACKFILL_BATCH * BACKFILL_BATCHES_PER_ROUND;

  it("gives the back-fill's measured pace while it runs, and when the last chat was embedded once it is done", async () => {
    const { w, deps } = world();
    let at = Date.UTC(2026, 10, 15, 12, 0, 0);
    deps.now = () => new Date(at);
    w.pending = units(PER_ROUND * 3 + 5);
    await setChatMeaning(true, deps);
    for (let round = 0; round < 3; round++) {
      await runChatMeaningRound(deps);
      at += 60_000;
    }
    expect(await chatMeaningStatus(deps)).toMatchObject({
      units: PER_ROUND * 3 + 5,
      embedded: PER_ROUND * 3,
      ratePerMinute: PER_ROUND,
      lastEmbeddedAt: "2026-11-15T12:02:00.000Z",
    });

    await runChatMeaningRound(deps);
    at += 60_000;
    await runChatMeaningRound(deps);
    const done = await chatMeaningStatus(deps);
    expect(done).toMatchObject({ embedded: PER_ROUND * 3 + 5, lastEmbeddedAt: "2026-11-15T12:03:00.000Z" });
  });

  it("gives the indexer's last embedded time after a restart, and its own once a round has stored vectors", async () => {
    const { w, deps } = world();
    let at = Date.UTC(2026, 10, 15, 12, 0, 0);
    deps.now = () => new Date(at);
    w.pending = units(3);
    w.indexerLastEmbeddedAt = "2026-11-15T09:15:00.000Z";
    await setChatMeaning(true, deps);
    // Nothing has run since the gateway started: the indexer's own record stands in.
    expect(await chatMeaningStatus(deps)).toMatchObject({ lastEmbeddedAt: "2026-11-15T09:15:00.000Z" });

    // A round that stores vectors gives the gateway's own, which is the newer.
    await runChatMeaningRound(deps);
    expect(await chatMeaningStatus(deps)).toMatchObject({ lastEmbeddedAt: "2026-11-15T12:00:00.000Z" });

    // Another gateway start, and an indexer that holds no vectors for the model: nothing to say.
    resetChatMeaningPaceForTests();
    w.indexerLastEmbeddedAt = undefined;
    expect((await chatMeaningStatus(deps)).lastEmbeddedAt).toBeUndefined();
  });

  it("has no pace while the bound model cannot serve, while a failure stands, nor while it is off", async () => {
    const { w, deps } = world();
    let at = Date.UTC(2026, 10, 15, 12, 0, 0);
    deps.now = () => new Date(at);
    w.pending = units(PER_ROUND * 6);
    await setChatMeaning(true, deps);
    for (let round = 0; round < 3; round++) {
      await runChatMeaningRound(deps);
      at += 60_000;
    }
    expect((await chatMeaningStatus(deps)).ratePerMinute).toBe(PER_ROUND);

    w.down.add(`${OPENAI.provider}/${OPENAI.model}`);
    await runChatMeaningRound(deps);
    const paused = await chatMeaningStatus(deps);
    expect(paused).toMatchObject({ serving: false, lastEmbeddedAt: "2026-11-15T12:02:00.000Z" });
    expect(paused.ratePerMinute).toBeUndefined();

    w.down.clear();
    w.failEmbedding = true;
    await runChatMeaningRound(deps).catch(() => undefined);
    expect((await chatMeaningStatus(deps)).ratePerMinute).toBeUndefined();

    w.failEmbedding = false;
    await setChatMeaning(false, deps);
    expect((await chatMeaningStatus(deps)).ratePerMinute).toBeUndefined();
  });
});

describe("the query's vector", () => {
  it("is made on the bound model while the switch is on", async () => {
    const { deps } = world();
    expect(await chatMeaningQueryVector("where did we plan the trip", deps)).toEqual({ ok: false, why: "off" });
    await setChatMeaning(true, deps);
    expect(await chatMeaningQueryVector("where did we plan the trip", deps)).toEqual({
      ok: true,
      model: "openai/text-embedding-3-small",
      values: [0, 1],
    });
  });

  it("leaves the search to keywords when the model is slow or cannot serve", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    const slow = { ...deps, embedQuery: () => new Promise<number[]>(() => {}) };
    expect(await chatMeaningQueryVector("trip", slow, 20)).toEqual({ ok: false, why: "timeout" });
    resetChatMeaningQueryCacheForTests();
    w.down.add("openai/text-embedding-3-small");
    expect(await chatMeaningQueryVector("trip", deps)).toEqual({ ok: false, why: "cannot-serve" });
  });

  it("never reuses one turn's opened embedder for another turn (T-1207)", async () => {
    const { deps } = world();
    await setChatMeaning(true, deps);
    // The connection opens for the operator's own turn, and is refused for an outsider's (Other people's use off).
    const opens: Array<{ outside: boolean }> = [];
    const turnAware: ChatMeaningDeps = {
      ...deps,
      open: async (binding) => {
        const turn = currentTurnUseScope();
        opens.push({ outside: turn?.outside === true });
        return turn?.outside === true
          ? { ok: false, reason: "OpenAI (API) is not used for other people's work." }
          : await deps.open(binding);
      },
    };
    const inside = { unattended: false, outside: false };
    const outside = { unattended: false, outside: true };
    expect(await runInTurnUseScope(inside, () => chatMeaningQueryVector("trip", turnAware))).toMatchObject({
      ok: true,
    });
    // Within the reuse window: the outsider's search opens for its own turn, and is refused.
    expect(await runInTurnUseScope(outside, () => chatMeaningQueryVector("trip", turnAware))).toEqual({
      ok: false,
      why: "cannot-serve",
    });
    expect(opens).toEqual([{ outside: false }, { outside: true }]);
    // And the operator's next search does not take the outsider's refusal either.
    expect(await runInTurnUseScope(inside, () => chatMeaningQueryVector("trip", turnAware))).toMatchObject({
      ok: true,
    });
  });
});

describe("the opened embedder and the accounts it was judged by", () => {
  it("is opened again by the next search once an account, a provider or a list has changed", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    expect(await chatMeaningQueryVector("trip", deps)).toMatchObject({ ok: true });
    // Kept while nothing changes, so the refusal is not seen yet.
    w.down.add("openai/text-embedding-3-small");
    expect(await chatMeaningQueryVector("trip", deps)).toMatchObject({ ok: true });
    w.stamp = "switched off";
    expect(await chatMeaningQueryVector("trip", deps)).toEqual({ ok: false, why: "cannot-serve" });
  });

  it("is not reused while the accounts have just been written", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.stamp = undefined;
    expect(await chatMeaningQueryVector("trip", deps)).toMatchObject({ ok: true });
    w.down.add("openai/text-embedding-3-small");
    expect(await chatMeaningQueryVector("trip", deps)).toEqual({ ok: false, why: "cannot-serve" });
  });
});

describe("the opened embedder is kept per pool", () => {
  it.each([
    ["g1", "default"],
    ["default", "g1"],
  ])("never reuses an embedder opened for a chat on %s for a chat on %s", async (first, second) => {
    const { deps } = world();
    await setChatMeaning(true, deps);
    const opens: Array<string | undefined> = [];
    const poolAware: ChatMeaningDeps = {
      ...deps,
      open: async (binding) => {
        opens.push(currentTurnUseScope()?.poolId);
        return await deps.open(binding);
      },
    };
    const turn = (poolId: string) => ({ unattended: false, outside: false, poolId });
    await runInTurnUseScope(turn(first), () => chatMeaningQueryVector("trip", poolAware));
    // Within the reuse window, a chat on the other pool opens its own, and its own is then reused.
    await runInTurnUseScope(turn(second), () => chatMeaningQueryVector("trip", poolAware));
    await runInTurnUseScope(turn(second), () => chatMeaningQueryVector("trip", poolAware));
    expect(opens).toEqual([first, second]);
  });
});

describe("the bound model turned off for Memory search", () => {
  const OPENAI_KEY = "openai/text-embedding-3-small";

  it("pauses the searches and the back-fill, keeps the model and the vectors, and offers the rebuild", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(3);
    await runChatMeaningRound(deps);
    const stored = new Map(w.stored);
    w.embedded = [];
    w.pending = units(5);

    w.off.set(OPENAI_KEY, "turned-off");
    w.first = GEMINI;
    expect(await runChatMeaningRound(deps)).toEqual({ ran: false, why: "cannot-serve" });
    expect(await chatMeaningQueryVector("trip", deps)).toEqual({ ok: false, why: "cannot-serve" });
    expect(w.embedded).toEqual([]);
    expect(w.stored).toEqual(stored);
    expect(w.state).toMatchObject({ on: true, binding: OPENAI });
    const status = await chatMeaningStatus(deps);
    expect(status).toMatchObject({
      on: true,
      serving: false,
      modelOff: "turned-off",
      rebuildTo: { key: embeddingModelKey(GEMINI) },
    });
    // Paused by the operator, not failed: the page says it from the switch.
    expect(status.problem).toBeUndefined();
  });

  it("goes on where it stopped once the model is turned back on: only what is new is embedded", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(3);
    await runChatMeaningRound(deps);
    w.off.set(OPENAI_KEY, "turned-off");
    w.pending = units(5);
    await runChatMeaningRound(deps);
    w.embedded = [];

    w.off.delete(OPENAI_KEY);
    await runChatMeaningRound(deps);
    expect(w.embedded).toEqual([["Chat 3", "Chat 4"]]);
    expect((await chatMeaningStatus(deps)).modelOff).toBeUndefined();
  });

  it.each(["ignored", "turned-off-and-ignored"] as const)(
    "pauses the same way when it is %s, and says which",
    async (off) => {
      const { w, deps } = world();
      await setChatMeaning(true, deps);
      w.pending = units(3);
      w.off.set(OPENAI_KEY, off);
      expect(await runChatMeaningRound(deps)).toEqual({ ran: false, why: "cannot-serve" });
      expect(await chatMeaningQueryVector("trip", deps)).toEqual({ ok: false, why: "cannot-serve" });
      expect(w.embedded).toEqual([]);
      expect(w.state.binding).toEqual(OPENAI);
      const status = await chatMeaningStatus(deps);
      expect(status).toMatchObject({ serving: false, modelOff: off });
      expect(status.problem).toBeUndefined();
    },
  );

  it("stops a back-fill it is turned off during, with no failure on the page", async () => {
    const { w, deps } = world();
    await setChatMeaning(true, deps);
    w.pending = units(3);
    const during: ChatMeaningDeps = {
      ...deps,
      embedDocuments: async () => {
        throw new EmbeddingModelTurnedOffError(OPENAI.model);
      },
    };
    expect(await runChatMeaningRound(during)).toEqual({ ran: false, why: "cannot-serve" });
    expect(w.stored.size).toBe(0);
    expect((await chatMeaningStatus(deps)).problem).toBeUndefined();
  });

  it("leaves a search to words when its kept embedder's model is turned off", async () => {
    const { deps } = world();
    await setChatMeaning(true, deps);
    const during: ChatMeaningDeps = {
      ...deps,
      embedQuery: async () => {
        throw new EmbeddingModelTurnedOffError(OPENAI.model);
      },
    };
    expect(await chatMeaningQueryVector("trip", during)).toEqual({ ok: false, why: "failed" });
  });
});

describe("the merge of keyword and meaning hits", () => {
  const keyword = [
    { id: "msg:1", type: "session_message", score: -4, body: "the Lisbon flights" },
    { id: "job:1", type: "job", score: -2, body: "deploy job" },
  ];

  it("leaves the keyword hits exactly as they were when meaning found nothing", () => {
    const merged = mergeKeywordAndMeaningHits(keyword, []);
    expect(merged.hits).toBe(keyword);
    expect(merged.byMeaning.size).toBe(0);
  });

  it("marks what only meaning found, and a document both found rises above either", () => {
    const meaning = [
      { id: "report:trip", type: "compaction_report", vector_score: 0.82, body: "We planned a holiday in Portugal." },
      { id: "job:1", type: "job", vector_score: 0.9, body: "deploy job" },
    ];
    const merged = mergeKeywordAndMeaningHits(keyword, meaning);
    expect(merged.hits[0].id).toBe("job:1");
    expect(merged.hits.map((hit) => String(hit.id)).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "job:1",
      "msg:1",
      "report:trip",
    ]);
    expect([...merged.byMeaning]).toEqual(["report:trip"]);
  });

  it("leaves out the nearest units that are far below the best one", () => {
    const meaning = [
      { id: "report:trip", type: "compaction_report", vector_score: 0.8, body: "We planned a holiday in Portugal." },
      { id: "report:taxes", type: "compaction_report", vector_score: 0.3, body: "Filed the tax return." },
    ];
    const merged = mergeKeywordAndMeaningHits(keyword, meaning);
    expect(merged.hits.map((hit) => hit.id)).not.toContain("report:taxes");
    expect([...merged.byMeaning]).toEqual(["report:trip"]);
  });
});

describe("the switch's file", () => {
  it("reads what it does not understand as off with no binding", () => {
    expect(parseChatMeaningState(undefined)).toEqual({ on: false, binding: null });
    expect(parseChatMeaningState({ on: "yes", binding: { provider: "openai" } })).toEqual({ on: false, binding: null });
    expect(parseChatMeaningState({ on: true, binding: { ...GEMINI, outputDimensionality: -1 } })).toEqual({
      on: true,
      binding: GEMINI,
    });
  });
});
