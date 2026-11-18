import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { isEffortAdjustable, toModelEntry } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { runProtocolProxyModel } from "../gateway/protocol-proxy-inference.js";
import { upstreamResponsesBody } from "../gateway/protocol-proxy-responses-wire.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { resolveCompactorReasoningLevel } from "./compactor-call.js";
import { completeSimple, getBuiltInApiProvider, streamSimple } from "./pi-api-registry.js";
import { __testing as extraParamsTesting, applyExtraParamsToAgent } from "./pi-embedded-runner/extra-params.js";
import { mapThinkingLevel } from "./pi-embedded-runner/utils.js";
import { __testing as providerCapabilitiesTesting } from "./provider-capabilities.js";
import { accountProbeDeps, probeProviderAccount } from "./providers/account-probe.js";

// The catalogue's effort contract (reasoning-effort-contract.ts): a row whose
// effort is not adjustable gets no reasoning effort in its request, on every
// path. xAI refused grok-build-0.1's with 400 "Model grok-build-0.1 does not
// support parameter reasoningEffort" on the provider Test and on chat.
//
// The requests are the real ones: pi-ai's own serialisers under the runtime's
// stacks, read from the body fetch receives. Nothing is dispatched: fetch
// answers 400, which every adapter treats as final.

type Body = Record<string, unknown>;

let bodies: Body[] = [];
let realFetch: typeof globalThis.fetch;

beforeAll(() => {
  // The provider plugin hooks are not what this pins, and a provider outside
  // the static capability table would load the whole plugin registry.
  extraParamsTesting.setProviderRuntimeDepsForTest({
    prepareProviderExtraParams: () => undefined,
    wrapProviderStreamFn: () => undefined,
  });
  providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
});

afterAll(() => {
  extraParamsTesting.resetProviderRuntimeDepsForTest();
  providerCapabilitiesTesting.resetDepsForTests();
});

beforeEach(() => {
  bodies = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: { body?: unknown }) => {
    if (typeof init?.body === "string") {
      bodies.push(JSON.parse(init.body) as Body);
    }
    return Promise.resolve(new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 }));
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function modelOf(handle: ModelHandle): Model<Api> {
  const { row } = handle;
  return {
    id: row.id,
    name: row.name,
    api: row.api,
    provider: handle.provider,
    baseUrl: handle.provider === "xai" ? "https://api.x.ai/v1" : "https://fixture.example/v1",
    reasoning: row.reasoning,
    input: row.input.filter((kind) => kind !== "document"),
    cost: row.cost,
    contextWindow: row.contextWindow ?? 128_000,
    maxTokens: row.maxTokens ?? 8_000, // secret-scan-ok: output-token limit
  } as Model<Api>;
}

const context: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

/** The one request fetch received. */
function sentBody(): Body {
  expect(bodies, "one request reached fetch").toHaveLength(1);
  return bodies[0];
}

/** The reasoning effort a request carries, in either OpenAI shape. */
function effortOf(body: Body): unknown {
  return body.reasoning_effort ?? (body.reasoning as { effort?: unknown } | undefined)?.effort;
}

/**
 * A chat turn as run/attempt.ts sends it: the runtime's stream stack over the
 * registry's streamSimple, and pi-agent-core's reasoning option from the
 * chat's level (mapThinkingLevel; off sends none).
 */
async function chatTurn(handle: ModelHandle, level: ThinkLevel, onPayload?: (payload: unknown) => void): Promise<Body> {
  const agent = { streamFn: streamSimple as unknown as StreamFn };
  applyExtraParamsToAgent(agent, undefined, handle.provider, handle.id, undefined, level, "main");
  const reasoning = mapThinkingLevel(level);
  const stream = await agent.streamFn(
    modelOf(handle) as never,
    context as never,
    {
      apiKey: "test-key", // secret-scan-ok: fake test key
      ...(reasoning === "off" ? {} : { reasoning }),
      ...(onPayload ? { onPayload } : {}),
    } as never,
  );
  await stream.result();
  return sentBody();
}

