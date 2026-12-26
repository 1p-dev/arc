import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Characterisation pins for the two smallest model modules in chunk 11, both of
 * which had NO test of their own: `agents/tools/model-routing-status.ts` (the routing
 * key spelling and the availability vocabulary the `models` and `providers`
 * tools both read) and `agents/tools/session-effort.ts`. Both are runtime
 * modules since chunk 11; this suite moved with them in specifier only.
 *
 * They matter more than their size. `modelRoutingKey` is a second spelling of
 * `runtime/src/agents/model-key.ts`'s `modelKey`, which exists as a zero-import
 * leaf precisely so consumers can afford to import it; and
 * `automaticRoutingStatus`'s `manualSelectionAvailable` rule is the one place
 * that says WHICH unavailability an operator can still override by hand. When
 * these collapse onto the runtime's owners, these cases are what proves the
 * answers did not move.
 */

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let chatActivity: Record<string, unknown> | null = null;
let routingGet: Record<string, unknown> = {};
let requestThrows: Error | null = null;

/**
 * The modules moved to the runtime in chunk 11, so they import the loopback
 * client DIRECTLY instead of through `player-one/plugin-sdk/player-one-gateway`. Mocking
 * the seam here would be inert -- the suite would pass while every case ran
 * against a real connection attempt -- so the mock follows the import.
 */
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  // Enumerated rather than spread over `importOriginal`: the real client's
  // graph reaches the session tools and fails at import here.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (requestThrows) throw requestThrows;
        if (method === "chat.activity") return chatActivity;
        if (method === "routing.get") return routingGet;
        return {};
      },
    }),
}));

const {
  automaticRoutingStatus,
  findRoutingUnavailable,
  indexRoutingUnavailable,
  modelRoutingKey,
  readRoutingUnavailableModels,
} = await import("../../runtime/src/agents/tools/model-routing-status.js");
const { getResolvedSessionEffort } = await import(
  "../../runtime/src/agents/tools/session-effort.js"
);

beforeEach(() => {
  requests.length = 0;
  chatActivity = null;
  routingGet = {};
  requestThrows = null;
});

describe("modelRoutingKey", () => {
  it("prefixes a bare model id with its provider", () => {
    expect(modelRoutingKey("anthropic", "claude-opus-4-8")).toBe("anthropic/claude-opus-4-8");
  });

  it("is idempotent: a ref that already carries the provider is returned unchanged", () => {
    // The property that lets both tools pass either shape through one helper.
    expect(modelRoutingKey("anthropic", "anthropic/claude-opus-4-8")).toBe(
      "anthropic/claude-opus-4-8",
    );
    expect(modelRoutingKey("anthropic", modelRoutingKey("anthropic", "claude-opus-4-8"))).toBe(
      "anthropic/claude-opus-4-8",
    );
  });

  it("matches the existing prefix case-insensitively but preserves the model's own case", () => {
    // Deliberate asymmetry: the CHECK is lowercased, the OUTPUT is not. A model
    // id keeps the case the catalogue gave it.
    expect(modelRoutingKey("Anthropic", "ANTHROPIC/Claude-Opus")).toBe("ANTHROPIC/Claude-Opus");
    expect(modelRoutingKey("anthropic", "Claude-Opus")).toBe("anthropic/Claude-Opus");
  });

  it("trims surrounding whitespace on both halves", () => {
    expect(modelRoutingKey("  anthropic  ", "  claude-opus-4-8  ")).toBe(
      "anthropic/claude-opus-4-8",
    );
  });
});

describe("routing-unavailable lookup", () => {
  const rows = [
    { modelKey: "anthropic/claude-off-5", reason: "operator_ignored" as const },
    { modelKey: "openai/GPT-Retired", reason: "not_in_catalog" as const },
  ];

  it("indexes on the lowercased key", () => {
    const index = indexRoutingUnavailable([...rows]);
    expect(index.get("openai/gpt-retired")).toBe("not_in_catalog");
    expect(index.get("openai/GPT-Retired")).toBeUndefined();
  });

  it("finds a row case-insensitively, from either key shape", () => {
    expect(findRoutingUnavailable([...rows], "openai", "gpt-retired")?.reason).toBe(
      "not_in_catalog",
    );
    expect(findRoutingUnavailable([...rows], "openai", "openai/GPT-RETIRED")?.reason).toBe(
      "not_in_catalog",
    );
  });

  it("finds nothing when either half is absent, rather than matching a partial key", () => {
    expect(findRoutingUnavailable([...rows], null, "gpt-retired")).toBeUndefined();
    expect(findRoutingUnavailable([...rows], "openai", null)).toBeUndefined();
    expect(findRoutingUnavailable([...rows], "", "gpt-retired")).toBeUndefined();
  });
});

