import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime } from "../runtime/types.js";
import { applyManagerRuntimeControls } from "./manager.runtime-controls.js";
import type { SessionAcpMeta } from "./manager.types.js";
import type { CachedRuntimeState } from "./runtime-cache.js";

function createControlRuntime() {
  const setMode = vi.fn(async () => {});
  const setConfigOption = vi.fn(async () => {});
  const getCapabilities = vi.fn(async () => ({
    controls: ["session/set_mode", "session/set_config_option", "session/status"] as Array<
      "session/set_mode" | "session/set_config_option" | "session/status"
    >,
  }));
  const runtime = {
    ensureSession: vi.fn(),
    runTurn: vi.fn(),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getCapabilities,
    setMode,
    setConfigOption,
  } as unknown as AcpRuntime;
  return {
    runtime,
    setMode,
    setConfigOption,
  };
}

function codexMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

const cfg = {} as PlayerOneConfig;

/** Connect openai-codex, the provider the harness rules here name, in the test's own providers.db. */
function connectCodex(): void {
  upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
}
const handle = {
  sessionKey: "agent:codex:acp:s1",
  backend: "acpx",
  runtimeSessionName: "runtime-1",
};

describe("applyManagerRuntimeControls codex sandbox mode default", () => {
  it("defaults codex sessions to agent-full-access on Linux (no inner bwrap sandbox)", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: "agent-full-access" }));
  });

  it("keeps codex's own sandbox outside Linux", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "darwin",
    });

    expect(setMode).not.toHaveBeenCalled();
  });

  it("never overrides an explicit per-session runtime mode", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:codex:acp:s1",
      runtime,
      handle,
      meta: codexMeta({ runtimeOptions: { runtimeMode: "read-only" } }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: "read-only" }));
    expect(setMode).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "agent-full-access" }));
  });

  it("does not apply the codex default to other harnesses", async () => {
    const { runtime, setMode } = createControlRuntime();

    await applyManagerRuntimeControls({
      cfg,
      sessionKey: "agent:claude:acp:s1",
      runtime,
      handle: { ...handle, sessionKey: "agent:claude:acp:s1" },
      meta: codexMeta({ agent: "claude" }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });

    expect(setMode).not.toHaveBeenCalled();
  });
});

describe("applyManagerRuntimeControls codex effort from the harness rule's entry", () => {
  // The operator's `harness:codex` rule names the model; the level written on
  // that chain entry (`provider/model[level]`) is the effort codex runs at,
  // through the same `thought_level` key that carried the fixed "high". A
  // fake model id, never a curated one (router-testing); the fake's levels are
  // the base list, so "low" passes the clamp unchanged.
  function freshStore(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-effort-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    connectCodex();
    flushRouterCaches();
  }

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  async function thoughtLevelFor(chain: string[]): Promise<unknown> {
    freshStore();
    writeRoutingTable({
      rules: [{ id: "harness-codex", when: [{ provider: "scope", value: "harness:codex" }], use: { models: chain } }],
    });
    const { runtime, setConfigOption } = createControlRuntime();
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime,
      handle,
      meta: codexMeta(),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    const call = (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>)
      .map((args) => args[0])
      .find((entry) => entry.key === "thought_level");
    return call?.value;
  }

  it("runs codex at the entry's own level", async () => {
    expect(await thoughtLevelFor(["openai-codex/fake-codex-model[low]"])).toBe("low");
  });

  it("keeps the platform's high when the entry carries no level", async () => {
    expect(await thoughtLevelFor(["openai-codex/fake-codex-model"])).toBe("high");
  });
});