/** The provider Test: probeProviderAccount's own completeSimple call, with only the model lookup and the credential stubbed. */
async function providerTest(handle: ModelHandle): Promise<Body> {
  const saved = { ...accountProbeDeps };
  const model = modelOf(handle);
  Object.assign(accountProbeDeps, {
    discoverAuthStorage: () => ({}),
    discoverModels: async () => ({}),
    resolveModelWithRegistry: () => model,
    getApiKeyForModel: async () => ({ apiKey: "test-key", mode: "api-key", source: "test" }), // secret-scan-ok: fake test key
    prepareProviderRuntimeAuth: async () => undefined,
    prepareModelForSimpleCompletion: () => model,
  });
  try {
    await probeProviderAccount({
      config: {} as PlayerOneConfig,
      provider: handle.provider,
      model: handle.id,
      timeoutMs: 5_000,
      maxTokens: 16,
    });
  } finally {
    Object.assign(accountProbeDeps, saved);
  }
  return sentBody();
}

/** A proxied request: the protocol proxy's fixed transport for the row's API. */
async function proxied(handle: ModelHandle): Promise<Body> {
  const model = modelOf(handle);
  const transport = getBuiltInApiProvider(model.api);
  if (!transport) {
    throw new Error(`no fixed transport for ${model.api}`);
  }
  const stream = runProtocolProxyModel({
    resolved: { id: handle.ref, model, apiKey: "test-key", stream: transport.stream }, // secret-scan-ok: fake test key
    context,
  });
  await stream.result();
  return sentBody();
}

