import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import { buildRuntimeConfigOptionPairs } from "../../acp/control-plane/runtime-options.js";
import { ANTIGRAVITY_HARNESS, harnessOwnModelRef } from "../../canon/harnesses/index.js";
import { curatedProviderIds, harnessModelIdFor, isCuratedModel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { normalizeProviderId } from "../provider-id.js";
import { type HarnessChatModelsDeps, harnessChatModels } from "./chat-models.js";
import type { OwnOfferedModels } from "./own-offered-models.js";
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
// A matched model other than the first, so a two-model list holds two.
const matched = known.find((model) => "catalogue" in model && model.value !== first.value)!;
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
    // Shown as its catalogue row, under its own ref.
    expect(models?.catalogue).toEqual(
      Object.fromEntries(
        known.flatMap((model) => ("catalogue" in model ? [[refOf(model.value), model.catalogue]] : [])),
      ),
    );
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
      deps({
        reported: async () => session([first.value, "gemini-5-krypton"], { "gemini-5-krypton": "Gemini 5 Krypton" }),
      }),
    );
    expect(models?.models).toEqual([refOf(first.value), "antigravity/gemini-5-krypton"]);
    expect(models?.names?.["antigravity/gemini-5-krypton"]).toBe("Gemini 5 Krypton");
    expect(models?.models).not.toContain(refOf(matched.value));
    expect(models?.efforts?.["antigravity/gemini-5-krypton"]).toEqual([]);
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

  // Review of A-1126-40: a ref an Antigravity chat stores must never be one Arc could route to the model's maker on an
  // account of Arc's (an API key that bills) while the picker says it is in the person's plan.
  it("stores only refs no provider of Arc's serves, wherever it writes them", async () => {
    const next = entry();
    const reported = session([...known.map((model) => model.value), "gemini-5-krypton"]);
    const models = (await harnessChatModels(
      { cfg, sessionKey: KEY, entry: next },
      deps({ reported: async () => reported }),
    ))!;
    const providers = new Set(curatedProviderIds().map(normalizeProviderId));
    const stored: string[] = [...models.models, ...(models.running ? [models.running] : [])];
    for (const ref of models.models) {
      const pick = entry();
      expect(writeHarnessChatModel({ next: pick, models, model: ref }).kind).toBe("applied");
      stored.push(pick.acp?.runtimeOptions?.model ?? "", `${pick.providerOverride}/${pick.modelOverride}`);
    }
    expect(stored.length).toBeGreaterThan(known.length * 2);
    for (const ref of stored) {
      const slash = ref.indexOf("/");
      const provider = ref.slice(0, slash);
      expect(provider, ref).toBe("antigravity");
      expect(providers.has(normalizeProviderId(provider)), ref).toBe(false);
      expect(isCuratedModel(provider, ref.slice(slash + 1)), ref).toBe(false);
    }
  });

  it("refuses a level the model does not take", async () => {
    const next = entry();
    const models = (await harnessChatModels({ cfg, sessionKey: KEY, entry: next }, deps()))!;
    const written = writeHarnessChatModel({ next, models, model: refOf(bare.value), effort: "high" });
    expect(written.kind).toBe("refused");
  });
});

/** What agy 1.5.18's `session/new` listed on each plan on 26 Nov 2026 (`canon/harnesses/own-models.test.ts`). */
type Option = { id: string; category?: string; options: { value: string; name: string }[] };
const here = path.dirname(fileURLToPath(import.meta.url));
function listedOn(file: string): OwnOfferedModels {
  const answer = JSON.parse(fs.readFileSync(path.join(here, "../../../test/fixtures/antigravity", file), "utf8")) as {
    configOptions: Option[];
  };
  const options = answer.configOptions.find((entry) => entry.category === "model")!.options;
  return {
    available: options.map((entry) => entry.value),
    names: Object.fromEntries(options.map((entry) => [entry.value, entry.name])),
  };
}
const ultra = listedOn("session-new-1.5.18-ultra-2026-11-26.json");
const pro = listedOn("session-new-1.5.18-2026-11-26.json");
// The models only the Pro sign-in lists (the 4.6 models on 26 Nov 2026), named from the answers, not here.
const proOnly = pro.available.filter((value) => !ultra.available.includes(value));

/**
 * A-1127 (the lead, 27 Nov 2026): the picker lists only what the person's sign-in offers; the definition's list gives
 * names and rows, and stands in only before any session has listed one. On mai an Ultra chat with no open session
 * listed the 4.6 models only the Pro sign-in offers.
 */
