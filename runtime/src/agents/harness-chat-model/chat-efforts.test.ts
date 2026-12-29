import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { harnessChatEffortRefusal, harnessDefaultEffortRefusal, harnessEffortLevels } from "./chat-efforts.js";
import {
  type HarnessChatModels,
  type HarnessChatModelsDeps,
  DEFAULT_HARNESS_CHAT_MODELS_DEPS,
  harnessChatModels,
} from "./chat-models.js";

/**
 * The effort levels a harness chat offers for each of its models (Frank, 22 Nov 2026: "we have those effort levels in
 * our catalogue, we need to have the model picker and agents compatible with that too"): the catalogue's levels the
 * harness's option takes, narrowed to what its session lists for the model it runs, none for a harness that takes no
 * effort; and the check a change of effort passes. Every harness runs through Arc, so there is no own login's list.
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
  it("are the catalogue's levels for each model that its harness's option takes", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("claude"),
      refs: [A, B],
      current: A,
      catalogue,
    });
    expect(levels).toEqual({
      efforts: { [A]: ["low", "medium", "high", "xhigh", "max"], [B]: ["low", "high"] },
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  it("take a served model's own levels over the catalogue's lookup", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("codex"),
      refs: ["openai/model-c"],
      served: { provider: "openai", served: [{ id: "model-c", names: {}, effort: { levels: ["low", "ultra"] } }] },
      catalogue: () => ["medium"],
    });
    expect(levels?.efforts).toEqual({ "openai/model-c": ["low", "ultra"] });
  });

  it("are none where a session through the endpoint is offered no effort option", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("opencode"),
      refs: [A],
      current: A,
      catalogue,
    });
    expect(levels).toEqual({ efforts: { [A]: [] }, effortLevels: [] });
  });

  it("for the model the session runs, are only those its session lists", () => {
    const levels = harnessEffortLevels({
      definition: harnessDefinition("claude"),
      refs: [A],
      running: A,
      current: A,
      reported: { available: ["low", "medium", "high"] },
      catalogue,
    });
    expect(levels?.efforts[A]).toEqual(["low", "medium", "high"]);
  });

  it("are none at all for a harness that takes no effort", () => {
    const noEffort = { ...harnessDefinition("claude"), effort: { via: "none" as const } };
    expect(harnessEffortLevels({ definition: noEffort, refs: [A], catalogue })).toBeUndefined();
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
    row: () => row({ models: [top.ref], effort: "high" }),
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

  it("prefers the live reported effort or landed profile level over a seeded agent default", async () => {
    const seeded = chat("medium");
    seeded.acp = { ...seeded.acp!, effortFromAgentDefault: true };
    const using = deps({
      reported: async () => ({ available: [], efforts: { available: ["low", "medium", "high"], current: "high" } }),
    });
    const models = await harnessChatModels({ cfg: {} as PlayerOneConfig, sessionKey: KEY, entry: seeded }, using);
    expect(models?.effort).toBe("high");
  });

  it("answers the landed profile effort for an ordinary agent's unpinned harness chat, and omits it when a model is pinned", async () => {
    const unpinned: SessionEntry = {
      sessionId: "s",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "agent:scout:aa:4f1c",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    } as SessionEntry;
    const pinned: SessionEntry = {
      ...unpinned,
      acp: { ...unpinned.acp!, runtimeOptions: { model: top.ref } },
    } as SessionEntry;
    const using = deps({
      row: () => undefined,
      arcModels: vi.fn(async () => ({
        provider: top.provider,
        main: top.id,
        thinking: "high" as const,
        served: [{ id: top.id, names: {} }],
      })),
    });
    const unpinnedRes = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: unpinned },
      using,
    );
    expect(unpinnedRes?.effort).toBe("high");
    expect(unpinnedRes?.defaultEfforts).toBeUndefined();

    const pinnedRes = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: pinned },
      using,
    );
    expect(pinnedRes?.effort).toBeUndefined();
  });

  it("fits an unsupported route effort level the same way manager.runtime-controls.ts does instead of dropping it", async () => {
    const unpinned: SessionEntry = {
      sessionId: "s",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "agent:scout:aa:4f1c",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    } as SessionEntry;
    // named-flagship's catalogue levels are ["low", "medium", "high"]; "max" clamps to "high" via reconcileThinkLevel.
    const using = deps({
      row: () => undefined,
      catalogueEfforts: DEFAULT_HARNESS_CHAT_MODELS_DEPS.catalogueEfforts,
      arcModels: vi.fn(async () => ({
        provider: top.provider,
        main: top.id,
        thinking: "max" as const,
        served: [{ id: top.id, names: {} }],
      })),
    });
    const fitted = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: unpinned },
      using,
    );
    expect(fitted?.effort).toBe("high");
    expect(fitted?.routeUnreadable).toBeUndefined();
  });

  it("marks routeUnreadable when routing or the endpoint model list cannot be read on an unpinned chat", async () => {
    const unpinned: SessionEntry = {
      sessionId: "s",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "agent:scout:aa:4f1c",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        currentModel: top.ref,
      },
    } as SessionEntry;
    const unreadable = deps({
      row: () => undefined,
      arcModels: vi.fn(async () => {
        throw new Error("routing store unreadable");
      }),
    });
    const res = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: unpinned },
      unreadable,
    );
    expect(res?.source).toBe("unreadable");
    expect(res?.routeUnreadable).toBe(true);
    expect(res?.effort).toBeUndefined();

    // Even when the agent has its own models list (source: "agent"), an unreadable route still sets routeUnreadable.
    const listedWithUnreadableRoute = deps({
      row: () => row({ models: [top.ref], model: null, effort: null }),
      arcModels: vi.fn(async () => {
        throw new Error("routing store unreadable");
      }),
    });
    const res2 = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: unpinned },
      listedWithUnreadableRoute,
    );
    expect(res2?.source).toBe("agent");
    expect(res2?.routeUnreadable).toBe(true);
    expect(res2?.effort).toBeUndefined();
  });

  it("emits defaultEfforts from a harness definition's default effort (Codex) for models that take it", async () => {
    const codexChat: SessionEntry = {
      sessionId: "s",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: "agent:scout:aa:4f1c",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    } as SessionEntry;
    const using = deps({
      row: () => undefined,
      arcModels: vi.fn(async () => ({
        provider: "openai-codex",
        main: "model-high",
        served: [
          { id: "model-high", names: {}, effort: { levels: ["low", "medium", "high"], default: "medium" } },
          { id: "model-low", names: {}, effort: { levels: ["low"], default: "low" } },
        ],
      })),
    });
    const models = await harnessChatModels(
      { cfg: {} as PlayerOneConfig, sessionKey: "agent:scout:aa:4f1c", entry: codexChat },
      using,
    );
    expect(models?.defaultEfforts).toEqual({ "openai-codex/model-high": "high" });
  });

  it("resolves delegated effort levels for an uncurated provider with a verified canonicalRef", async () => {
    const ref = "custom-router/aliased-flagship";
    const configuredCfg = {
      models: {
        providers: {
          "custom-router": {
            api: "openai-completions",
            models: [{ id: "aliased-flagship", canonicalRef: top.ref }],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const using: HarnessChatModelsDeps = {
      row: () => row({ models: [ref], model: ref }),
      endpointAccess: () => undefined,
      arcModels: vi.fn(async () => ({ provider: "custom-router", served: [] })),
      poolProviders: async () => ["custom-router"],
      routeModel: async () => ref,
      reported: async () => undefined,
      catalogueEfforts: DEFAULT_HARNESS_CHAT_MODELS_DEPS.catalogueEfforts,
    };
    const models = await harnessChatModels({ cfg: configuredCfg, sessionKey: KEY }, using);
    expect(models?.efforts?.[ref]).toEqual(["low", "medium", "high"]);
    expect(models?.effortLevels).toEqual(["low", "medium", "high"]);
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

  it("shows only the bare model name when an effort refusal names a model carrying a trailing account suffix", () => {
    const pinnedA = `${A}@anthropic:kept`;
    const refusal = harnessChatEffortRefusal(
      models({
        models: [pinnedA],
        running: pinnedA,
        efforts: { [pinnedA]: ["low", "medium", "high"] },
      }),
      "max",
    );
    expect(refusal).toBe(
      `Effort not changed: max is not one of the levels ${A} on Claude Code takes (low, medium, high).`,
    );
    expect(refusal).not.toContain("@anthropic:kept");
  });

  it("is refused for a harness that takes none, a level of no level's shape, and a list that cannot be read", () => {
    expect(harnessChatEffortRefusal(models({ harness: "claude", efforts: undefined }), "high")).toBe(
      "Effort not changed: Claude Code takes no effort setting.",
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
    const noEffort = { ...harnessDefinition("claude"), effort: { via: "none" as const } };
    expect(harnessDefaultEffortRefusal(noEffort, "high")).toContain("takes no effort setting");
    expect(harnessDefaultEffortRefusal(harnessDefinition("opencode"), "High Effort")).toContain("one word");
  });

  it("is any level's shape for a harness whose levels are its models' own (OpenCode's variants)", () => {
    expect(harnessDefaultEffortRefusal(harnessDefinition("opencode"), "max")).toBeUndefined();
  });
});
