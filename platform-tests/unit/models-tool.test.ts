import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let configSnapshot: Record<string, unknown>;
let routingUnavailable: Array<{ modelKey: string; reason: string }>;

/**
 * ONE fake runtime behind TWO modules.
 *
 * The tool is still a plugin file and reaches the loopback client through
 * `player-one/plugin-sdk/player-one-gateway`; its helpers moved to the runtime in chunk 11
 * and import `gateway/loopback/client.js` DIRECTLY. Mocking only the seam would
 * leave `chat.activity` and `routing.get` -- the calls the helpers make -- going
 * to a real connection while this file believed it had stubbed the runtime.
 * Both specifiers resolve to the one request router below, which is exactly the
 * topology this suite had before the move.
 */
const withFakeGateway = async (fn: (client: unknown) => Promise<unknown>) =>
  fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "sessions.patch") {
          // #488: the runtime refuses a pin on a switched-off provider; the
          // session keeps its model and the refusal rides the result.
          if (params.model === "anthropic/claude-off-5") {
            return {
              entry: {},
              resolved: { modelProvider: "anthropic", model: "claude-opus-4-8" },
              modelRefused: {
                candidate: "anthropic/claude-off-5",
                message:
                  'Provider "anthropic" is switched off. Re-enable it under Admin → Accounts & Pools to use "anthropic/claude-off-5".',
              },
            };
          }
          const thinkingLevel =
            typeof params.thinkingLevel === "string" ? params.thinkingLevel : "medium";
          return {
            entry: typeof params.thinkingLevel === "string" ? { thinkingLevel } : {},
            resolved: {
              modelProvider: "anthropic",
              model: "claude-opus-4-8",
              thinkingLevel,
              thinkingLevelIsOverride: typeof params.thinkingLevel === "string",
            },
          };
        }
        if (method === "models.list") {
          return {
            models: [
              {
                id: "claude-opus-4-8",
                name: "Claude Opus 4.8",
                provider: "anthropic",
                contextWindow: 200_000,
                recommended: true,
                effort: { levels: ["low", "medium", "high", "max"], default: "high" },
                configuredEffort: "max",
              },
              {
                id: "shared-model",
                provider: "anthropic",
                effort: { levels: ["low", "high"], default: "high" },
                configuredEffort: "high",
              },
              {
                id: "shared-model",
                provider: "openai",
                effort: { levels: ["low", "medium", "high"], default: "medium" },
                configuredEffort: "medium",
              },
            ],
          };
        }
        if (method === "chat.activity") {
          return { thinkingLevel: "max", thinkingLevelIsOverride: false };
        }
        if (method === "routing.get") return { unavailable: routingUnavailable };
        if (method === "routing.model.setIgnored") return { ok: true, changed: true };
        if (method === "config.get") return configSnapshot;
        if (method === "config.patch") return { ok: true };
        return {};
      },
    });

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: (fn: (client: unknown) => Promise<unknown>) => withFakeGateway(fn),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  // Enumerated, not `importOriginal`: the real module's graph reaches the
  // session tools and fails at import inside this suite. Three exports, all of
  // them stubbed, so nothing in the graph gets an undefined binding.
  withLoopbackGateway: (fn: (client: unknown) => Promise<unknown>) => withFakeGateway(fn),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../runtime/src/agents/auth-profiles/onboard-status.js", () => ({
  checkOnboardStatus: () => ({ providers: [] }),
}));
vi.mock("../../runtime/src/sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionContextUsage: async () => ({
    modelProvider: "anthropic",
    model: "claude-sonnet-4-6",
    effective: 10_000,
  }),
}));
/**
 * The tool is a RUNTIME module since chunk 11's unit 1 released it, so it
 * imports these four directly and a mock of the `player-one-model-tool-support` seam
 * would be INERT. Each mock follows its import.
 */
vi.mock("../../runtime/src/agents/providers/provider-display.js", () => ({
  resolveProviderDisplay: (provider: string) => ({ name: provider }),
}));
vi.mock("../../runtime/src/agents/model-billing.js", () => ({
  isSubscriptionServed: () => false,
  accountKindServed: () => "api",
}));
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => "state",
}));
/**
 * The instance-wide actions (`ignore`, `unignore`, `set_effort_default`) are
 * gated on "is the caller the default agent", and the tool learns the default
 * agent from `loadConfig()`. Left real, that is the config of whichever box
 * runs the suite: on a dev machine whose default agent is not `main`, eight
 * cases here went red for the operator's own config, not for anything the
 * tool did (task #82). The suite owns the config it runs against; `{}` means
 * the default agent is `main`, which is what `agent:main:test` claims to be.
 */
const configMem = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock("../../runtime/src/config/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => configMem.config,
}));

import { createModelsTool } from "../../runtime/src/agents/tools/models.js";

type Result = Record<string, unknown>;

