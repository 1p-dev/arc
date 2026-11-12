import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { DEV_FAKE_CHANNEL_GATE_REASON } from "../dev-fake/gate.js";
import {
  hasBundledWebSearchPluginKey,
  normalizePluginsConfig,
  resolveEffectiveEnableState,
  resolveEnableState,
} from "./config-state.js";

describe("normalizePluginsConfig", () => {
  it("uses default memory slot when not specified", () => {
    const result = normalizePluginsConfig({});
    expect(result.slots.memory).toBe("memory-core");
  });

  it("respects explicit memory slot value", () => {
    const result = normalizePluginsConfig({
      slots: { memory: "custom-memory" },
    });
    expect(result.slots.memory).toBe("custom-memory");
  });

  it("disables memory slot when set to 'none' (case insensitive)", () => {
    expect(
      normalizePluginsConfig({
        slots: { memory: "none" },
      }).slots.memory,
    ).toBeNull();
    expect(
      normalizePluginsConfig({
        slots: { memory: "None" },
      }).slots.memory,
    ).toBeNull();
  });

  it("trims whitespace from memory slot value", () => {
    const result = normalizePluginsConfig({
      slots: { memory: "  custom-memory  " },
    });
    expect(result.slots.memory).toBe("custom-memory");
  });

  it("uses default when memory slot is empty string", () => {
    const result = normalizePluginsConfig({
      slots: { memory: "" },
    });
    expect(result.slots.memory).toBe("memory-core");
  });

  it("uses default when memory slot is whitespace only", () => {
    const result = normalizePluginsConfig({
      slots: { memory: "   " },
    });
    expect(result.slots.memory).toBe("memory-core");
  });

  it("normalizes plugin hook policy flags", () => {
    const result = normalizePluginsConfig({
      entries: {
        "voice-call": {
          hooks: {
            allowPromptInjection: false,
          },
        },
      },
    });
    expect(result.entries["voice-call"]?.hooks?.allowPromptInjection).toBe(false);
  });

  it("drops invalid plugin hook policy values", () => {
    const result = normalizePluginsConfig({
      entries: {
        "voice-call": {
          hooks: {
            allowPromptInjection: "nope",
          } as unknown as { allowPromptInjection: boolean },
        },
      },
    });
    expect(result.entries["voice-call"]?.hooks).toBeUndefined();
  });

  it("normalizes plugin subagent override policy settings", () => {
    const result = normalizePluginsConfig({
      entries: {
        "voice-call": {
          subagent: {
            allowModelOverride: true,
            allowedModels: [" anthropic/claude-sonnet-4-6 ", "", "openai/gpt-5.4"],
          },
        },
      },
    });
    expect(result.entries["voice-call"]?.subagent).toEqual({
      allowModelOverride: true,
      hasAllowedModelsConfig: true,
      allowedModels: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"],
    });
  });

  it("preserves explicit subagent allowlist intent even when all entries are invalid", () => {
    const result = normalizePluginsConfig({
      entries: {
        "voice-call": {
          subagent: {
            allowModelOverride: true,
            allowedModels: [42, null, "anthropic"],
          } as unknown as { allowModelOverride: boolean; allowedModels: string[] },
        },
      },
    });
    expect(result.entries["voice-call"]?.subagent).toEqual({
      allowModelOverride: true,
      hasAllowedModelsConfig: true,
      allowedModels: ["anthropic"],
    });
  });

  it("keeps explicit invalid subagent allowlist config visible to callers", () => {
    const result = normalizePluginsConfig({
      entries: {
        "voice-call": {
          subagent: {
            allowModelOverride: "nope",
            allowedModels: [42, null],
          } as unknown as { allowModelOverride: boolean; allowedModels: string[] },
        },
      },
    });
    expect(result.entries["voice-call"]?.subagent).toEqual({
      hasAllowedModelsConfig: true,
    });
  });

  it("normalizes legacy plugin ids to their merged bundled plugin id", () => {
    const result = normalizePluginsConfig({
      allow: ["openai-codex", "minimax-portal-auth"],
      deny: ["openai-codex", "minimax-portal-auth"],
      entries: {
        "openai-codex": {
          enabled: true,
        },
        "minimax-portal-auth": {
          enabled: false,
        },
      },
    });

    expect(result.allow).toEqual(["openai", "minimax"]);
    expect(result.deny).toEqual(["openai", "minimax"]);
    expect(result.entries.openai?.enabled).toBe(true);
    expect(result.entries.minimax?.enabled).toBe(false);
  });
});