describe("a row whose effort is not adjustable gets no reasoning effort (fixture)", () => {
  useFixtureCatalogue();

  it.each<ThinkLevel>(["high", "adaptive", "off"])(
    "on a chat turn over Responses, with the chat at %s",
    async (level) => {
      // pi-ai sends the mapped level, and "none" with no level at all.
      const body = await chatTurn(fixtureModel("effort-responses-fixed"), level);
      expect(effortOf(body)).toBeUndefined();
    },
  );

  it("on a chat turn over Chat Completions", async () => {
    const body = await chatTurn(fixtureModel("effort-completions-fixed"), "high");
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("when a layer above writes one after pi has built the request", async () => {
    const body = await chatTurn(fixtureModel("effort-responses-fixed"), "high", (payload) => {
      (payload as Body).reasoning = { effort: "high", summary: "auto" };
    });
    expect(body.reasoning).toEqual({ summary: "auto" });
  });

  it("on the provider Test", async () => {
    expect(effortOf(await providerTest(fixtureModel("effort-responses-fixed")))).toBeUndefined();
  });

  it("on a proxied request", async () => {
    expect(effortOf(await proxied(fixtureModel("effort-responses-fixed")))).toBeUndefined();
  });
});

describe("a row with an adjustable effort still gets the level asked for (fixture)", () => {
  useFixtureCatalogue();

  it("over Responses", async () => {
    expect((await chatTurn(fixtureModel("effort-responses-ladder"), "high")).reasoning).toMatchObject({
      effort: "high",
    });
  });

  it("over Chat Completions", async () => {
    expect((await chatTurn(fixtureModel("effort-completions-ladder"), "high")).reasoning_effort).toBe("high");
  });
});

describe("xAI's fixed-reasoning coding row, as shipped", () => {
  /** The xAI row the 400 named: always-on reasoning, and graded a coder rather than a chat driver. */
  function fixedCoder(): ModelHandle {
    return realCatalogue.where("an xAI coding row whose effort is not adjustable", (row) => {
      const entry = toModelEntry(row);
      return (
        row.provider === "xai" &&
        entry.effort !== undefined &&
        !isEffortAdjustable(entry.effort) &&
        entry.capabilities?.coding === "native" &&
        entry.capabilities.agentic !== "native"
      );
    });
  }

  it("gets no reasoning effort when a chat picks it at a level", async () => {
    expect(effortOf(await chatTurn(fixedCoder(), "high"))).toBeUndefined();
  });

  it("gets no reasoning effort on the provider Test", async () => {
    expect(effortOf(await providerTest(fixedCoder()))).toBeUndefined();
  });

  it("leaves xAI's default chat row its level", async () => {
    const recommended = realCatalogue.recommended("xai");
    const spec = toModelEntry(recommended.row).effort;
    expect(spec !== undefined && isEffortAdjustable(spec)).toBe(true);
    expect((await chatTurn(recommended, "high")).reasoning).toMatchObject({ effort: "high" });
  });
});

// A row that lists rungs and no `off` cannot switch thinking off, and refuses
// "none": OpenAI's GPT-6.2 rows answered it with 400 "Supported values are:
// 'low', 'medium', 'high', 'xhigh', and 'max'". pi-ai writes "none" on the
// Responses API whenever a call carries no level (the provider Test, a proxied
// request that sent no effort, a simple completion run with no level), so such
// a row's request carries its lowest rung instead, on every path.

/** A simple completion with no level, as a title, a topic label or a helper chat sends it (simple-completion.ts). */
async function simpleCompletion(handle: ModelHandle): Promise<Body> {
  await completeSimple(modelOf(handle), context, {
    apiKey: "test-key", // secret-scan-ok: fake test key
    maxTokens: 64,
  });
  return sentBody();
}

/** The lowest rung a row lists: what its request carries in place of "none". */
function lowestRung(handle: ModelHandle): string | undefined {
  return handle.row.effort?.levels.find((level) => level !== "off" && level !== "adaptive");
}

describe("a row that cannot switch thinking off gets its lowest rung, never none (fixture)", () => {
  useFixtureCatalogue();
  const alwaysOn = () => fixtureModel("effort-responses-always-on");

  it("is a row that lists rungs and no off", () => {
    expect(alwaysOn().row.effort?.levels).not.toContain("off");
    expect(lowestRung(alwaysOn())).toBe("low");
  });

  it("on the provider Test", async () => {
    expect(effortOf(await providerTest(alwaysOn()))).toBe("low");
  });

  it("on a proxied request that asked for no effort", async () => {
    expect(effortOf(await proxied(alwaysOn()))).toBe("low");
  });

  it("on a simple completion with no level (titles, topic labels, helper chats)", async () => {
    expect(effortOf(await simpleCompletion(alwaysOn()))).toBe("low");
  });

  it("on a chat turn with no level", async () => {
    expect(effortOf(await chatTurn(alwaysOn(), "off"))).toBe("low");
  });

  it("on compaction, which asks for the cheapest level the row lists", async () => {
    const model = modelOf(alwaysOn());
    await completeSimple(model, context, {
      apiKey: "test-key", // secret-scan-ok: fake test key
      maxTokens: 64,
      reasoning: resolveCompactorReasoningLevel(model) as never,
    });
    expect(effortOf(sentBody())).toBe("low");
  });

  it("when a layer above writes none after pi has built the request", async () => {
    const body = await chatTurn(alwaysOn(), "high", (payload) => {
      (payload as Body).reasoning = { effort: "none", summary: "auto" };
    });
    expect(body.reasoning).toEqual({ effort: "low", summary: "auto" });
  });

  it("on the Responses forward route, keeping the rest of reasoning", () => {
    const body = { model: "x", input: "hi", stream: false, reasoning: { effort: "none", summary: "auto" } };
    const sent = upstreamResponsesBody(body, modelOf(alwaysOn()), undefined, {} as ProviderResponsesForward);
    expect(JSON.parse(sent.json).reasoning).toEqual({ effort: "low", summary: "auto" });
    expect(body.reasoning.effort).toBe("none");
  });

  it("keeps the level a chat turn asked for", async () => {
    expect(effortOf(await chatTurn(alwaysOn(), "high"))).toBe("high");
  });

  it("leaves none to a row that lists off", async () => {
    expect(effortOf(await providerTest(fixtureModel("effort-responses-ladder")))).toBe("none");
  });
});

// The Codex wire is left out: pi-ai sends it no effort at all without a level,
// and its client needs a signed-in account's token before it builds a request.
const SWEPT_APIS: ReadonlySet<string> = new Set(["openai-responses", "azure-openai-responses", "openai-completions"]);

describe("every shipped OpenAI-shaped row that cannot switch thinking off is never sent none", () => {
  const rows = realCatalogue
    .all()
    .filter(
      (handle) =>
        SWEPT_APIS.has(handle.row.api ?? "") &&
        handle.row.reasoning === true &&
        lowestRung(handle) !== undefined &&
        !handle.row.effort?.levels.includes("off"),
    );

  it("has rows to sweep", () => {
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(rows.map((handle) => [handle.ref, handle] as const))("%s on the provider Test", async (_ref, handle) => {
    const effort = effortOf(await providerTest(handle));
    expect(effort).not.toBe("none");
    if (effort !== undefined) {
      expect(handle.row.effort?.levels).toContain(effort);
    }
  });

  it.each(rows.map((handle) => [handle.ref, handle] as const))(
    "%s on a proxied request that asked for no effort",
    async (_ref, handle) => {
      const effort = effortOf(await proxied(handle));
      expect(effort).not.toBe("none");
      if (effort !== undefined) {
        expect(handle.row.effort?.levels).toContain(effort);
      }
    },
  );
});
