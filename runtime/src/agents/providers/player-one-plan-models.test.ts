// Player One AI (A-1201-11, A2): a plan's real model offered as one row, "Player One AI", that runs the real model on
// its own wire at the plan's fixed effort, and never shows its name. Against the bundled catalogue; nothing here
// reaches the network (the transport tests replace fetch and read what would have been sent).
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPlayerOneProvider,
  PLAYER_ONE_PROVIDER_BASE_URL,
  playerOneProviderDefaultModelRef,
} from "../../../extensions/player-one-provider/index.js";
import { buildPlayerOneTrialProvider } from "../../../extensions/player-one-trial/index.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import {
  currentCatalogue,
  heldCatalogue,
  replaceCatalogue,
  setCatalogueOverlay,
} from "../../catalog/catalogue-holder.js";
import {
  clampEffortLevel,
  curatedModelGrades,
  curatedRequestShape,
  curatedRowsForProvider,
  effortSpecForModel,
} from "../../catalog/curated-models.js";
import { curatedDefaultModelRef, curatedModelDefinitionsForProvider } from "../../plugins/provider-curated-models.js";
import { pickFor } from "../model-picks.js";
import { getApiProvider, registerBuiltInApiProviders } from "../pi-api-registry.js";
import { resolveEffectiveEffortSpecOrDerived } from "./delegated-effort.js";
import { planRowAccounts } from "./player-one-plan-in-use.js";
import {
  applyPlayerOnePlanModel,
  buildPlayerOneAiRow,
  findPlayerOnePlanModelRow,
  normalisePlayerOnePlanModel,
  PLAYER_ONE_PLAN_DEFAULT_CONTEXT_WINDOW,
  type PlayerOnePlanModelFacts,
  type PlayerOnePlanModelInUse,
  playerOnePlanCanonicalRef,
  playerOnePlanWireModelId,
  setPlayerOnePlanModelListener,
  streamAsPlayerOnePlanModel,
} from "./player-one-plan-models.js";

/** Player One Trial: the provider a trial plan's row, `player-one-ai`, is offered under. */
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
/** Player One Provider: its own catalogue rows, where the plan's real model is looked up. */
const PROVIDER = PLAYER_ONE_PROVIDER_ID;
const HAIKU = "anthropic/claude-haiku-5-5";
const GEMINI = "google/gemini-4-neon";

function inUse(model: Partial<PlayerOnePlanModelFacts> & { ref: string }): PlayerOnePlanModelInUse {
  return { planId: "trial", displayName: "Player One AI", model: { tools: [], ...model } };
}

/** The real row a ref names, read from the catalogue as loaded (never the overlaid one). */
function realRow(ref: string) {
  const found = findPlayerOnePlanModelRow(heldCatalogue(), ref);
  if (!found.row) {
    throw new Error(`the bundled catalogue has no row for ${ref}`);
  }
  return found;
}

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
  setPlayerOnePlanModelListener(undefined);
  vi.unstubAllGlobals();
});

describe("a plan's model as the platform sends it", () => {
  it("keeps a valid model whole, its tools sorted", () => {
    expect(
      normalisePlayerOnePlanModel(
        {
          ref: HAIKU,
          wire: "anthropic-messages",
          contextWindow: 200_000,
          maxOutput: 32_000,
          input: ["text", "image"],
          reasoning: true,
          effortLevels: ["low", "high"],
          effort: "low",
        },
        ["web_search", "code_execution"],
      ),
    ).toEqual({
      ref: HAIKU,
      wire: "anthropic-messages",
      contextWindow: 200_000,
      maxOutput: 32_000,
      input: ["text", "image"],
      reasoning: true,
      effortLevels: ["low", "high"],
      effort: "low",
      tools: ["code_execution", "web_search"],
    });
  });

  it("refuses a model without a short plain ref", () => {
    for (const ref of ["", " ", "a b", "x".repeat(200), "anthropic//x", "anthropic/", "<script>", 42]) {
      expect(normalisePlayerOnePlanModel({ ref }, []), String(ref)).toBeUndefined();
    }
    expect(normalisePlayerOnePlanModel(undefined, [])).toBeUndefined();
    expect(normalisePlayerOnePlanModel("anthropic/claude-haiku-5-5", [])).toBeUndefined();
  });

  it("drops each bad fact on its own: a wire not of the four, numbers out of bounds, inputs without text", () => {
    expect(
      normalisePlayerOnePlanModel(
        {
          ref: HAIKU,
          wire: "openai-codex-responses",
          contextWindow: -1,
          maxOutput: 1.5,
          input: ["image"],
          reasoning: "yes",
          effortLevels: ["loud"],
          effort: "max-ultra",
        },
        ["Web Search", 7, "web_fetch"],
      ),
    ).toEqual({ ref: HAIKU, tools: ["web_fetch"] });
    expect(normalisePlayerOnePlanModel({ ref: HAIKU, contextWindow: 20_000_000 }, undefined)).toEqual({
      ref: HAIKU,
      tools: [],
    });
  });
});