describe("an Antigravity CLI chat with no open session", () => {
  it("lists what the agent's last session listed, so an Ultra sign-in shows no model only Pro offers", async () => {
    expect(proOnly.length).toBeGreaterThan(0);
    const lastOffered = vi.fn((_agentId: string) => ultra);
    const models = await harnessChatModels({ cfg, sessionKey: KEY, entry: entry() }, deps({ lastOffered }));
    expect(lastOffered).toHaveBeenCalledWith("sam");
    expect(models?.models).toEqual(ultra.available.map(refOf));
    for (const value of proOnly) {
      expect(models?.models, value).not.toContain(refOf(value));
      expect(models?.names?.[refOf(value)]).toBeUndefined();
    }
  });

  it("prefers the open session's own list to the last one", async () => {
    const models = await harnessChatModels(
      { cfg, sessionKey: KEY, entry: entry() },
      deps({ reported: async () => session([...pro.available]), lastOffered: () => ultra }),
    );
    expect(models?.models).toEqual(pro.available.map(refOf));
  });

  it("before any session has listed one, falls back to every model the definition knows", async () => {
    const models = await harnessChatModels(
      { cfg, sessionKey: KEY, entry: entry() },
      deps({ lastOffered: () => undefined }),
    );
    expect(models?.models).toEqual(known.map((model) => refOf(model.value)));
    for (const value of proOnly) {
      expect(models?.models).toContain(refOf(value));
    }
  });

  it("shows the model a new session runs: Neon's row on the Ultra list, Hydrogen's on the Pro list", async () => {
    const [onUltra, onPro] = ANTIGRAVITY_HARNESS.models.own.defaults;
    for (const [list, value] of [
      [ultra, onUltra],
      [pro, onPro],
    ] as const) {
      const models = await harnessChatModels({ cfg, sessionKey: KEY }, deps({ lastOffered: () => list }));
      expect(models?.agentDefault).toBe(refOf(value));
      expect(models?.catalogue?.[refOf(value)]).toBe(`google/${value}`);
    }
    // The agent's own default still wins.
    const own = await harnessChatModels(
      { cfg, sessionKey: KEY },
      deps({ lastOffered: () => ultra, row: () => row({ model: refOf(onPro) }) }),
    );
    expect(own?.agentDefault).toBe(refOf(onPro));
    const byRow = await harnessChatModels(
      { cfg, sessionKey: KEY },
      deps({ lastOffered: () => ultra, row: () => row({ model: `google/${onPro}` }) }),
    );
    expect(byRow?.agentDefault).toBe(refOf(onPro));
  });
});

/**
 * A-1127: Gemini 4 Neon and Hydrogen now have Google API rows, which bill per use. An agy chat shows them, in the
 * person's plan, and never stores them: a pick by the row's own ref is read as agy's ref, and that is what it stores.
 */
describe("the Google API rows of agy's models", () => {
  it("are shown, never stored, and leave every model the chat offers in the plan", async () => {
    const next = entry();
    const models = (await harnessChatModels(
      { cfg, sessionKey: KEY, entry: next },
      deps({ reported: async () => session([...ultra.available], { ...ultra.names }) }),
    ))!;
    expect(models.billing).toBe("in_your_plan");
    const rows = ANTIGRAVITY_HARNESS.models.own.defaults.map((value) => [refOf(value), `google/${value}`] as const);
    for (const [ref, row] of rows) {
      expect(models.models).toContain(ref);
      expect(models.models).not.toContain(row);
      expect(models.catalogue?.[ref]).toBe(row);
      for (const name of [ref, row]) {
        const pick = entry();
        expect(writeHarnessChatModel({ next: pick, models, model: name }), name).toMatchObject({
          kind: "applied",
          ref,
        });
        expect(pick.acp?.runtimeOptions?.model).toBe(ref);
        expect(`${pick.providerOverride}/${pick.modelOverride}`).toBe(ref);
      }
    }
    expect(writeHarnessChatModel({ next: entry(), models, model: "anthropic/claude-haiku-4-5" }).kind).toBe("refused");
  });
});

/**
 * Frank, 27 Nov 2026: "when i get to the model picker and choose neon it doesnt start at a default model effort". Each
 * model an agy chat offers says the level it starts on where neither the chat nor the agent names one.
 */
// The lead, 27 Nov 2026: Google scopes ACP clients to Gemini; agy's other models stay offered, each with one line.
describe("agy's models outside Gemini", () => {
  it("are offered with one plain line each, and the Gemini ones with none, Neon still the default", async () => {
    const models = (await harnessChatModels({ cfg, sessionKey: KEY }, deps({ lastOffered: () => undefined })))!;
    const note = "Served now; Google says ACP clients get Gemini only, so it may be withdrawn.";
    for (const value of ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b-medium"]) {
      expect(models.models, value).toContain(refOf(value));
      expect(models.notes?.[refOf(value)], value).toBe(note);
    }
    for (const value of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-pro-orchestrator", "gemini-3.8-flash"]) {
      expect(models.notes?.[refOf(value)], value).toBeUndefined();
    }
    expect(models.agentDefault).toBe(refOf("gemini-4-neon"));
  });
});

describe("the level each of agy's models starts on", () => {
  const value = (name: string) => known.find((model) => model.value === name)!;

  it("is the catalogue row's default where the model takes it, else agy's high", async () => {
    const models = (await harnessChatModels({ cfg, sessionKey: KEY }, deps({ lastOffered: () => undefined })))!;
    expect(models.effort).toBeUndefined();
    expect(models.defaultEfforts?.[refOf("gemini-4-neon")]).toBe("high");
    expect(models.defaultEfforts?.[refOf("gemini-4-hydrogen")]).toBe("high");
    expect(models.defaultEfforts?.[refOf("gemini-4-carbon")]).toBe("medium");
    // A Claude model under agy takes low to high only, and starts on a level it takes.
    const claude = refOf("claude-opus-5-5");
    expect(models.efforts?.[claude]).toEqual(["low", "medium", "high"]);
    expect(value("claude-opus-5-5").levels).toContain(models.defaultEfforts?.[claude]);
    // A model that takes no level starts on none.
    expect(models.defaultEfforts?.[refOf(bare.value)]).toBeUndefined();
  });

  it("reads the catalogue's default through its dependency, kept to the model's levels", async () => {
    const models = (await harnessChatModels(
      { cfg, sessionKey: KEY },
      deps({ lastOffered: () => undefined, catalogueDefaultEffort: (row) => (row.endsWith("neon") ? "xhigh" : "max") }),
    ))!;
    expect(models.defaultEfforts?.[refOf("gemini-4-neon")]).toBe("xhigh");
    // `max` is no level agy's Carbon takes, so it starts on agy's own high.
    expect(models.defaultEfforts?.[refOf("gemini-4-carbon")]).toBe("high");
  });
});
