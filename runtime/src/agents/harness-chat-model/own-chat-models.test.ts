import { describe, expect, it, vi } from "vitest";
import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import { buildRuntimeConfigOptionPairs } from "../../acp/control-plane/runtime-options.js";
import { ANTIGRAVITY_HARNESS, harnessOwnModelRef } from "../../canon/harnesses/index.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { type HarnessChatModelsDeps, harnessChatModels } from "./chat-models.js";
import { writeHarnessChatModel } from "./write.js";

/**
 * A-1126-40 (Frank, 26 Nov 2026): an Antigravity CLI chat's picker shows the models agy offers, each as the catalogue
 * row it is matched to or by agy's own name, billed to the person's plan; a pick sets agy's model and thinking level.
 * The models are named through the definition's own list, never written here.
 */

const cfg = {} as PlayerOneConfig;
const KEY = "agent:sam:acp:7a2e";
const known = ANTIGRAVITY_HARNESS.models.own.known;
const refOf = (value: string) => harnessOwnModelRef(ANTIGRAVITY_HARNESS, value);
const [first, second] = known;
const matched = known.find((model) => "ref" in model)!;
const bare = known.find((model) => model.levels.length === 0)!;

function row(overrides: Partial<AgentHarnessRow> = {}): AgentHarnessRow {
  return { ...defaultAgentHarnessRow("sam", "antigravity"), ...overrides };
}

function deps(overrides: Partial<HarnessChatModelsDeps> = {}): HarnessChatModelsDeps {
  return {
    row: () => row(),
    endpointAccess: () => undefined,
    arcModels: vi.fn(async () => {
      throw new Error("an own-sign-in harness never asks Arc's endpoint");
    }),
    poolProviders: vi.fn(async () => []),
    routeModel: vi.fn(async () => undefined),
    reported: async () => undefined,
    ...overrides,
  };
}

function entry(runtimeOptions: Record<string, unknown> = {}): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "antigravity",
      runtimeSessionName: KEY,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
      runtimeOptions,
    },
  } as SessionEntry;
}

/** What an open agy session reports: its option's values and names, the model it runs and that model's levels. */
function session(values: string[], names: Record<string, string> = {}): ReportedSessionModels {
  return {
    available: values,
    current: values[0],
    names,
    efforts: { available: ["low", "medium", "high", "xhigh"], current: "high" },
  };
}

describe("an Antigravity CLI chat's models", () => {
  it("before any session: the models agy is known to offer, matched or by agy's name, in the plan", async () => {
    const using = deps();
    const models = await harnessChatModels({ cfg, sessionKey: KEY }, using);
    expect(models).toMatchObject({
      harness: "antigravity",
      source: "harness",
      models: known.map((model) => refOf(model.value)),
      billing: "in_your_plan",
    });
    expect(models?.names?.[refOf(first.value)]).toBe(first.name);
    expect(models?.efforts?.[refOf(matched.value)]).toEqual([...matched.levels]);
    expect(models?.efforts?.[refOf(bare.value)]).toEqual([]);
    expect(matched.ref).toBe(refOf(matched.value));
    expect(using.arcModels).not.toHaveBeenCalled();
  });

  it("with a session open: its own list, by its own names, what it runs and the levels it lists for it", async () => {
    const models = await harnessChatModels(
      { cfg, sessionKey: KEY, entry: entry() },
      deps({ reported: async () => session([first.value, matched.value], { [first.value]: "Its Name Tonight" }) }),
    );
    expect(models?.models).toEqual([refOf(first.value), refOf(matched.value)]);
    expect(models?.names?.[refOf(first.value)]).toBe("Its Name Tonight");
    expect(models?.running).toBe(refOf(first.value));
    expect(models?.effortLevels).toEqual([...first.levels]);
    expect(models?.effort).toBe("high");
  });

  it("shows a model the session lists that nothing here knows by agy's name, and hides one it does not list", async () => {
    const models = await harnessChatModels(
      { cfg, sessionKey: KEY, entry: entry() },
      deps({ reported: async () => session([first.value, "gemini-4-neon"], { "gemini-4-neon": "Gemini 4 Neon" }) }),
    );
    expect(models?.models).toEqual([refOf(first.value), "antigravity/gemini-4-neon"]);
    expect(models?.names?.["antigravity/gemini-4-neon"]).toBe("Gemini 4 Neon");
    expect(models?.models).not.toContain(refOf(matched.value));
    expect(models?.efforts?.["antigravity/gemini-4-neon"]).toEqual([]);
  });

  it("is narrowed by the agent's own list", async () => {
    const models = await harnessChatModels(
      { cfg, sessionKey: KEY },
      deps({ row: () => row({ models: [refOf(second.value)] }) }),
    );
    expect(models).toMatchObject({ source: "agent", models: [refOf(second.value)] });
  });
});

describe("a pick in an Antigravity CLI chat", () => {
  it("writes the model and level the turn sends agy as its own model and thought_level values", async () => {
    const next = entry();
    const models = (await harnessChatModels({ cfg, sessionKey: KEY, entry: next }, deps()))!;
    const level = matched.levels[0];
    // An agent's pick: the rules that keep Arc's accounts from spending have nothing to keep from the person's plan.
    const gate = {
      refusal: () => ({ kind: "MODEL_NOT_ROUTABLE" as const, candidate: "", message: "" }),
      spend: () => false,
    };
    const written = writeHarnessChatModel({
      next,
      models,
      model: refOf(matched.value),
      effort: level,
      initiatedBy: "agent",
      gate,
    });
    expect(written).toMatchObject({ kind: "applied", ref: refOf(matched.value), effort: level });
    const options = next.acp?.runtimeOptions ?? {};
    const sent = buildRuntimeConfigOptionPairs({
      ...options,
      model: harnessModelIdFor("antigravity", options.model ?? ""),
    });
    expect(sent).toEqual([
      ["model", matched.value],
      ["thought_level", level],
    ]);
  });

  it("refuses a level the model does not take", async () => {
    const next = entry();
    const models = (await harnessChatModels({ cfg, sessionKey: KEY, entry: next }, deps()))!;
    const written = writeHarnessChatModel({ next, models, model: refOf(bare.value), effort: "high" });
    expect(written.kind).toBe("refused");
  });
});