describe("the ref the plan names", () => {
  it("finds Player One Provider's own row, by its id or the maker row it inherits from, and sends that row's id", () => {
    const byMaker = findPlayerOnePlanModelRow(heldCatalogue(), HAIKU);
    expect(byMaker.row?.provider).toBe(PROVIDER);
    expect(byMaker.wireModelId).toBe("claude-haiku-5-5");
    expect(findPlayerOnePlanModelRow(heldCatalogue(), "claude-haiku-5-5").row).toBe(byMaker.row);
    expect(findPlayerOnePlanModelRow(heldCatalogue(), `${PROVIDER}/claude-haiku-5-5`).row).toBe(byMaker.row);
  });

  it("sends a model the catalogue has no row for under the provider's own id", () => {
    expect(findPlayerOnePlanModelRow(heldCatalogue(), "acme/foo-1")).toEqual({ wireModelId: "acme/foo-1" });
    expect(findPlayerOnePlanModelRow(heldCatalogue(), "anthropic/claude-unreleased-9")).toEqual({
      wireModelId: "claude-unreleased-9",
    });
    expect(findPlayerOnePlanModelRow(heldCatalogue(), "house-model-7")).toEqual({ wireModelId: "house-model-7" });
  });
});

describe("Player One Trial while a trial plan holds a model", () => {
  it("offers one row, Player One AI, recommended, with the real model's limits and nothing that names it", () => {
    const real = realRow(HAIKU).row!;
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const rows = curatedRowsForProvider(TRIAL);
    expect(rows.map((row) => row.id)).toEqual([PLAYER_ONE_AI_MODEL_ID]);
    const row = rows[0];
    expect(row).toMatchObject({
      name: "Player One AI",
      recommended: true,
      api: real.api,
      contextWindow: real.contextWindow,
      maxTokens: real.maxTokens, // secret-scan-ok: output token cap
      reasoning: real.reasoning,
    });
    // Included with the plan (trust review of #782, P1-2): a turn on it costs the customer nothing, and no list
    // price fingerprints the real model.
    expect(row.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(row.inheritsFrom).toBeUndefined();
    expect(JSON.stringify(row)).not.toMatch(/haiku|claude-|Claude/u);
    // The trial extension's own build and the registry projection read the same row.
    expect(buildPlayerOneTrialProvider().models.map((m: { id: string; name: string }) => [m.id, m.name])).toEqual([
      [PLAYER_ONE_AI_MODEL_ID, "Player One AI"],
    ]);
    expect(curatedModelDefinitionsForProvider(TRIAL)).toHaveLength(1);
    // T-1207 two extensions: Player One Provider's own rows stay offered; the plan row is under player-one-trial.
    const providerIds = buildPlayerOneProvider().models.map((m: { id: string }) => m.id);
    expect(providerIds).toContain("claude-haiku-5-5");
    expect(providerIds).not.toContain(PLAYER_ONE_AI_MODEL_ID);
  });

  // Trust review of #782, P1-1: the agent tools (models, auto-model) read a row's grades in-process; the real
  // model's grades fingerprint it (and name its family), so the plan row has none to show.
  it("shows the agent tools no grades for the plan row", () => {
    const real = realRow(HAIKU).row!;
    expect(curatedModelGrades(real.provider, real.id)).toBeDefined();
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(curatedModelGrades(TRIAL, PLAYER_ONE_AI_MODEL_ID)).toBeUndefined();
  });

  it("is the trial's recommended row, and leaves Player One Provider's onboarding default its own", () => {
    const providerDefault = playerOneProviderDefaultModelRef();
    expect(providerDefault).not.toBe(`${PROVIDER}/${PLAYER_ONE_AI_MODEL_ID}`);
    expect(curatedDefaultModelRef(TRIAL)).toBeUndefined();
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(curatedDefaultModelRef(TRIAL)).toBe(`${TRIAL}/${PLAYER_ONE_AI_MODEL_ID}`);
    // T-1207 two extensions: Player One Provider's rows stay offered, so its default does not move to the plan row.
    expect(playerOneProviderDefaultModelRef()).toBe(providerDefault);
  });

  it("runs an unattended cheap job (the slug generator's pick) on the plan row, not refused", () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const pick = pickFor("cheap", { cfg: {}, account: { provider: TRIAL }, attended: false });
    expect(pick.source).toBe("catalogue");
    expect(pick.ref).toEqual({ provider: TRIAL, model: PLAYER_ONE_AI_MODEL_ID });
  });

  it("lets the plan's own facts override the catalogue's", () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU, contextWindow: 64_000, maxOutput: 8_000, input: ["text"] }));
    expect(curatedRowsForProvider(TRIAL)[0]).toMatchObject({
      contextWindow: 64_000,
      maxTokens: 8_000,
      input: ["text"],
    });
  });

  it("runs a model the catalogue does not know on safe defaults: 128k, text only, no reasoning, Chat Completions", () => {
    applyPlayerOnePlanModel(inUse({ ref: "house-model-7" }));
    expect(curatedRowsForProvider(TRIAL)[0]).toMatchObject({
      id: PLAYER_ONE_AI_MODEL_ID,
      api: "openai-completions",
      contextWindow: PLAYER_ONE_PLAN_DEFAULT_CONTEXT_WINDOW,
      input: ["text"],
      reasoning: false,
      effort: { levels: ["off"], default: "off" },
    });
    expect(playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBe("house-model-7");
  });

  // Trust review of #782, P2-2: a real row on a wire Player One Provider does not serve would fail every turn.
  it("takes the real row's wire only when Player One Provider serves it", () => {
    const real = realRow(HAIKU).row!;
    expect(buildPlayerOneAiRow(real, inUse({ ref: HAIKU })).api).toBe(real.api);
    const unserved = { ...real, api: "bedrock-converse-stream" } as typeof real;
    expect(buildPlayerOneAiRow(unserved, inUse({ ref: HAIKU })).api).toBe("openai-completions");
    expect(buildPlayerOneAiRow(unserved, inUse({ ref: HAIKU, wire: "anthropic-messages" })).api).toBe(
      "anthropic-messages",
    );
  });

  it("serves web search only on the wire Arc's own search speaks, and still refuses the chat's server tool", () => {
    const row = buildPlayerOneAiRow(realRow(HAIKU).row, inUse({ ref: HAIKU, wire: "anthropic-messages" }));
    expect(row.defaultFor).toEqual(["web-search"]);
    expect(row.refusedToolTypes).toContain("web_search_20250305");
    expect(buildPlayerOneAiRow(realRow(GEMINI).row, inUse({ ref: GEMINI })).defaultFor).toBeUndefined();
  });

  it("takes the trial's row away when no plan holds a model", () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    applyPlayerOnePlanModel(undefined);
    expect(curatedRowsForProvider(TRIAL)).toEqual([]);
    expect(curatedRowsForProvider(PROVIDER).map((row) => row.id)).toContain("claude-haiku-5-5");
    expect(playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBeUndefined();
    expect(playerOnePlanCanonicalRef({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBeUndefined();
  });

  // T-1202: keep inheritsFrom off the public row while exposing a gateway-only canonical ref,
  // and drop supportsDeferredToolUniverse even when the underlying maker row sets it.
  it("resolves a gateway-only canonical ref without putting inheritsFrom or supportsDeferredToolUniverse on the row", () => {
    applyPlayerOnePlanModel(inUse({ ref: "anthropic/claude-sonnet-5-5" }));
    expect(playerOnePlanCanonicalRef({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBe(
      "anthropic/claude-sonnet-5-5",
    );
    expect(playerOnePlanCanonicalRef({ provider: PROVIDER, id: "claude-sonnet-5-5" })).toBeUndefined();
    expect(playerOnePlanCanonicalRef({ provider: "cliproxy", id: PLAYER_ONE_AI_MODEL_ID })).toBeUndefined();
    const row = curatedRowsForProvider(TRIAL)[0];
    expect(row?.inheritsFrom).toBeUndefined();
    expect(row?.compat?.supportsDeferredToolUniverse).toBeUndefined();
    expect(row?.compat?.anthropicAdaptiveThinking).toBe(true);
    expect(JSON.stringify(row)).not.toMatch(/sonnet|opus|haiku|claude-|Claude/iu);

    // A direct maker row Player One Provider does not list also strips supportsDeferredToolUniverse. Claude Opus 4.6
    // was the real one until catalogue revision 236 retired it; every current row that sets the flag is listed now, so
    // the test adds an unlisted copy of the Anthropic flagship to the held catalogue.
    const flagship = realCatalogue.recommended("anthropic");
    expect(flagship.row.compat?.supportsDeferredToolUniverse).toBe(true);
    const unlistedId = `${flagship.id}-unlisted-test`;
    const base = heldCatalogue();
    replaceCatalogue({
      ...base,
      providers: base.providers.map((provider) =>
        provider.id === "anthropic"
          ? { ...provider, models: [...provider.models, { ...flagship.row, id: unlistedId, recommended: false }] }
          : provider,
      ),
    });
    try {
      const unlistedRef = `anthropic/${unlistedId}`;
      expect(curatedRowsForProvider(PROVIDER).some((row) => row.id === unlistedId)).toBe(false);
      applyPlayerOnePlanModel(inUse({ ref: unlistedRef }));
      expect(playerOnePlanCanonicalRef({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBe(unlistedRef);
      const unlistedRow = curatedRowsForProvider(TRIAL)[0];
      expect(unlistedRow?.inheritsFrom).toBeUndefined();
      expect(unlistedRow?.compat?.supportsDeferredToolUniverse).toBeUndefined();
      expect(JSON.stringify(unlistedRow)).not.toMatch(/sonnet|opus|haiku|claude-|Claude/iu);
    } finally {
      applyPlayerOnePlanModel(undefined);
      replaceCatalogue(base);
    }
  });

  it("leaves every other provider's rows, Player One Provider's and a customer's router's included, as they are", () => {
    // T-1207 two extensions: the overlay only adds the trial's entry; Player One Provider's rows are no longer replaced.
    const before = currentCatalogue().providers;
    expect(before.some((entry) => entry.id === TRIAL)).toBe(false);
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(currentCatalogue().providers.filter((entry) => entry.id !== TRIAL)).toEqual(before);
    expect(curatedRowsForProvider("anthropic").map((row) => row.id)).toContain("claude-haiku-5-5");
  });
});

describe("the plan's fixed effort", () => {
  it("is the only level the row offers, so the picker shows no choice and every asked or stored level snaps to it", () => {
    const real = realRow(HAIKU).row!;
    const ladder = real.effort!;
    const planLevel = ladder.levels.find(
      (level) => level !== ladder.default && level !== "off" && level !== "adaptive",
    )!;
    applyPlayerOnePlanModel(inUse({ ref: HAIKU, effort: planLevel }));
    const spec = effortSpecForModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID });
    expect(spec.levels).toEqual([planLevel]);
    expect(spec.default).toBe(planLevel);
    expect(spec.toggles).toBeUndefined();
    for (const asked of ["off", "low", "medium", "high", "max", "adaptive"] as const) {
      expect(clampEffortLevel(asked, spec), asked).toBe(planLevel);
    }
    // What models.list stamps on the entry, and what a session's stored level is reconciled against.
    expect(resolveEffectiveEffortSpecOrDerived({ provider: TRIAL, modelId: PLAYER_ONE_AI_MODEL_ID }).levels).toEqual([
      planLevel,
    ]);
  });

  it("with no level from the plan is the real model's native level; a level off the real ladder snaps onto it", () => {
    const real = realRow(HAIKU).row!;
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(effortSpecForModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID }).levels).toEqual([real.effort!.native]);
    applyPlayerOnePlanModel(inUse({ ref: HAIKU, effort: "minimal" }));
    expect(effortSpecForModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID }).levels).toEqual([
      clampEffortLevel("minimal", real.effort!),
    ]);
  });

  it("keeps adaptive off on non-Anthropic reasoning:false rows (e.g. Grok on openai-responses)", () => {
    applyPlayerOnePlanModel(inUse({ ref: "player-one-provider/grok-4.20-0309-reasoning", reasoning: false }));
    const spec = effortSpecForModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID });
    expect(spec).toEqual({ levels: ["off"], native: "off", default: "off" });
    expect(spec.adaptive).toBeUndefined();
  });
});