describe("resolveEffectiveEnableState", () => {
  function resolveBundledTelegramState(config: Parameters<typeof normalizePluginsConfig>[0]) {
    const normalized = normalizePluginsConfig(config);
    return resolveEffectiveEnableState({
      id: "telegram",
      origin: "bundled",
      config: normalized,
      rootConfig: {
        channels: {
          telegram: {
            enabled: true,
          },
        },
      },
    });
  }

  it("enables bundled channels when channels.<id>.enabled=true", () => {
    const state = resolveBundledTelegramState({
      enabled: true,
    });
    expect(state).toEqual({ enabled: true });
  });

  it("enables a bundled channel enabled after boot even when a non-empty plugins.allow omits it", () => {
    // The silent-death case (ticket #1269): plugins.allow is populated but the
    // channel was turned on later, so it never made the list. channels.<id>.enabled
    // must still bring the bundled channel online without a pod restart.
    const state = resolveBundledTelegramState({
      enabled: true,
      allow: ["player-one-models", "email", "team-orchestration", "whatsapp"],
    });
    expect(state).toEqual({ enabled: true });
  });

  it("does not let a non-bundled plugin bypass plugins.allow via a colliding channel id", () => {
    const state = resolveEffectiveEnableState({
      id: "telegram",
      origin: "config",
      config: normalizePluginsConfig({
        enabled: true,
        allow: ["player-one-models"],
      }),
      rootConfig: {
        channels: {
          telegram: {
            enabled: true,
          },
        },
      },
    });
    expect(state).toEqual({ enabled: false, reason: "not in allowlist" });
  });

  it("keeps denylist authoritative for a bundled channel even when channel-enabled", () => {
    const state = resolveBundledTelegramState({
      enabled: true,
      allow: ["player-one-models"],
      deny: ["telegram"],
    });
    expect(state).toEqual({ enabled: false, reason: "blocked by denylist" });
  });

  it("keeps explicit plugin-level disable authoritative", () => {
    const state = resolveBundledTelegramState({
      enabled: true,
      entries: {
        telegram: {
          enabled: false,
        },
      },
    });
    expect(state).toEqual({ enabled: false, reason: "disabled in config" });
  });
});

describe("resolveEffectiveEnableState for the bundled email channel", () => {
  // The email channel ships as a bundled extension (side chunk R3). Its account
  // schema rejects `channels.email.enabled`, so the bundled-channel rescue never
  // applies to it: what enables it is plugins.allow (which the container reconcile
  // completes) or plugins.entries.email.enabled, and what disables it is the
  // denylist or plugins.entries.email.enabled=false. These rows pin the
  // "a tenant can still switch it off" contract.
  function resolveBundledEmailState(config: Parameters<typeof normalizePluginsConfig>[0], enabledByDefault?: boolean) {
    return resolveEffectiveEnableState({
      id: "email",
      origin: "bundled",
      config: normalizePluginsConfig(config),
      rootConfig: {
        channels: {
          email: {
            accounts: {
              support: {
                address: "support@example.com",
              },
            },
          },
        },
      },
      enabledByDefault,
    });
  }

  it("does not enable a bundled channel from the allowlist alone", () => {
    // The allowlist is a gate, not a switch: a bundled plugin still needs its
    // manifest default or an entries record. This is why the email manifest
    // declares enabledByDefault and why the container reconcile seeds
    // plugins.entries.email.enabled on the image that ships the extension.
    expect(
      resolveBundledEmailState({
        enabled: true,
        allow: ["player-one-models", "email", "team-orchestration", "whatsapp"],
      }),
    ).toEqual({ enabled: false, reason: "bundled (disabled by default)" });
  });

  it("enables the bundled email channel from its manifest default when the allowlist names it", () => {
    expect(
      resolveBundledEmailState(
        {
          enabled: true,
          allow: ["player-one-models", "email", "team-orchestration", "whatsapp"],
        },
        true,
      ),
    ).toEqual({ enabled: true });
  });

  it("enables the bundled email channel from its manifest default with no allowlist", () => {
    expect(resolveBundledEmailState({ enabled: true }, true)).toEqual({ enabled: true });
  });

  it("enables the bundled email channel from plugins.entries when no allowlist exists", () => {
    expect(
      resolveBundledEmailState({
        enabled: true,
        entries: { email: { enabled: true } },
      }),
    ).toEqual({ enabled: true });
  });

  it("keeps the bundled email channel off by default with no allowlist and no entry", () => {
    expect(resolveBundledEmailState({ enabled: true })).toEqual({
      enabled: false,
      reason: "bundled (disabled by default)",
    });
  });

  it("gates the bundled email channel out of a non-empty allowlist that omits it", () => {
    // Unlike telegram, `channels.email.enabled` is not a schema key, so the
    // configured-account root config above cannot rescue it: the reconcile's
    // allowlist completion is what keeps it on.
    expect(
      resolveBundledEmailState(
        {
          enabled: true,
          allow: ["player-one-models", "team-orchestration"],
        },
        true,
      ),
    ).toEqual({ enabled: false, reason: "not in allowlist" });
  });

  it("lets plugins.entries.email.enabled=false switch the bundled email channel off", () => {
    expect(
      resolveBundledEmailState(
        {
          enabled: true,
          allow: ["player-one-models", "email", "team-orchestration"],
          entries: { email: { enabled: false } },
        },
        true,
      ),
    ).toEqual({ enabled: false, reason: "disabled in config" });
  });

  it("lets the denylist switch the bundled email channel off", () => {
    expect(
      resolveBundledEmailState(
        {
          enabled: true,
          allow: ["player-one-models", "email", "team-orchestration"],
          entries: { email: { enabled: true } },
          deny: ["email"],
        },
        true,
      ),
    ).toEqual({ enabled: false, reason: "blocked by denylist" });
  });
});