// Live check of lane W on instance.example.com, 23 Nov 2026: Codex on a routing profile whose first model is GPT-6 Luna ran its
// turns on GPT-6.2 Sol, its rule's model, which the manager set over the model its settings named. A session through
// Arc's endpoint runs the model its start chose (its settings name it); it is asked for no other, and the level the
// operator wrote on that model's entry in its rule still applies.
describe("applyManagerRuntimeControls for a session through Arc's endpoint", () => {
  afterEach(async () => {
    const { resetHarnessSessionKeysForTests } = await import("../../seat-keys/harness-session-registry.js");
    resetHarnessSessionKeysForTests();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  async function controlsFor(main: string, chain: string[], meta: Partial<SessionAcpMeta> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-routed-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    connectCodex();
    flushRouterCaches();
    writeRoutingTable({
      rules: [{ id: "harness-codex", when: [{ provider: "scope", value: "harness:codex" }], use: { models: chain } }],
    });
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_routed",
      sessionKey: handle.sessionKey,
      harness: "codex",
      access: {
        token: "ek_routed", // secret-scan-ok: a test fixture
        endpoints: {},
        models: { main, provider: "openai-codex", profile: "w-luna", served: [{ id: main, names: {} }] },
      },
    });
    const { runtime, setConfigOption } = createControlRuntime();
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime,
      handle,
      meta: codexMeta(meta),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    return (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>).map((args) => args[0]);
  }

  it("asks for no model of its rule's, so it runs the one its settings name", async () => {
    const sent = await controlsFor("fake-luna", ["openai-codex/fake-sol[low]"]);
    expect(sent.find((entry) => entry.key === "model")).toBeUndefined();
    // The rule's level is for the rule's model, not this one: the platform's own default stands.
    expect(sent.find((entry) => entry.key === "thought_level")?.value).toBe("high");
  });

  it("keeps the level the rule names for the model it runs", async () => {
    const sent = await controlsFor("fake-luna", ["openai-codex/fake-luna[low]"]);
    expect(sent.find((entry) => entry.key === "model")).toBeUndefined();
    expect(sent.find((entry) => entry.key === "thought_level")?.value).toBe("low");
  });

  it("still sends a model the chat picked itself", async () => {
    const sent = await controlsFor("fake-luna", ["openai-codex/fake-sol"], {
      runtimeOptions: { model: "openai-codex/fake-sol" },
    });
    expect(sent.find((entry) => entry.key === "model")?.value).toBe("fake-sol");
  });
});

describe("applyManagerRuntimeControls when the harness refuses a control", () => {
  // The acpx backend types an agent's refusal (JSON-RPC -32601/-32602) as
  // ACP_BACKEND_UNSUPPORTED_CONTROL. The harness then keeps its own setting
  // for a default it refused, and the default is not sent again; on mai codex-acp's refusal
  // of `thought_level` arrived as a bare acpx exit instead, read as a dead
  // queue owner, and every turn re-sent all three controls (2026-10-18).
  const refused = () =>
    new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "codex rejected session/set_config_option: Invalid params");

  function refusingRuntime(refuse: { mode?: boolean; keys?: string[] }) {
    const created = createControlRuntime();
    created.setMode.mockImplementation(async () => {
      if (refuse.mode) {
        throw refused();
      }
    });
    created.setConfigOption.mockImplementation((async (input: { key: string }) => {
      if (refuse.keys?.includes(input.key)) {
        throw refused();
      }
    }) as () => Promise<void>);
    return created;
  }

  function cachedState(): CachedRuntimeState {
    return { runtime: {} as AcpRuntime, handle, backend: "acpx", agent: "codex", mode: "persistent" };
  }

  async function applyTwice(params: { runtime: AcpRuntime; meta: SessionAcpMeta; cached: CachedRuntimeState }) {
    for (let turn = 0; turn < 2; turn += 1) {
      await applyManagerRuntimeControls({
        cfg,
        sessionKey: handle.sessionKey,
        runtime: params.runtime,
        handle,
        meta: params.meta,
        getCachedRuntimeState: () => params.cached,
        platform: "linux",
      });
    }
  }

  it("keeps codex at its own effort when the platform's default is refused, and does not send it again", async () => {
    const { runtime, setMode, setConfigOption } = refusingRuntime({ keys: ["thought_level"] });
    const cached = cachedState();
    await applyTwice({ runtime, meta: codexMeta({ runtimeOptions: { model: "fake-codex-model" } }), cached });
    const keys = (setConfigOption.mock.calls as unknown as Array<[{ key: string }]>).map(([input]) => input.key);
    // Once each, on the first turn only: the second finds the signature stored.
    expect(keys.toSorted()).toEqual(["model", "thought_level"]);
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(cached.appliedControlSignature).toBeDefined();
  });

  it("keeps codex's own sandbox when the platform's default mode is refused", async () => {
    const { runtime, setMode, setConfigOption } = refusingRuntime({ mode: true });
    const cached = cachedState();
    await applyTwice({ runtime, meta: codexMeta(), cached });
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(setConfigOption).toHaveBeenCalledWith(expect.objectContaining({ key: "thought_level", value: "high" }));
    expect(cached.appliedControlSignature).toBeDefined();
  });

  it("aborts the turn when the harness refuses an effort the operator set", async () => {
    const { runtime } = refusingRuntime({ keys: ["thought_level"] });
    const cached = cachedState();
    await expect(
      applyManagerRuntimeControls({
        cfg,
        sessionKey: handle.sessionKey,
        runtime,
        handle,
        meta: codexMeta({ runtimeOptions: { backendExtras: { thought_level: "max" } } }),
        getCachedRuntimeState: () => cached,
        platform: "linux",
      }),
    ).rejects.toMatchObject({ code: "ACP_BACKEND_UNSUPPORTED_CONTROL" });
    expect(cached.appliedControlSignature).toBeUndefined();
  });

  it("aborts the turn when the harness refuses a mode the operator set", async () => {
    const { runtime } = refusingRuntime({ mode: true });
    await expect(
      applyManagerRuntimeControls({
        cfg,
        sessionKey: handle.sessionKey,
        runtime,
        handle,
        meta: codexMeta({ runtimeOptions: { runtimeMode: "read-only" } }),
        getCachedRuntimeState: () => null,
        platform: "linux",
      }),
    ).rejects.toMatchObject({ code: "ACP_BACKEND_UNSUPPORTED_CONTROL" });
  });
});