const run = (params: Record<string, unknown>): Promise<Result> =>
  (createModelsTool({ sessionKey: "agent:main:test" }).execute as (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<Result>)("call_test", params);

describe("models tool switching", () => {
  beforeEach(() => {
    requests.length = 0;
    configMem.config = {};
    configSnapshot = {
      hash: "config-hash",
      config: {
        agents: {
          defaults: {
            thinkingDefault: "medium",
            models: {
              "anthropic/claude-opus-4-8": { params: { thinking: "max" } },
              "legacy/missing-model": { params: { thinking: "low" } },
            },
          },
        },
      },
    };
    routingUnavailable = [
      {
        modelKey: "anthropic/claude-opus-4-8",
        reason: "operator_ignored",
      },
    ];
  });

  // The unfiltered list only shows CONNECTED providers (none in this mock);
  // a provider filter reaches the catalogue, and format:"full" keeps the
  // per-model effort objects these assertions inspect.
  it("reveals each model's supported thinking levels", async () => {
    const result = await run({ action: "list", provider: "anthropic", format: "full" });
    const providers = result.providers as Array<{ models: Array<{ effort?: { levels?: string[] } }> }>;

    expect(providers[0]?.models[0]?.effort?.levels).toEqual(["low", "medium", "high", "max"]);
  });

  it("reports configured model defaults and the current effort provenance", async () => {
    const result = await run({ action: "list", provider: "anthropic", format: "full" });
    const providers = result.providers as Array<{
      models: Array<{
        id: string;
        configuredEffort?: string;
        automaticRouting?: Record<string, unknown>;
      }>;
    }>;

    expect(providers[0]?.models[0]).toMatchObject({
      id: "claude-opus-4-8",
      configuredEffort: "max",
    });
    expect(result.current).toMatchObject({
      thinkingLevel: "max",
      thinkingLevelIsOverride: false,
      automaticRouting: { status: "eligible" },
    });
    expect(providers[0]?.models[0]).toMatchObject({
      automaticRouting: {
        status: "skipped",
        reason: "operator_ignored",
        manualSelectionAvailable: false,
      },
    });
  });

  it("ignores a catalogue model through the gateway routing boundary", async () => {
    const result = await run({ action: "ignore", model: "claude-opus-4-8" });

    expect(requests.at(-1)).toEqual({
      method: "routing.model.setIgnored",
      params: {
        modelKey: "anthropic/claude-opus-4-8",
        ignored: true,
      },
    });
    expect(result).toMatchObject({
      status: "ok",
      model: "anthropic/claude-opus-4-8",
      ignored: true,
      automaticRouting: {
        status: "skipped",
        reason: "operator_ignored",
        manualSelectionAvailable: false,
      },
    });
  });

  it("gates the instance-wide actions on the suite's own config, not the box's", async () => {
    // The control for the mock above: a config whose default agent is not
    // `main` refuses `agent:main:test`, before any routing call is made. On the
    // unmocked path this is exactly the state a dev box's config put the other
    // cases in.
    configMem.config = { agents: { list: [{ id: "concierge", default: true }, { id: "main" }] } };

    const result = await run({ action: "ignore", model: "claude-opus-4-8" });

    expect(result).toMatchObject({ details: { status: "error", error: "main_agent_only" } });
    expect(requests.some((request) => request.method === "routing.model.setIgnored")).toBe(false);
  });

  it("unignores a quarantined model that has left the catalogue", async () => {
    routingUnavailable = [
      {
        modelKey: "legacy/missing-model",
        reason: "model_not_found",
      },
    ];

    const result = await run({ action: "unignore", model: "legacy/missing-model" });

    expect(requests.at(-1)).toEqual({
      method: "routing.model.setIgnored",
      params: {
        modelKey: "legacy/missing-model",
        ignored: false,
      },
    });
    expect(result).toMatchObject({
      status: "ok",
      model: "legacy/missing-model",
      ignored: false,
      automaticRouting: {
        status: "skipped",
        reason: "not_in_catalog",
        manualSelectionAvailable: false,
      },
    });
  });

  it("relays the gateway's refusal instead of reporting done (#488)", async () => {
    const result = await run({ action: "switch", model: "anthropic/claude-off-5" });

    expect(result.status).toBe("error");
    expect(result.error).toBe("switch_refused");
    expect(result.message).toBe(
      'Provider "anthropic" is switched off. Re-enable it under Admin → Accounts & Pools to use "anthropic/claude-off-5".',
    );
    expect(result.switched).toBeNull();
  });

  it("changes the thinking level without requiring a model change", async () => {
    const result = await run({ action: "switch", thinkingLevel: "high" });

    expect(requests[0]).toEqual({
      method: "sessions.patch",
      params: {
        key: "agent:main:test",
        thinkingLevel: "high",
        rejectUnsupportedThinkingLevel: true,
        // #331: the patch names who switched, so the divider can say the agent
        // did it rather than implying the operator chose.
        initiatedBy: "agent",
      },
    });
    expect(result.status).toBe("ok");
    expect(result.thinkingLevel).toBe("high");
    expect(result.thinkingLevelIsOverride).toBe(true);
  });

  it("changes model and thinking level atomically", async () => {
    await run({
      action: "switch",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "max",
    });

    // The catalogue is read first, to judge the model against routing; the patch carries both changes at once.
    expect(requests.find((request) => request.method === "sessions.patch")?.params).toEqual({
      key: "agent:main:test",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "max",
      rejectUnsupportedThinkingLevel: true,
      initiatedBy: "agent",
    });
  });

  it("clears the thinking override with default", async () => {
    await run({ action: "switch", thinkingLevel: "default" });

    expect(requests[0]?.params).toEqual({
      key: "agent:main:test",
      thinkingLevel: null,
      initiatedBy: "agent",
    });
  });

  it("reads global and per-model effort defaults without exposing unrelated config", async () => {
    const result = await run({ action: "effort_defaults" });

    expect(result.globalDefault).toBe("medium");
    expect(result.perModel).toEqual([
      {
        model: "anthropic/claude-opus-4-8",
        thinkingLevel: "max",
        name: "Claude Opus 4.8",
        provider: "anthropic",
        recommended: true,
        catalogueDefault: "high",
        supportedLevels: ["low", "medium", "high", "max"],
      },
      {
        model: "legacy/missing-model",
        thinkingLevel: "low",
        catalogueStatus: "not_found",
      },
    ]);
    expect(result.config).toBeUndefined();
    // The prose names every rung of the ladder, the routing chain entry
    // included (canon/thinking-precedence.ts).
    expect(result.precedence).toContain("routing chain entry");
    expect(result.precedence).toContain("per-agent default");
    expect(requests.map((request) => request.method).sort()).toEqual(["config.get", "models.list"]);
  });

  it("sets the global effort default through a hashed atomic config patch", async () => {
    const result = await run({ action: "set_effort_default", thinkingLevel: "high" });

    expect(requests).toEqual([
      { method: "config.get", params: {} },
      {
        method: "config.patch",
        params: {
          raw: JSON.stringify({ agents: { defaults: { thinkingDefault: "high" } } }),
          acknowledged_skills_loaded: true,
          baseHash: "config-hash",
        },
      },
    ]);
    expect(result).toMatchObject({ status: "ok", scope: "global", thinkingLevel: "high" });
  });

  it("sets and canonicalises a supported per-model effort default", async () => {
    const result = await run({
      action: "set_effort_default",
      model: "CLAUDE-OPUS-4-8",
      thinkingLevel: "low",
    });

    expect(requests.map((request) => request.method)).toEqual([
      "models.list",
      "config.get",
      "config.patch",
    ]);
    expect(requests[2]?.params).toEqual({
      raw: JSON.stringify({
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-4-8": { params: { thinking: "low" } },
            },
          },
        },
      }),
      acknowledged_skills_loaded: true,
      baseHash: "config-hash",
    });
    expect(result).toMatchObject({
      status: "ok",
      scope: "model",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "low",
    });
  });

  it("clears only the selected per-model effort field", async () => {
    await run({
      action: "set_effort_default",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "default",
    });

    expect(requests[2]?.params).toEqual({
      raw: JSON.stringify({
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-4-8": { params: { thinking: null } },
            },
          },
        },
      }),
      acknowledged_skills_loaded: true,
      baseHash: "config-hash",
    });
  });

  it("can clear a configured override after its model leaves the catalogue", async () => {
    const result = await run({
      action: "set_effort_default",
      model: "legacy/missing-model",
      thinkingLevel: "default",
    });

    expect(requests.map((request) => request.method)).toEqual([
      "models.list",
      "config.get",
      "config.patch",
    ]);
    expect(requests[2]?.params).toEqual({
      raw: JSON.stringify({
        agents: {
          defaults: {
            models: {
              "legacy/missing-model": { params: { thinking: null } },
            },
          },
        },
      }),
      acknowledged_skills_loaded: true,
      baseHash: "config-hash",
    });
    expect(result).toMatchObject({ status: "ok", model: "legacy/missing-model" });
  });

  it("rejects unsupported effort before reading or patching config", async () => {
    const result = await run({
      action: "set_effort_default",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "xhigh",
    });

    expect(result).toMatchObject({ status: "error", error: "unsupported_thinking_level" });
    expect(requests).toEqual([{ method: "models.list", params: {} }]);
  });

  it("requires a full reference when a bare model id is ambiguous", async () => {
    const result = await run({
      action: "set_effort_default",
      model: "shared-model",
      thinkingLevel: "low",
    });

    expect(result).toMatchObject({ status: "error", error: "ambiguous_model" });
    expect(requests).toEqual([{ method: "models.list", params: {} }]);
  });

  it("describes current as an action=list reply field and not a supported action", () => {
    const tool = createModelsTool({ sessionKey: "agent:main:test" });
    const actions = tool.parameters.properties.action.enum;

    expect(actions).toContain("list");
    expect(actions).not.toContain("current");
    expect(tool.description).not.toMatch(/action\s*=\s*current/i);
    expect(tool.description).toContain("The `action=list` reply's `current` field (not an action");
    expect(tool.description).toContain("whoami");
  });
});