describe("resolveEnableState", () => {
  it("keeps the selected memory slot plugin enabled even when omitted from plugins.allow", () => {
    const state = resolveEnableState(
      "memory-core",
      "bundled",
      normalizePluginsConfig({
        allow: ["telegram"],
        slots: { memory: "memory-core" },
      }),
    );
    expect(state).toEqual({ enabled: true });
  });

  it("keeps explicit disable authoritative for the selected memory slot plugin", () => {
    const state = resolveEnableState(
      "memory-core",
      "bundled",
      normalizePluginsConfig({
        allow: ["telegram"],
        slots: { memory: "memory-core" },
        entries: {
          "memory-core": {
            enabled: false,
          },
        },
      }),
    );
    expect(state).toEqual({ enabled: false, reason: "disabled in config" });
  });

  it("disables workspace plugins by default when they are only auto-discovered from the workspace", () => {
    const state = resolveEnableState("workspace-helper", "workspace", normalizePluginsConfig({}));
    expect(state).toEqual({
      enabled: false,
      reason: "workspace plugin (disabled by default)",
    });
  });

  it("allows workspace plugins when explicitly listed in plugins.allow", () => {
    const state = resolveEnableState(
      "workspace-helper",
      "workspace",
      normalizePluginsConfig({
        allow: ["workspace-helper"],
      }),
    );
    expect(state).toEqual({ enabled: true });
  });

  it("allows workspace plugins when explicitly enabled in plugin entries", () => {
    const state = resolveEnableState(
      "workspace-helper",
      "workspace",
      normalizePluginsConfig({
        entries: {
          "workspace-helper": {
            enabled: true,
          },
        },
      }),
    );
    expect(state).toEqual({ enabled: true });
  });

  it("does not let the default memory slot auto-enable an untrusted workspace plugin", () => {
    const state = resolveEnableState(
      "memory-core",
      "workspace",
      normalizePluginsConfig({
        slots: { memory: "memory-core" },
      }),
    );
    expect(state).toEqual({
      enabled: false,
      reason: "workspace plugin (disabled by default)",
    });
  });

  it("keeps bundled provider plugins enabled when they are bundled-default providers", () => {
    const state = resolveEnableState("google", "bundled", normalizePluginsConfig({}));
    expect(state).toEqual({ enabled: true });
  });

  it("allows bundled plugins to opt into default enablement from manifest metadata", () => {
    const state = resolveEnableState("profile-aware", "bundled", normalizePluginsConfig({}), true);
    expect(state).toEqual({ enabled: true });
  });
});