// The security review of lane I, L-2: a stored effort was sent as stored, though the session's model or account had
// changed since and no longer took it.
describe("applyManagerRuntimeControls with a stored effort its model no longer takes", () => {
  async function sentEffort(offered: readonly string[] | undefined): Promise<unknown> {
    const { runtime, setConfigOption } = createControlRuntime();
    await applyManagerRuntimeControls({
      cfg,
      sessionKey: handle.sessionKey,
      runtime,
      handle,
      meta: codexMeta({ runtimeOptions: { backendExtras: { thought_level: "ultra" } } }),
      getCachedRuntimeState: () => null,
      offeredEfforts: async () => offered,
      platform: "darwin",
    });
    return (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>)
      .map((args) => args[0])
      .find((entry) => entry.key === "thought_level")?.value;
  }

  it("drops it for the harness's default when the model's levels do not include it", async () => {
    // Codex's default, high, takes its place.
    expect(await sentEffort(["low", "medium", "high"])).toBe("high");
  });

  it("sends it when the model takes it, and when its levels cannot be known now", async () => {
    expect(await sentEffort(["high", "ultra"])).toBe("ultra");
    expect(await sentEffort(undefined)).toBe("ultra");
  });
});

// Frank, 27 Nov 2026: picking an Antigravity model starts it at that model's default effort. A harness on its own
// sign-in runs each model at the level its chats' picker shows: the catalogue row's default where the model takes it,
// else agy's own high; a model that takes no level is sent none.
describe("applyManagerRuntimeControls for a harness on its own sign-in", () => {
  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  async function thoughtLevelFor(runtimeOptions: SessionAcpMeta["runtimeOptions"]): Promise<unknown> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-harness-effort-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
    const { runtime, setConfigOption } = createControlRuntime();
    const sessionKey = "agent:agy-pc:acp:s1";
    await applyManagerRuntimeControls({
      cfg,
      sessionKey,
      runtime,
      handle: { ...handle, sessionKey },
      meta: codexMeta({ agent: "antigravity", ...(runtimeOptions ? { runtimeOptions } : {}) }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    const call = (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>)
      .map((args) => args[0])
      .find((entry) => entry.key === "thought_level");
    return call?.value;
  }

  it("runs each model at its catalogue row's default", async () => {
    expect(await thoughtLevelFor({ model: "antigravity/gemini-4-neon" })).toBe("high");
    expect(await thoughtLevelFor({ model: "antigravity/gemini-4-carbon" })).toBe("medium");
  });

  it("runs a session with no model of its own at agy's high, and keeps a level the chat set", async () => {
    expect(await thoughtLevelFor(undefined)).toBe("high");
    expect(
      await thoughtLevelFor({ model: "antigravity/gemini-4-carbon", backendExtras: { thought_level: "low" } }),
    ).toBe("low");
  });

  it("sends no level for a model that takes none", async () => {
    expect(await thoughtLevelFor({ model: "antigravity/gemini-pro-orchestrator" })).toBeUndefined();
  });
});

// T-34b902f4ed9e: a Claude Code profile entry's `[level]` suffix must reach the session for whichever chain entry
// the session actually lands on (primary or fallback, built-in or custom profile), even though Claude Code has no
// platform effort default, and an uncurated configured `anthropic-messages` provider keeps its real Claude levels.
describe("applyManagerRuntimeControls Claude Code effort from profile chain entries", () => {
  afterEach(async () => {
    const { resetHarnessSessionKeysForTests } = await import("../../seat-keys/harness-session-registry.js");
    resetHarnessSessionKeysForTests();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  const configuredProviderCfg = {
    models: {
      providers: {
        "1p-provider": {
          api: "anthropic-messages",
          models: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }],
        },
      },
    },
  } as unknown as PlayerOneConfig;

  function claudeMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
    return {
      backend: "acpx",
      agent: "claude",
      runtimeSessionName: "runtime-claude-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
      ...overrides,
    };
  }

  async function applyClaudeRouted(params: {
    main: string;
    provider: string;
    profile?: string;
    thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";
    ruleChain?: string[];
    customProfiles?: Record<string, { models: string[] }>;
    meta?: Partial<SessionAcpMeta>;
    testCfg?: PlayerOneConfig;
    offeredEfforts?: () => Promise<readonly string[] | undefined>;
    configOptionKeys?: string[];
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-profile-effort-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
    writeRoutingTable({
      ...(params.ruleChain
        ? {
            rules: [
              {
                id: "harness-claude",
                when: [{ provider: "scope", value: "harness:claude" }],
                use: { models: params.ruleChain },
              },
            ],
          }
        : {}),
      ...(params.customProfiles ? { lists: params.customProfiles } : {}),
    });
    const sessionKey = "agent:claude:acp:s-effort";
    const claudeHandle = { sessionKey, backend: "acpx", runtimeSessionName: "runtime-claude-1" };
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_claude_effort",
      sessionKey,
      harness: "claude",
      access: {
        token: "ek_claude_effort", // secret-scan-ok: a test fixture
        endpoints: {},
        models: {
          main: params.main,
          provider: params.provider,
          ...(params.profile ? { profile: params.profile } : {}),
          ...(params.thinking ? { thinking: params.thinking } : {}),
          served: [{ id: params.main, provider: params.provider, names: {} }],
        },
      },
    });
    const created = createControlRuntime();
    if (params.configOptionKeys) {
      created.runtime.getCapabilities = vi.fn(async () => ({
        controls: ["session/set_mode", "session/set_config_option", "session/status"] as Array<
          "session/set_mode" | "session/set_config_option" | "session/status"
        >,
        configOptionKeys: params.configOptionKeys,
      }));
    }
    await applyManagerRuntimeControls({
      cfg: params.testCfg ?? configuredProviderCfg,
      sessionKey,
      runtime: created.runtime,
      handle: claudeHandle,
      meta: claudeMeta(params.meta),
      getCachedRuntimeState: () => null,
      ...(params.offeredEfforts ? { offeredEfforts: params.offeredEfforts } : {}),
      platform: "linux",
    });
    return (created.setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>).map(
      (args) => args[0],
    );
  }

  it("sends the level from a fallback chain entry on Claude Code even though Claude has no harness effort default", async () => {
    const sent = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["anthropic/claude-opus-5-5[low]", "1p-provider/claude-sonnet-5-5[high]"],
    });
    expect(sent.find((entry) => entry.key === "model")).toBeUndefined();
    expect(sent.find((entry) => entry.key === "thought_level")?.value).toBe("high");

    // Bound thinking from served-models.ts reaches the session directly even without re-reading the profile.
    const fromBound = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      thinking: "high",
    });
    expect(fromBound.find((entry) => entry.key === "thought_level")?.value).toBe("high");
  });

  it("sends max without clamping to high on a configured anthropic-messages Claude row", async () => {
    const sent = await applyClaudeRouted({
      main: "claude-opus-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["1p-provider/claude-opus-5-5[max]"],
    });
    expect(sent.find((entry) => entry.key === "thought_level")?.value).toBe("max");
  });

  it("reads the level from a custom routing profile fallback entry and never leaks the built-in harness rule", async () => {
    const sent = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "custom-claude",
      ruleChain: ["1p-provider/claude-sonnet-5-5[low]"],
      customProfiles: {
        "custom-claude": { models: ["anthropic/claude-opus-5-5[low]", "1p-provider/claude-sonnet-5-5[high]"] },
      },
    });
    expect(sent.find((entry) => entry.key === "thought_level")?.value).toBe("high");

    const noLevel = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "custom-plain",
      ruleChain: ["1p-provider/claude-sonnet-5-5[low]"],
      customProfiles: {
        "custom-plain": { models: ["1p-provider/claude-sonnet-5-5"] },
      },
    });
    expect(noLevel.find((entry) => entry.key === "thought_level")).toBeUndefined();
  });

  it("sends no effort on Claude Code when the winning chain entry has no level", async () => {
    const sent = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["anthropic/claude-opus-5-5[high]", "1p-provider/claude-sonnet-5-5"],
    });
    expect(sent.find((entry) => entry.key === "thought_level")).toBeUndefined();
  });

  it("lets an explicit session effort win, and falls back to the routed entry level when a stale stored effort is dropped", async () => {
    const explicit = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["1p-provider/claude-sonnet-5-5[high]"],
      meta: { runtimeOptions: { backendExtras: { thought_level: "low" } } },
      offeredEfforts: async () => ["low", "medium", "high", "xhigh", "max"],
    });
    expect(explicit.find((entry) => entry.key === "thought_level")?.value).toBe("low");

    const dropped = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["1p-provider/claude-sonnet-5-5[high]"],
      meta: { runtimeOptions: { backendExtras: { thought_level: "ultra" } } },
      offeredEfforts: async () => ["low", "medium", "high", "xhigh", "max"],
    });
    expect(dropped.find((entry) => entry.key === "thought_level")?.value).toBe("high");
  });

  it("enforces precedence: user pick > landed profile [level] > agent harness.effort > harness default", async () => {
    const { chooseHarnessChatSettings, writeHarnessChatModel } =
      await import("../../agents/harness-chat-model/write.js");
    const ref = "1p-provider/claude-sonnet-5-5";
    const models = {
      agentId: "claude",
      harness: "claude",
      models: [ref],
      source: "arc" as const,
      running: ref,
      agentDefault: ref,
      efforts: { [ref]: ["low", "medium", "high", "xhigh", "max"] },
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      agentDefaultEffort: "medium",
    };

    // 1. Start with agent harness.effort=medium seeded as a default + profile entry [high]: starts at high.
    const startChoice = chooseHarnessChatSettings({ models, effort: null });
    expect(startChoice).toEqual({ kind: "chosen", effort: "medium", effortFromAgentDefault: true });
    const seededMeta: SessionAcpMeta = claudeMeta({
      runtimeOptions: { backendExtras: { thought_level: "medium" } },
      effortFromAgentDefault: true,
    });
    const turn1 = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["anthropic/claude-opus-5-5[low]", "1p-provider/claude-sonnet-5-5[high]"],
      meta: seededMeta,
    });
    expect(turn1.find((entry) => entry.key === "thought_level")?.value).toBe("high");

    // 2. User then picks low in the session: effortFromAgentDefault is cleared and low holds over [high] and medium.
    const entry = {
      sessionId: "s",
      updatedAt: 1,
      acp: seededMeta,
    } as unknown as import("../../config/sessions/types.js").SessionEntry;
    const pickedLow = writeHarnessChatModel({ next: entry, models, effort: "low" });
    expect(pickedLow).toMatchObject({ kind: "applied", effort: "low", effortChanged: true });
    expect(entry.acp?.effortFromAgentDefault).toBeUndefined();
    const turn2 = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["anthropic/claude-opus-5-5[low]", "1p-provider/claude-sonnet-5-5[high]"],
      meta: entry.acp,
    });
    expect(turn2.find((entry) => entry.key === "thought_level")?.value).toBe("low");

    // 3. No [level] on the landed entry: seeded agent harness.effort=medium wins over harness default.
    const noSuffix = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["anthropic/claude-opus-5-5[low]", "1p-provider/claude-sonnet-5-5"],
      meta: seededMeta,
    });
    expect(noSuffix.find((entry) => entry.key === "thought_level")?.value).toBe("medium");
  });

  it("does not send a level outside Claude Code's effort option and skips routed effort if backend omits thought_level", async () => {
    const adaptive = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["1p-provider/claude-sonnet-5-5[adaptive]"],
    });
    expect(adaptive.find((entry) => entry.key === "thought_level")).toBeUndefined();

    const unadvertised = await applyClaudeRouted({
      main: "claude-sonnet-5-5",
      provider: "1p-provider",
      profile: "claude-code",
      ruleChain: ["1p-provider/claude-sonnet-5-5[high]"],
      configOptionKeys: ["model"],
    });
    expect(unadvertised.find((entry) => entry.key === "thought_level")).toBeUndefined();
  });

  it("applies fallback suffix, keeps default without suffix, and honors user override on codex (another acp-option harness)", async () => {
    const runCodex = async (params: { chain: string[]; meta?: Partial<SessionAcpMeta> }): Promise<unknown> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-fallback-effort-"));
      setRoutingDbPathForTests(path.join(dir, "routing.db"));
      setProvidersDbPathForTests(path.join(dir, "providers.db"));
      flushRouterCaches();
      writeRoutingTable({
        rules: [
          {
            id: "harness-codex",
            when: [{ provider: "scope", value: "harness:codex" }],
            use: { models: params.chain },
          },
        ],
      });
      const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
      holdHarnessSessionKey({
        keyId: "ak_codex_fallback",
        sessionKey: handle.sessionKey,
        harness: "codex",
        access: {
          token: "ek_codex_fallback", // secret-scan-ok: a test fixture
          endpoints: {},
          models: {
            main: "fake-luna",
            provider: "openai-codex",
            profile: "codex",
            served: [{ id: "fake-luna", provider: "openai-codex", names: {} }],
          },
        },
      });
      const { runtime, setConfigOption } = createControlRuntime();
      await applyManagerRuntimeControls({
        cfg,
        sessionKey: handle.sessionKey,
        runtime,
        handle,
        meta: codexMeta(params.meta),
        getCachedRuntimeState: () => null,
        platform: "darwin",
      });
      return (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>)
        .map((args) => args[0])
        .find((entry) => entry.key === "thought_level")?.value;
    };

    // Fallback entry with explicit [low] suffix reaches Codex.
    expect(await runCodex({ chain: ["openai-codex/fake-sol[max]", "openai-codex/fake-luna[low]"] })).toBe("low");
    // Fallback entry with no suffix keeps Codex's default ("high"), never inheriting primary's [low].
    expect(await runCodex({ chain: ["openai-codex/fake-sol[low]", "openai-codex/fake-luna"] })).toBe("high");
    // User's explicit effort pick wins over the fallback entry's [low].
    expect(
      await runCodex({
        chain: ["openai-codex/fake-sol[max]", "openai-codex/fake-luna[low]"],
        meta: { runtimeOptions: { backendExtras: { thought_level: "medium" } } },
      }),
    ).toBe("medium");
  });

  it("does not send routed effort through the endpoint on a throughEndpoint: false harness (copilot)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-no-endpoint-effort-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
    writeRoutingTable({
      rules: [
        {
          id: "harness-copilot",
          when: [{ provider: "scope", value: "harness:copilot" }],
          use: { models: ["github-copilot/fake-model[high]"] },
        },
      ],
    });
    const sessionKey = "agent:copilot:acp:s1";
    const copilotHandle = { sessionKey, backend: "acpx", runtimeSessionName: "runtime-copilot-1" };
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_copilot",
      sessionKey,
      harness: "copilot",
      access: {
        token: "ek_copilot", // secret-scan-ok: a test fixture
        endpoints: {},
        models: {
          main: "fake-model",
          provider: "github-copilot",
          profile: "copilot-cli",
          served: [{ id: "fake-model", provider: "github-copilot", names: {} }],
        },
      },
    });
    const { runtime, setConfigOption } = createControlRuntime();
    await applyManagerRuntimeControls({
      cfg,
      sessionKey,
      runtime,
      handle: copilotHandle,
      meta: codexMeta({ agent: "copilot" }),
      getCachedRuntimeState: () => null,
      platform: "linux",
    });
    const sent = (setConfigOption.mock.calls as unknown as Array<[{ key: string; value: unknown }]>).map(
      (args) => args[0],
    );
    expect(sent.find((entry) => entry.key === "thought_level")).toBeUndefined();
  });
});