describe("automaticRoutingStatus", () => {
  it("is eligible when there is no reason", () => {
    expect(automaticRoutingStatus()).toEqual({ status: "eligible" });
    expect(automaticRoutingStatus(undefined)).toEqual({ status: "eligible" });
  });

  it("says a model can be picked for Arc's own chats only when its provider couldn't find it", () => {
    // The rule that decides what the agent may still do about it: a model the
    // operator ignored can't be picked for one of Arc's own chats, and one that
    // is not in the catalogue can't be selected at all. A model a provider said
    // it couldn't find can still be picked, since that answer may have passed.
    for (const reason of ["operator_ignored", "not_in_catalog"] as const) {
      expect(automaticRoutingStatus(reason)).toEqual({
        status: "skipped",
        reason,
        manualSelectionAvailable: false,
      });
    }
    expect(automaticRoutingStatus("model_not_found")).toEqual({
      status: "skipped",
      reason: "model_not_found",
      manualSelectionAvailable: true,
    });
  });
});

describe("readRoutingUnavailableModels", () => {
  it("reads routing.get and returns its unavailable rows", async () => {
    routingGet = { unavailable: [{ modelKey: "a/b", reason: "operator_ignored" }] };
    await expect(readRoutingUnavailableModels()).resolves.toEqual([
      { modelKey: "a/b", reason: "operator_ignored" },
    ]);
    expect(requests).toEqual([{ method: "routing.get", params: {} }]);
  });

  it("answers an empty list when the gateway omits or malforms the field", async () => {
    routingGet = {};
    await expect(readRoutingUnavailableModels()).resolves.toEqual([]);
    routingGet = { unavailable: "not-an-array" };
    await expect(readRoutingUnavailableModels()).resolves.toEqual([]);
  });
});

describe("getResolvedSessionEffort", () => {
  it("returns the gateway's level with its provenance", async () => {
    chatActivity = {
      thinkingLevel: "high",
      thinkingLevelIsOverride: true,
      thinkingLevelSource: "session",
      thinkingLevelRuleId: null,
    };
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toEqual({
      thinkingLevel: "high",
      isOverride: true,
      source: "session",
      ruleId: null,
    });
    expect(requests).toEqual([
      { method: "chat.activity", params: { sessionKey: "agent:main:x" } },
    ]);
  });

  it("leaves isOverride NULL when the gateway does not report provenance", async () => {
    // An older runtime answers a level and no provenance. Null is not false:
    // the tool must be able to say "I do not know whether this is an override"
    // rather than assert that it is not.
    chatActivity = { thinkingLevel: "medium" };
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toEqual({
      thinkingLevel: "medium",
      isOverride: null,
      source: null,
      ruleId: null,
    });
  });

  it("carries the tier that decided the level, and the rule when a chain entry set it", async () => {
    // A level written on a routing chain entry (`provider/model[level]`) is
    // reported as such, with the rule that owns the entry, so the tools can
    // say where the effort came from rather than only whether the chat chose it.
    chatActivity = {
      thinkingLevel: "low",
      thinkingLevelIsOverride: false,
      thinkingLevelSource: "entry",
      thinkingLevelRuleId: "voice-tiers",
    };
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toEqual({
      thinkingLevel: "low",
      isOverride: false,
      source: "entry",
      ruleId: "voice-tiers",
    });
  });

  it("fails soft to null on an empty session key, an empty level, or a throwing gateway", async () => {
    await expect(getResolvedSessionEffort("")).resolves.toBeNull();
    expect(requests).toEqual([]);

    chatActivity = { thinkingLevel: "" };
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toBeNull();

    chatActivity = null;
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toBeNull();

    requestThrows = new Error("gateway down");
    await expect(getResolvedSessionEffort("agent:main:x")).resolves.toBeNull();
  });
});