describe("resolveEffectiveEnableState for a bundled extension every instance runs (mcp)", () => {
  // mai, 2026-09-23: plugins.allow listed five plugins and not `mcp`, so the
  // coding-harness channel never loaded and `send` on channel mcp answered
  // "unsupported channel: mcp".
  const maiAllowlist = ["acpx", "player-one-models", "email", "voice-call", "nostr"];
  const resolveMcp = (
    config: Parameters<typeof normalizePluginsConfig>[0],
    origin: Parameters<typeof resolveEffectiveEnableState>[0]["origin"] = "bundled",
  ) =>
    resolveEffectiveEnableState({
      id: "mcp",
      origin,
      config: normalizePluginsConfig(config),
      rootConfig: {},
      enabledByDefault: true,
    });

  it("loads the bundled mcp channel when an allowlist leaves it out", () => {
    expect(resolveMcp({ enabled: true, allow: maiAllowlist })).toEqual({ enabled: true });
  });

  it("still lets the denylist and entries.mcp.enabled=false switch it off", () => {
    expect(resolveMcp({ enabled: true, allow: maiAllowlist, deny: ["mcp"] })).toEqual({
      enabled: false,
      reason: "blocked by denylist",
    });
    expect(resolveMcp({ enabled: true, allow: maiAllowlist, entries: { mcp: { enabled: false } } })).toEqual({
      enabled: false,
      reason: "disabled in config",
    });
  });

  it("lets no plugin from outside the image take the id past the allowlist", () => {
    expect(resolveMcp({ enabled: true, allow: maiAllowlist }, "config")).toEqual({
      enabled: false,
      reason: "not in allowlist",
    });
  });

  it("leaves every other bundled plugin to the allowlist", () => {
    const state = resolveEffectiveEnableState({
      id: "discord",
      origin: "bundled",
      config: normalizePluginsConfig({ enabled: true, allow: maiAllowlist }),
      rootConfig: {},
    });
    expect(state).toEqual({ enabled: false, reason: "not in allowlist" });
  });
});

describe("resolveEffectiveEnableState for the dev fake channel (a development fixture)", () => {
  // The same allowlist as mai's above: `dev-fake-channel` is not on it, and on
  // a development box the dev-fake gate alone must load it.
  const maiAllowlist = ["acpx", "player-one-models", "email", "voice-call", "nostr"];
  const resolveFakeChannel = (
    config: Parameters<typeof normalizePluginsConfig>[0],
    origin: Parameters<typeof resolveEffectiveEnableState>[0]["origin"] = "bundled",
  ) =>
    resolveEffectiveEnableState({
      id: "dev-fake-channel",
      origin,
      config: normalizePluginsConfig(config),
      rootConfig: { channels: { "dev-fake-channel": { enabled: true } } } as never,
    });
  const devBox = () => {
    vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "1");
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stays out wherever the gate is shut, whatever the plugin settings say", () => {
    vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "");
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
    const shut = { enabled: false, reason: DEV_FAKE_CHANNEL_GATE_REASON };
    expect(resolveFakeChannel({})).toEqual(shut);
    expect(resolveFakeChannel({ enabled: true, allow: ["dev-fake-channel"] })).toEqual(shut);
    expect(resolveFakeChannel({ enabled: true, entries: { "dev-fake-channel": { enabled: true } } })).toEqual(shut);
    expect(resolveFakeChannel({ enabled: true, allow: ["dev-fake-channel"] }, "config")).toEqual(shut);
  });

  it("stays out of a Kubernetes pod even with the dev-fake variable set, as on a tenant that wrote it into env.vars", () => {
    vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "1");
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    expect(resolveFakeChannel({ enabled: true, allow: ["dev-fake-channel"] })).toEqual({
      enabled: false,
      reason: DEV_FAKE_CHANNEL_GATE_REASON,
    });
  });

  it("loads on a development box from the gate alone, past an allowlist that leaves it out", () => {
    devBox();
    expect(resolveFakeChannel({ enabled: true, allow: maiAllowlist })).toEqual({ enabled: true });
    expect(resolveFakeChannel({})).toEqual({ enabled: true });
  });

  it("still lets plugins off, the denylist and entries.<id>.enabled=false keep it out on a development box", () => {
    devBox();
    expect(resolveFakeChannel({ enabled: false })).toEqual({ enabled: false, reason: "plugins disabled" });
    expect(resolveFakeChannel({ enabled: true, deny: ["dev-fake-channel"] })).toEqual({
      enabled: false,
      reason: "blocked by denylist",
    });
    expect(resolveFakeChannel({ enabled: true, entries: { "dev-fake-channel": { enabled: false } } })).toEqual({
      enabled: false,
      reason: "disabled in config",
    });
  });
});

