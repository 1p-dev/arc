import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { harnessChatEffortRefusal, harnessDefaultEffortRefusal, harnessEffortLevels } from "./chat-efforts.js";
import { type HarnessChatModels, type HarnessChatModelsDeps, harnessChatModels } from "./chat-models.js";

/**
 * The effort levels a harness chat offers for each of its models, per kind of account (Frank, 22 Nov 2026: "we have
 * those effort levels in our catalogue, we need to have the model picker and agents compatible with that too"): on
 * Arc's account the catalogue's levels the harness's option takes, on its own login what its session lists or its
 * definition's, none for a harness that takes no effort; and the check a change of effort passes.
 */

useFixtureCatalogue();

const A = "anthropic/model-a";
const B = "anthropic/model-b";
// Arc's levels for each model, as the catalogue gives them: wider than any one harness's option.
const CATALOGUE: Record<string, string[]> = {
  [A]: ["off", "low", "medium", "high", "xhigh", "max", "adaptive"],
  [B]: ["low", "high"],
};
const catalogue = (provider: string, model: string) => CATALOGUE[`${provider}/${model}`];

describe("the effort levels a harness chat offers", () => {
  it("on Arc's account, are the catalogue's levels for each model that its harness's option takes", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("claude"),
      account: "arc",
      refs: [A, B],
      current: A,
      catalogue,
    });
    expect(levels).toEqual({
      efforts: { [A]: ["low", "medium", "high", "xhigh", "max"], [B]: ["low", "high"] },
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  it("on Arc's account, take a served model's own levels over the catalogue's lookup", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("codex"),
      account: "arc",
      refs: ["openai/model-c"],
      served: { provider: "openai", served: [{ id: "model-c", names: {}, effort: { levels: ["low", "ultra"] } }] },
      catalogue: () => ["medium"],
    });
    expect(levels?.efforts).toEqual({ "openai/model-c": ["low", "ultra"] });
  });

  it("on Arc's account, are none where a session through the endpoint is offered no effort option", () => {
    // Kimi Code takes thinking on its own login, and none through Arc's endpoint (Pi, the first example, is gone).
    const levels = harnessEffortLevels({
      definition: harnessDefinition("kimi"),
      account: "arc",
      refs: [A],
      current: A,
      catalogue,
    });
    expect(levels).toEqual({ efforts: { [A]: [] }, effortLevels: [] });
  });

  it("on its own login, are what the open session lists for the model it runs, else its definition's", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("kimi"),
      account: "own",
      refs: [A, B],
      running: A,
      current: A,
      reported: { available: ["off", "low", "high"], current: "high" },
      catalogue,
    });
    expect(levels).toEqual({
      efforts: { [A]: ["off", "low", "high"], [B]: ["off", "on"] },
      effortLevels: ["off", "low", "high"],
    });
  });

  it("for the model the session runs, are only those its session lists, on Arc's account too", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("claude"),
      account: "arc",
      refs: [A],
      running: A,
      current: A,
      reported: { available: ["low", "medium", "high"] },
      catalogue,
    });
    expect(levels?.efforts[A]).toEqual(["low", "medium", "high"]);
  });

  it("are none at all for a harness that takes no effort", () => {
    expect(
      harnessEffortLevels({ definition: harnessDefinition("gemini"), account: "own", refs: [A], catalogue }),
    ).toBeUndefined();
  });
});

