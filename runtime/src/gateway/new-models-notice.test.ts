/**
 * The new-models notice (the routing experience, section 05): a model a
 * provider adds later follows its account, so where the account is used
 * automatically for a kind the model serves, the operator hears about it in
 * one bell notice for each catalogue change, and never again for that model.
 */
import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { BillingPhrase } from "../canon/billing-phrase.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import type { CatalogueModel } from "./new-models-catalogue.js";
import {
  type AutomaticKinds,
  automaticKindsOf,
  decideNewModels,
  NEW_MODELS_DEDUPE_KEY,
  type NewModelsDeps,
  type NewModelsRecord,
  newModelsMessage,
  parseNewModelsRecord,
  runNewModelsCheck,
} from "./new-models-notice.js";

const chat = (id: string, name = id): CatalogueModel => ({ id, name, kinds: ["chat"] });

function catalogue(entries: Record<string, CatalogueModel[]>): Map<string, CatalogueModel[]> {
  return new Map(Object.entries(entries));
}

function automatic(byProvider: Record<string, Array<[RoutingKind, BillingPhrase]>>): (p: string) => AutomaticKinds {
  return (provider) => new Map(byProvider[provider] ?? []);
}

const seen: NewModelsRecord = { version: 1, revision: 10, known: { openai: ["gpt-6"], anthropic: ["opus"] } };