describe("resolveEffectiveEnableState for a bundled web-search plugin", () => {
  // A bundled web-search plugin ships disabled by default. On mai Brave stayed
  // off with a valid key shared through the Vault until an operator set
  // plugins.entries.brave.enabled by hand, and search fell back to DuckDuckGo's
  // bot challenge. Its key now switches it on, read where the search tool reads
  // one; the denylist, entries.<id>.enabled=false and the allowlist still win.
  const vaultRef = { source: "vault", provider: "player-one", id: "9f1c2d3e-0000-4000-8000-000000000001" } as const;
  const enabledByKey = { enabled: true, reason: "enabled by its key" };
  const disabledByDefault = { enabled: false, reason: "bundled (disabled by default)" };

  function resolveSearchPlugin(
    id: string,
    rootConfig: PlayerOneConfig,
    env: NodeJS.ProcessEnv = {},
    origin: Parameters<typeof resolveEffectiveEnableState>[0]["origin"] = "bundled",
  ) {
    return resolveEffectiveEnableState({
      id,
      origin,
      config: normalizePluginsConfig(rootConfig.plugins),
      rootConfig,
      env,
    });
  }

  it("is enabled by a key shared through the Vault, the shape mai's Brave entry had", () => {
    const config: PlayerOneConfig = {
      plugins: { entries: { brave: { config: { webSearch: { apiKey: vaultRef } } } } },
    };
    expect(resolveSearchPlugin("brave", config)).toEqual(enabledByKey);
  });

  it("is enabled by a key written in its own config", () => {
    const config: PlayerOneConfig = {
      plugins: { entries: { tavily: { config: { webSearch: { apiKey: "tvly-key" } } } } }, // pragma: allowlist secret
    };
    expect(resolveSearchPlugin("tavily", config)).toEqual(enabledByKey);
  });

  it.each([
    ["brave", "BRAVE_API_KEY"],
    ["exa", "EXA_API_KEY"],
    ["firecrawl", "FIRECRAWL_API_KEY"],
    ["perplexity", "PERPLEXITY_API_KEY"],
    ["tavily", "TAVILY_API_KEY"],
  ])("is enabled by the environment variable its auth declares (%s, %s)", (id, envVar) => {
    expect(resolveSearchPlugin(id, {}, { [envVar]: "key-from-env" })).toEqual(enabledByKey);
  });

  it("keeps Perplexity's plugin, which also serves chat, off until a key switches its search on", () => {
    // Perplexity serves chat from the catalogue and the connect card, which need no plugin, so its web search is not
    // loaded for every agent: a key is what turns it on, as for the other keyed search plugins.
    expect(resolveSearchPlugin("perplexity", {})).toEqual({
      enabled: false,
      reason: "bundled (disabled by default)",
    });
    expect(resolveSearchPlugin("perplexity", {}, { PERPLEXITY_API_KEY: "set-in-env" })).toEqual(enabledByKey);
    expect(resolveSearchPlugin("perplexity", {}, { PERPLEXITY_API_KEY: "  " })).toEqual({
      enabled: false,
      reason: "bundled (disabled by default)",
    });
  });

  it("counts an OpenRouter key as Perplexity's search key alone, never as a key for another search plugin", () => {
    // The search can run through OpenRouter (webSearchEnvVars); the chat provider never reads this variable.
    expect(hasBundledWebSearchPluginKey({ pluginId: "perplexity", env: { OPENROUTER_API_KEY: "key" } })).toBe(true);
    expect(hasBundledWebSearchPluginKey({ pluginId: "perplexity", env: { OPENROUTER_API_KEY: "  " } })).toBe(false);
    expect(hasBundledWebSearchPluginKey({ pluginId: "brave", env: { OPENROUTER_API_KEY: "key" } })).toBe(false);
  });

  it("is enabled by tools.web.search.<provider>.apiKey, and Brave also by the shared tools.web.search.apiKey", () => {
    const scoped = (provider: string): PlayerOneConfig => ({
      tools: { web: { search: { [provider]: { apiKey: "scoped-key" } } } }, // pragma: allowlist secret
    });
    expect(resolveSearchPlugin("perplexity", scoped("perplexity"))).toEqual(enabledByKey);
    expect(resolveSearchPlugin("exa", scoped("exa"))).toEqual(enabledByKey);
    expect(resolveSearchPlugin("firecrawl", scoped("firecrawl"))).toEqual(enabledByKey);
    expect(resolveSearchPlugin("brave", scoped("brave"))).toEqual(enabledByKey);
    const shared: PlayerOneConfig = { tools: { web: { search: { apiKey: vaultRef } } } };
    expect(resolveSearchPlugin("brave", shared)).toEqual(enabledByKey);
  });

  it("stays disabled by default with no key, a blank key, or another provider's key", () => {
    const configOnly: PlayerOneConfig = {
      plugins: { entries: { brave: { config: { webSearch: { mode: "llm-context" } } } } },
    };
    expect(resolveSearchPlugin("brave", configOnly)).toEqual(disabledByDefault);
    expect(resolveSearchPlugin("brave", {}, { BRAVE_API_KEY: "   " })).toEqual(disabledByDefault);
    const blank: PlayerOneConfig = {
      plugins: { entries: { brave: { config: { webSearch: { apiKey: "  " } } } } },
      tools: { web: { search: { apiKey: "" } } },
    };
    expect(resolveSearchPlugin("brave", blank)).toEqual(disabledByDefault);
    expect(resolveSearchPlugin("brave", {}, { TAVILY_API_KEY: "tvly-key" })).toEqual(disabledByDefault);
    // The shared slot is Brave's alone.
    expect(resolveSearchPlugin("tavily", { tools: { web: { search: { apiKey: "BSA-key" } } } })).toEqual(
      disabledByDefault,
    );
  });

  it("never enables a plugin that serves no search needing a key", () => {
    expect(
      resolveSearchPlugin(
        "duckduckgo",
        { plugins: { entries: { duckduckgo: { config: { webSearch: { apiKey: "anything" } } } } } },
        { DUCKDUCKGO_API_KEY: "anything" },
      ),
    ).toEqual(disabledByDefault);
  });

  it("keeps the denylist authoritative over a key", () => {
    const config: PlayerOneConfig = {
      plugins: { deny: ["brave"], entries: { brave: { config: { webSearch: { apiKey: vaultRef } } } } },
    };
    expect(resolveSearchPlugin("brave", config, { BRAVE_API_KEY: "BSA-key" })).toEqual({
      enabled: false,
      reason: "blocked by denylist",
    });
  });

  it("keeps entries.<id>.enabled=false authoritative over a key", () => {
    const config: PlayerOneConfig = {
      plugins: { entries: { brave: { enabled: false, config: { webSearch: { apiKey: vaultRef } } } } },
    };
    expect(resolveSearchPlugin("brave", config, { BRAVE_API_KEY: "BSA-key" })).toEqual({
      enabled: false,
      reason: "disabled in config",
    });
  });

  it("keeps plugins switched off and an allowlist that leaves it out authoritative over a key", () => {
    const key = { BRAVE_API_KEY: "BSA-key" };
    expect(resolveSearchPlugin("brave", { plugins: { enabled: false } }, key)).toEqual({
      enabled: false,
      reason: "plugins disabled",
    });
    expect(resolveSearchPlugin("brave", { plugins: { allow: ["memory-core"] } }, key)).toEqual({
      enabled: false,
      reason: "not in allowlist",
    });
  });

  it("lifts only a bundled plugin's default, never a workspace plugin's", () => {
    expect(resolveSearchPlugin("brave", {}, { BRAVE_API_KEY: "BSA-key" }, "workspace")).toEqual({
      enabled: false,
      reason: "workspace plugin (disabled by default)",
    });
  });

  it("leaves an explicitly enabled plugin as it was, with no key reason", () => {
    const config: PlayerOneConfig = { plugins: { entries: { brave: { enabled: true } } } };
    expect(resolveSearchPlugin("brave", config, { BRAVE_API_KEY: "BSA-key" })).toEqual({ enabled: true });
  });
});