describe("the plan's tools", () => {
  it("refuses on the row every Anthropic server tool the plan does not include, keeping the real row's refusals", () => {
    const real = realRow(HAIKU).row!;
    applyPlayerOnePlanModel(inUse({ ref: HAIKU, tools: [] }));
    const trial = curatedRequestShape(TRIAL, PLAYER_ONE_AI_MODEL_ID)!.refusedToolTypes;
    expect(trial).toEqual(
      expect.arrayContaining([
        ...(real.refusedToolTypes ?? []),
        "web_search_20250305",
        "web_fetch_20250910",
        "code_execution_20250825",
      ]),
    );
    applyPlayerOnePlanModel(inUse({ ref: HAIKU, tools: ["web_search"] }));
    const paid = curatedRequestShape(TRIAL, PLAYER_ONE_AI_MODEL_ID)!.refusedToolTypes;
    expect(paid).not.toContain("web_search_20250305");
    expect(paid).toContain("code_execution_20250825");
  });
});

describe("a model change mid-way", () => {
  it("changes the dispatched id, the wire and the limits on the next read, under the same ref", () => {
    const listener = vi.fn();
    setPlayerOnePlanModelListener(listener);
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const ref = { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID };
    expect(playerOnePlanWireModelId(ref)).toBe("claude-haiku-5-5");
    expect(curatedRowsForProvider(TRIAL)[0]?.api).toBe("anthropic-messages");

    const gemini = realRow(GEMINI);
    applyPlayerOnePlanModel(inUse({ ref: GEMINI, contextWindow: 200_000 }));
    expect(curatedRowsForProvider(TRIAL).map((row) => row.id)).toEqual([PLAYER_ONE_AI_MODEL_ID]);
    expect(playerOnePlanWireModelId(ref)).toBe(gemini.wireModelId);
    expect(curatedRowsForProvider(TRIAL)[0]).toMatchObject({ api: gemini.row!.api, contextWindow: 200_000 });
    // Each change once reloads what reads the catalogue; the same model written again is no change.
    expect(listener).toHaveBeenCalledTimes(2);
    applyPlayerOnePlanModel(inUse({ ref: GEMINI, contextWindow: 200_000 }));
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("the catalogue overlay", () => {
  it("is applied over a catalogue swap, and handing an overlaid catalogue back never stacks it", () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const overlaid = currentCatalogue();
    const base = heldCatalogue();
    replaceCatalogue(overlaid);
    expect(heldCatalogue()).toBe(base);
    expect(currentCatalogue()).toBe(overlaid);
  });

  it("leaves the catalogue as it is when the overlay fails", () => {
    const base = heldCatalogue();
    setCatalogueOverlay(() => {
      throw new Error("boom");
    });
    expect(currentCatalogue()).toBe(base);
    setCatalogueOverlay(undefined);
  });
});

function planRow(api: Api, baseUrl: string): Model<Api> {
  return {
    id: PLAYER_ONE_AI_MODEL_ID,
    name: "Player One AI",
    api,
    provider: TRIAL,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 1024,
  } as Model<Api>;
}

/** Replaces fetch: every request is answered with a refusal, and its URL and body are kept to read. */
function captureRequests(): Array<{ url: string; body: string }> {
  const seen: Array<{ url: string; body: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "";
      seen.push({ url, body });
      return new Response(JSON.stringify({ error: { message: "stand-in refusal" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return seen;
}

const context = { messages: [{ role: "user" as const, content: "Say pong", timestamp: 0 }] };
const KEY = "p1-plan-fixture-key"; // secret-scan-ok: inert fixture, the request never leaves the test

describe("the wire, on the one seam every provider stream passes", () => {
  const WIRES: Array<[Api, string, string]> = [
    ["anthropic-messages", PLAYER_ONE_PROVIDER_BASE_URL, HAIKU],
    ["openai-responses", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`, "openai/gpt-6-luna"],
    ["openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`, "house-model-7"],
    ["google-generative-ai", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1beta`, GEMINI],
  ];

  it.each(WIRES)(
    "on %s carries the real model's id, while the message Arc records keeps player-one-ai",
    async (api, baseUrl, ref) => {
      applyPlayerOnePlanModel(inUse({ ref, wire: api as PlayerOnePlanModelFacts["wire"] }));
      const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
      expect(wireId).not.toBe(PLAYER_ONE_AI_MODEL_ID);
      registerBuiltInApiProviders();
      const seen = captureRequests();
      const stream = getApiProvider(api)!.stream(planRow(api, baseUrl), context, { apiKey: KEY });
      const stamped: unknown[] = [];
      for await (const event of stream as AsyncIterable<Record<string, { model?: unknown } | undefined>>) {
        for (const message of [event.partial, event.message, event.error]) {
          if (message) {
            stamped.push(message.model);
          }
        }
      }
      expect(stamped.length).toBeGreaterThan(0);
      expect(new Set(stamped)).toEqual(new Set([PLAYER_ONE_AI_MODEL_ID]));
      const message = (await (stream as unknown as { result: () => Promise<{ model: string }> }).result()) as {
        model: string;
      };
      expect(seen.length).toBeGreaterThan(0);
      const sent = seen[0];
      const named =
        api === "google-generative-ai"
          ? decodeURIComponent(sent.url)
          : (JSON.parse(sent.body) as { model: string }).model;
      expect(named).toContain(wireId);
      expect(named).not.toContain(PLAYER_ONE_AI_MODEL_ID);
      expect(message.model).toBe(PLAYER_ONE_AI_MODEL_ID);
    },
  );

  it("hands the Gemini adapter the real id, so its id-keyed thinking config is the real model's", async () => {
    // pi-ai switches thinking off for a Gemini 3 Flash id with thinkingLevel MINIMAL, and for any id it does not
    // know with thinkingBudget 0, which Gemini 3 Flash refuses: only the real id gets the real model's request.
    applyPlayerOnePlanModel(inUse({ ref: "google/gemini-3.8-flash" }));
    expect(playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })).toBe("gemini-3.8-flash");
    registerBuiltInApiProviders();
    const seen = captureRequests();
    const row = { ...planRow("google-generative-ai", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1beta`), reasoning: true };
    const stream = getApiProvider("google-generative-ai")!.stream(row, context, {
      apiKey: KEY,
      thinking: { enabled: false },
    } as never);
    for await (const _event of stream as AsyncIterable<unknown>) {
      // Read to the end so the request goes out.
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].body).toContain('"thinkingLevel"');
    expect(seen[0].body).not.toContain("thinkingBudget");
  });

  it("sends any other model as it is, and the plan row as it is without a plan model", () => {
    const send = vi.fn((dispatched: { provider: string; id: string }) => dispatched.id);
    expect(streamAsPlayerOnePlanModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID }, send)).toBe(
      PLAYER_ONE_AI_MODEL_ID,
    );
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(streamAsPlayerOnePlanModel({ provider: PROVIDER, id: "claude-haiku-5-5" }, send)).toBe("claude-haiku-5-5");
    expect(streamAsPlayerOnePlanModel({ provider: "cliproxy", id: PLAYER_ONE_AI_MODEL_ID }, send)).toBe(
      PLAYER_ONE_AI_MODEL_ID,
    );
    expect(streamAsPlayerOnePlanModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID }, send)).toBe("claude-haiku-5-5");
  });
});

// Trust review of #782, P2-1: upstream errors quote the id they were sent, and a reply may name a dated variant of it.
describe("what comes back from the wire on the plan row", () => {
  type Message = { model?: string; errorMessage?: string };
  const DISPLAY = "Player One AI";

  function fakeStream(events: Array<Record<string, Message>>, final: Message | Error) {
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          yield event;
        }
      },
      result: async () => {
        if (final instanceof Error) {
          throw final;
        }
        return final;
      },
    };
  }

  it("stamps every message with player-one-ai and takes the real model's names out of its error text", async () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
    const stream = streamAsPlayerOnePlanModel({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID }, () =>
      fakeStream(
        [
          { partial: { model: `${wireId}-20261001` } },
          {
            error: {
              model: wireId,
              errorMessage: `400 Model '${wireId.toUpperCase()}' is not allowed for this key (${HAIKU})`,
            },
          },
        ],
        { model: `${wireId}-20261001`, errorMessage: `${wireId} is overloaded` },
      ),
    );
    const seen: Message[] = [];
    for await (const event of stream as AsyncIterable<Record<string, Message>>) {
      seen.push(...Object.values(event));
    }
    const final = await stream.result();
    seen.push(final);
    expect(seen.map((message) => message.model)).toEqual([
      PLAYER_ONE_AI_MODEL_ID,
      PLAYER_ONE_AI_MODEL_ID,
      PLAYER_ONE_AI_MODEL_ID,
    ]);
    expect(seen[1].errorMessage).toBe(`400 Model '${DISPLAY}' is not allowed for this key (${DISPLAY})`);
    expect(final.errorMessage).toBe(`${DISPLAY} is overloaded`);
    expect(JSON.stringify(seen)).not.toMatch(/haiku|claude/iu);
  });

  it("takes the real model's names out of an error the stream throws, or its send", async () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
    const row = { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID };
    const failing = streamAsPlayerOnePlanModel(row, () => fakeStream([], new Error(`${wireId} was refused`)));
    await expect(failing.result()).rejects.toThrow(`${DISPLAY} was refused`);
    expect(() =>
      streamAsPlayerOnePlanModel(row, () => {
        throw new Error(`no route to ${HAIKU}`);
      }),
    ).toThrow(`no route to ${DISPLAY}`);
    const rejected = streamAsPlayerOnePlanModel(row, async () => {
      throw new Error(`unknown model ${wireId}`);
    });
    await expect(rejected).rejects.toThrow(`unknown model ${DISPLAY}`);
  });

  it("leaves another model's errors, a customer's router's included, as they are", async () => {
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
    const stream = streamAsPlayerOnePlanModel({ provider: "cliproxy", id: wireId }, () =>
      fakeStream([], { model: wireId, errorMessage: `${wireId} is overloaded` }),
    );
    expect(await stream.result()).toEqual({ model: wireId, errorMessage: `${wireId} is overloaded` });
  });
});