describe("a harness chat's models, with their efforts", () => {
  const KEY = "agent:robin:acp:4f1c";
  const top = fixtureModel("named-flagship");
  const row = (overrides: Partial<AgentHarnessRow> = {}): AgentHarnessRow => ({
    ...defaultAgentHarnessRow("robin", "claude"),
    ...overrides,
  });
  const deps = (overrides: Partial<HarnessChatModelsDeps> = {}): HarnessChatModelsDeps => ({
    row: () => row({ account: "arc", models: [top.ref], effort: "high" }),
    endpointAccess: () => undefined,
    arcModels: vi.fn(async () => ({ provider: top.provider, served: [] })),
    poolProviders: async () => [top.provider],
    routeModel: async () => top.ref,
    reported: async () => undefined,
    catalogueEfforts: () => ["low", "medium", "high", "max"],
    ...overrides,
  });
  const chat = (effort?: string): SessionEntry =>
    ({
      sessionId: "s",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: KEY,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        runtimeOptions: { model: top.ref, ...(effort ? { backendExtras: { thought_level: effort } } : {}) },
      },
    }) as SessionEntry;

  it("answers each model's levels, the chat's own effort before its session's report, and the agent's default", async () => {
    const using = deps({
      reported: async () => ({
        available: [],
        efforts: { available: ["low", "medium", "high", "max"], current: "low" },
      }),
    });
    const models = await harnessChatModels({ cfg: {} as PlayerOneConfig, sessionKey: KEY, entry: chat("max") }, using);
    expect(models).toMatchObject({
      efforts: { [top.ref]: ["low", "medium", "high", "max"] },
      effortLevels: ["low", "medium", "high", "max"],
      effort: "max",
      agentDefaultEffort: "high",
    });
  });

  it("answers what the session runs at when the chat has no effort of its own", async () => {
    const using = deps({
      reported: async () => ({ available: [], efforts: { available: ["low", "high"], current: "low" } }),
    });
    const models = await harnessChatModels({ cfg: {} as PlayerOneConfig, sessionKey: KEY, entry: chat() }, using);
    expect(models?.effort).toBe("low");
  });

  it("answers no efforts for a harness that takes none", async () => {
    const using = deps({ row: () => ({ ...defaultAgentHarnessRow("robin", "gemini"), account: "own" }) });
    const models = await harnessChatModels({ cfg: {} as PlayerOneConfig, sessionKey: KEY }, using);
    expect(models?.harness).toBe("gemini");
    expect(models?.efforts).toBeUndefined();
    expect(models?.effortLevels).toBeUndefined();
  });
});

describe("a change of a harness chat's effort", () => {
  const models = (overrides: Partial<HarnessChatModels> = {}): HarnessChatModels => ({
    agentId: "robin",
    harness: "claude",
    models: [A, B],
    source: "arc",
    running: A,
    efforts: { [A]: ["low", "medium", "high"], [B]: [] },
    effortLevels: ["low", "medium", "high"],
    ...overrides,
  });

  it("may name a level its model takes", () => {
    expect(harnessChatEffortRefusal(models(), "medium")).toBeUndefined();
  });

  // Hostile: a level the model does not take never reaches the harness, whose refusal would cost the turn its level.
  it("is refused for a level outside the model's, naming them", () => {
    expect(harnessChatEffortRefusal(models(), "max")).toBe(
      `Effort not changed: max is not one of the levels ${A} on Claude Code takes (low, medium, high).`,
    );
  });

  it("is checked against the model a change moves to", () => {
    expect(harnessChatEffortRefusal(models(), "low", B)).toContain("takes no effort setting");
  });

  it("is refused for a harness that takes none, a level of no level's shape, and a list that cannot be read", () => {
    expect(harnessChatEffortRefusal(models({ harness: "gemini", efforts: undefined }), "high")).toBe(
      "Effort not changed: Gemini CLI takes no effort setting.",
    );
    expect(harnessChatEffortRefusal(models(), "high; rm -rf /")).toContain("one word");
    expect(harnessChatEffortRefusal(models(), "x".repeat(200))).toContain("one word");
    expect(harnessChatEffortRefusal(models({ source: "unreadable" }), "high")).toContain("cannot be read now");
  });
});

describe("a harness agent's default effort", () => {
  it("is one of the levels its harness takes", () => {
    expect(harnessDefaultEffortRefusal(harnessDefinition("claude"), "max")).toBeUndefined();
    expect(harnessDefaultEffortRefusal(harnessDefinition("claude"), "ultra")).toContain(
      "low, medium, high, xhigh, max",
    );
  });

  it("is refused for a harness that takes no effort, and for anything not a level's shape", () => {
    expect(harnessDefaultEffortRefusal(harnessDefinition("gemini"), "high")).toContain("takes no effort setting");
    expect(harnessDefaultEffortRefusal(harnessDefinition("opencode"), "High Effort")).toContain("one word");
  });

  it("is any level's shape for a harness whose levels are its models' own (OpenCode's variants)", () => {
    expect(harnessDefaultEffortRefusal(harnessDefinition("opencode"), "max")).toBeUndefined();
  });
});