describe("deciding what a catalogue change brought", () => {
  it("records what the first check finds and names nothing", () => {
    const decision = decideNewModels({
      record: undefined,
      revision: 10,
      catalogue: catalogue({ openai: [chat("gpt-6")] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(decision.announce).toEqual([]);
    expect(decision.record).toEqual({ version: 1, revision: 10, known: { openai: ["gpt-6"] } });
  });

  it("names a new model on an account used automatically for a kind it serves, with how it bills there", () => {
    const decision = decideNewModels({
      record: seen,
      revision: 11,
      catalogue: catalogue({
        openai: [chat("gpt-6"), chat("gpt-7", "GPT-7")],
        anthropic: [chat("opus"), chat("opus-6", "Claude Opus 6")],
      }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]], anthropic: [["chat", "in_your_plan"]] }),
    });
    expect(decision.announce).toEqual([
      { provider: "openai", id: "gpt-7", name: "GPT-7", kinds: ["chat"], billing: "pay_per_use" },
      { provider: "anthropic", id: "opus-6", name: "Claude Opus 6", kinds: ["chat"], billing: "in_your_plan" },
    ]);
    expect(decision.record?.known).toEqual({ openai: ["gpt-6", "gpt-7"], anthropic: ["opus", "opus-6"] });
    expect(decision.record?.revision).toBe(11);
  });

  it("names nothing for a model whose provider's accounts are used only when picked, and never names it later", () => {
    const first = decideNewModels({
      record: seen,
      revision: 11,
      catalogue: catalogue({ openai: [chat("gpt-6"), chat("gpt-7")] }),
      automaticKinds: automatic({}),
    });
    expect(first.announce).toEqual([]);
    // The operator switches the key on for chat afterwards: the model is not new any more.
    const later = decideNewModels({
      record: first.record,
      revision: 12,
      catalogue: catalogue({ openai: [chat("gpt-6"), chat("gpt-7")] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(later.announce).toEqual([]);
  });

  it("names a model only for the kinds its account is used automatically for", () => {
    const embedder: CatalogueModel = { id: "embed-4", name: "Embed 4", kinds: ["embedding"] };
    const decision = decideNewModels({
      record: seen,
      revision: 11,
      catalogue: catalogue({ openai: [chat("gpt-6"), chat("gpt-7"), embedder] }),
      // A key kept out of chat (a subscription covers it) and used automatically for memory search.
      automaticKinds: automatic({ openai: [["embedding", "pay_per_use"]] }),
    });
    expect(decision.announce.map((model) => [model.id, model.kinds])).toEqual([["embed-4", ["embedding"]]]);
  });

  it("does nothing for an older catalogue in hand, or for the same revision with nothing new", () => {
    const input = {
      catalogue: catalogue({ openai: [chat("gpt-6"), chat("gpt-7")] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    };
    expect(decideNewModels({ ...input, record: seen, revision: 9 })).toEqual({ announce: [] });
    expect(
      decideNewModels({
        ...input,
        record: { ...seen, known: { ...seen.known, openai: ["gpt-6", "gpt-7"] } },
        revision: 10,
      }),
    ).toEqual({ announce: [] });
  });

  it("records a model that shows up at the same revision quietly, so the next revision does not name it", () => {
    // T-1207: an older build hid rows behind a runtime floor at revision 10; the upgrade shows them at revision 10.
    const raised: NewModelsRecord = { ...seen, raisedAt: 5, requestId: "req-0" };
    const upgraded = decideNewModels({
      record: raised,
      revision: 10,
      catalogue: catalogue({ openai: [chat("gpt-6"), chat("gpt-7", "GPT-7")], anthropic: [chat("opus")] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(upgraded.announce).toEqual([]);
    expect(upgraded.record).toEqual({ ...raised, known: { openai: ["gpt-6", "gpt-7"], anthropic: ["opus"] } });
    // Revision 11 brings one model of its own: only that one is named.
    const bumped = decideNewModels({
      record: upgraded.record,
      revision: 11,
      catalogue: catalogue({
        openai: [chat("gpt-6"), chat("gpt-7", "GPT-7"), chat("gpt-8", "GPT-8")],
        anthropic: [chat("opus")],
      }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(bumped.announce.map((model) => model.id)).toEqual(["gpt-8"]);
  });

  it("names nothing for a model the catalogue lists with no kind (manualOnly, or hidden by this build)", () => {
    const decision = decideNewModels({
      record: seen,
      revision: 11,
      catalogue: catalogue({ openai: [chat("gpt-6"), { id: "gpt-7-manual", name: "GPT-7 Manual", kinds: [] }] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(decision.announce).toEqual([]);
    expect(decision.record?.known.openai).toEqual(["gpt-6", "gpt-7-manual"]);
  });

  it("keeps every id it has seen when a provider's file drops one, so a model back again is not new", () => {
    const dropped = decideNewModels({
      record: seen,
      revision: 11,
      catalogue: catalogue({ openai: [] }),
      automaticKinds: automatic({ openai: [["chat", "pay_per_use"]] }),
    });
    expect(dropped.record?.known.openai).toEqual(["gpt-6"]);
    expect(dropped.record?.known.anthropic).toEqual(["opus"]);
  });
});

describe("the bell's words", () => {
  it("names each model, its provider and how it bills, and the way to keep one out", () => {
    const message = newModelsMessage([
      { provider: "openai", id: "gpt-7", name: "GPT-7", kinds: ["chat"], billing: "pay_per_use" },
      { provider: "anthropic", id: "opus-6", name: "Claude Opus 6", kinds: ["chat"], billing: "in_your_plan" },
    ]);
    expect(message).toContain("GPT-7 on OpenAI (Pay per use) and Claude Opus 6 on");
    expect(message).toContain("(In your plan)");
    expect(message).toContain("switch it off on its kind's page");
  });

  it("counts what it does not name", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      provider: "openai",
      id: `m${i}`,
      name: `M${i}`,
      kinds: ["chat"] as RoutingKind[],
      billing: "pay_per_use" as BillingPhrase,
    }));
    expect(newModelsMessage(many)).toContain("and 3 more");
  });
});

describe("an account's automatic kinds, from the credential store", () => {
  it("takes the kinds an account is used automatically for, and nothing from one the operator switched off", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
        "openai:off": { type: "api_key", provider: "openai", key: "sk-p" }, // secret-scan-ok
      },
      // The key is kept out of chat; every other kind it serves is used automatically.
      accountPlace: { "openai:key": "not_routable", "openai:off": "routable" },
      operatorDisabled: { "openai:off": { setAt: 1 } },
    };
    const kinds = automaticKindsOf(store, "openai", 2);
    expect(kinds.has("chat")).toBe(false);
    expect(kinds.get("embedding")).toBe("pay_per_use");
  });
});

describe("a check", () => {
  function deps(record: NewModelsRecord | undefined): NewModelsDeps & { written: NewModelsRecord[] } {
    const written: NewModelsRecord[] = [];
    return {
      written,
      now: () => 0,
      revision: () => 11,
      catalogue: () => catalogue({ openai: [chat("gpt-6"), chat("gpt-7", "GPT-7")] }),
      automaticKinds: () => automatic({ openai: [["chat", "pay_per_use"]] }),
      readRecord: async () => written.at(-1) ?? record,
      writeRecord: async (next) => {
        written.push(next);
      },
      notify: vi.fn(async () => ({ requestId: "req-1" })),
      cancel: vi.fn(async () => undefined),
    };
  }

  it("rings once for the change, replacing an older copy, and not again for the same catalogue", async () => {
    const d = deps(seen);
    await runNewModelsCheck(d);
    expect(d.cancel).toHaveBeenCalledWith(NEW_MODELS_DEDUPE_KEY, "superseded");
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(d.notify).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: NEW_MODELS_DEDUPE_KEY, buttonLabel: "Ask about them", hidden: true }),
    );
    expect(d.written.at(-1)).toMatchObject({ revision: 11, raisedAt: 0, requestId: "req-1" });
    await runNewModelsCheck(d);
    expect(d.notify).toHaveBeenCalledTimes(1);
  });

  it("marks the change raised before the bell rings, and rolls the mark back when the bell throws", async () => {
    const d = deps(seen);
    let onDiskAtRing: NewModelsRecord | undefined;
    d.notify = vi.fn(async () => {
      onDiskAtRing = d.written.at(-1);
      throw new Error("bell");
    });
    await runNewModelsCheck(d);
    // The mark was on disk when the bell rang, and is rolled back after it threw.
    expect(onDiskAtRing).toMatchObject({ revision: 11, raisedAt: 0 });
    expect(d.written.at(-1)).toEqual(seen);
    // The next check tells the change, once.
    d.notify = vi.fn(async () => ({ requestId: "req-2" }));
    await runNewModelsCheck(d);
    await runNewModelsCheck(d);
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(d.written.at(-1)).toMatchObject({ revision: 11, raisedAt: 0, requestId: "req-2" });
  });

  it("records the first check without ringing", async () => {
    const d = deps(undefined);
    await runNewModelsCheck(d);
    expect(d.notify).not.toHaveBeenCalled();
    expect(d.written.at(-1)?.known.openai).toEqual(["gpt-6", "gpt-7"]);
  });

  it("never throws: a failing store costs the check, not the boot", async () => {
    const d = deps(seen);
    d.readRecord = async () => {
      throw new Error("disk");
    };
    await expect(runNewModelsCheck(d)).resolves.toBeUndefined();
    expect(d.notify).not.toHaveBeenCalled();
  });
});

describe("the record on disk", () => {
  it("reads a hand-edited or half-written file as none", () => {
    expect(parseNewModelsRecord(null)).toBeUndefined();
    expect(parseNewModelsRecord({ revision: "x", known: {} })).toBeUndefined();
    expect(parseNewModelsRecord({ revision: 3, known: { openai: ["a", 4] } })).toEqual({
      version: 1,
      revision: 3,
      known: { openai: ["a"] },
    });
  });
});