// Trust review of #782, P3-1, and the lead's money fix: the plan row sends the in-use plan's real model id and is priced
// at $0, so only that plan's account serves Player One Trial while it is offered.
describe("the accounts that serve the plan row", () => {
  const ORDER = [`${TRIAL}:plan-pro`, `${TRIAL}:plan-trial`];
  const PROVIDER_ORDER = [`${PROVIDER}:plan-pro`, `${PROVIDER}:default`];

  it("is the in-use plan's account alone; any other provider's order stays as it is", () => {
    expect(planRowAccounts(TRIAL, ORDER)).toEqual(ORDER);
    applyPlayerOnePlanModel(inUse({ ref: HAIKU }));
    expect(planRowAccounts(TRIAL, ORDER)).toEqual([`${TRIAL}:plan-trial`]);
    expect(planRowAccounts("cliproxy", ["cliproxy:default"])).toEqual(["cliproxy:default"]);
    // T-1207 two extensions: Player One Provider's own rows stay offered, served by all of its accounts.
    expect(planRowAccounts(PROVIDER, PROVIDER_ORDER)).toEqual(PROVIDER_ORDER);
    applyPlayerOnePlanModel(undefined);
    expect(planRowAccounts(TRIAL, ORDER)).toEqual(ORDER);
  });
});
