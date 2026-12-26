import { describe, expect, it } from "vitest";
import { hasNewerPicks, newerPicks, settledPicks } from "@/lib/newer-picks";

describe("the picks made after a new chat's first message left", () => {
  const SENT = { poolId: "a", poolCoversChildren: true, model: "openai/one", thinkingLevel: "high" };

  it.each([
    ["nothing changed", SENT, { ...SENT }, {}],
    ["another pool", SENT, { ...SENT, poolId: "b" }, { poolId: "b", poolCoversChildren: true }],
    ["helpers left out", SENT, { ...SENT, poolCoversChildren: false }, { poolId: "a", poolCoversChildren: false }],
    ["back to the usual pool", SENT, { model: "openai/one", thinkingLevel: "high" }, { poolId: null }],
    ["another model keeps the picked effort", SENT, { ...SENT, model: "openai/two" }, { model: "openai/two", thinkingLevel: "high" }],
    ["back to the routed model", SENT, { poolId: "a", poolCoversChildren: true }, { model: null, thinkingLevel: null }],
    ["another effort", SENT, { ...SENT, thinkingLevel: "low" }, { thinkingLevel: "low" }],
    ["Fast", {}, { fastMode: true }, { fastMode: true }],
    [
      "Fast with word that its cost was shown",
      {},
      { fastMode: true, fastModeCostShown: true },
      { fastMode: true, fastModeCostShown: true },
    ],
    ["Fast taken back", { fastMode: true, fastModeCostShown: true }, {}, { fastMode: null }],
    ["a model instead of Auto", { autoModel: true }, { model: "openai/two" }, { model: "openai/two", thinkingLevel: null }],
    ["the usual routing instead of Auto", { autoModel: true }, {}, { model: null, thinkingLevel: null }],
  ])("writes %s", (_name, sent, now, patch) => {
    expect(newerPicks(sent, now)).toEqual({ patch, startOnly: null });
    expect(hasNewerPicks(sent, now)).toBe(Object.keys(patch).length > 0);
  });

  it.each([
    ["Run on", SENT, { ...SENT, runOn: "claude" }, "runOn"],
    ["Run on taken back", { runOn: "claude" }, {}, "runOn"],
    ["Auto", SENT, { poolId: "a", poolCoversChildren: true, autoModel: true }, "autoModel"],
    ["Auto in a chat started with Fast", { ...SENT, fastMode: true }, { poolId: "a", poolCoversChildren: true, autoModel: true }, "autoModel"],
  ])("writes nothing for %s, which only a start takes", (_name, sent, now, startOnly) => {
    expect(newerPicks(sent, now)).toEqual({ patch: {}, startOnly });
    expect(hasNewerPicks(sent, now)).toBe(true);
  });
});

describe("the picks the server says it stored", () => {
  const SENT = { poolId: "a", model: "openai/one" };
  const FAST = { fastMode: true, fastModeCostShown: true };
  const patchAfter = (sent: Record<string, unknown>, now: Record<string, unknown>, applied?: string[]) => {
    const { carried, wanted } = settledPicks(sent, now, applied);
    return newerPicks(carried, wanted);
  };

  it.each([
    ["nothing when the server names them all", SENT, SENT, ["poolId", "model"], {}],
    ["nothing when the server doesn't say", SENT, SENT, undefined, {}],
    ["a pool it left out", SENT, SENT, ["model"], { poolId: "a" }],
    ["nothing for a model it refused", SENT, SENT, ["poolId"], {}],
    ["a model picked after the refused one", SENT, { ...SENT, model: "openai/two" }, ["poolId"], { model: "openai/two" }],
    ["nothing for Fast left out with a refused model", { ...SENT, ...FAST }, { ...SENT, ...FAST }, ["poolId"], {}],
    ["Fast off picked after it was left out", { ...SENT, ...FAST }, { ...SENT, fastMode: false }, ["poolId"], { fastMode: false }],
    [
      "only the model picked after the refused one, where Fast was left out",
      { ...SENT, ...FAST },
      { ...SENT, ...FAST, model: "openai/two" },
      ["poolId"],
      { model: "openai/two" },
    ],
    ["nothing for Fast turned on after a model that is then refused", SENT, { ...SENT, ...FAST }, ["poolId"], {}],
    [
      "nothing for Fast turned back on after a model that is then refused",
      { ...SENT, fastMode: false },
      { ...SENT, ...FAST },
      ["poolId", "fastMode"],
      {},
    ],
    ["Fast turned on after a model that is accepted", SENT, { ...SENT, ...FAST }, ["poolId", "model"], FAST],
    [
      "Fast with the model picked after the refused one",
      SENT,
      { ...SENT, ...FAST, model: "openai/two" },
      ["poolId"],
      { model: "openai/two", ...FAST },
    ],
    ["nothing for Auto in a chat that has a model", { autoModel: true }, { autoModel: true }, [], {}],
  ])("writes %s", (_name, sent, now, applied, patch) => {
    expect(patchAfter(sent, now, applied)).toEqual({ patch, startOnly: null });
  });
});
