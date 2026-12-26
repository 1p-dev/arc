import { describe, expect, it } from "vitest";
import { migrateLegacyConfig, pendingLegacyConfigMigration } from "./legacy-migrate.js";
import { WHISPER_BASE_AUDIO_MODEL } from "./legacy-migrate.test-helpers.js";
import { findLegacyConfigIssues, legacyIssuesForValidation } from "./legacy.js";
import { RETIRED_WEB_SEARCH_KEY_PATHS } from "./retired-web-search-keys.js";

describe("legacy migrate audio transcription", () => {
  it("moves routing.transcribeAudio into tools.media.audio.models", () => {
    const res = migrateLegacyConfig({
      routing: {
        transcribeAudio: {
          command: ["whisper", "--model", "base"],
          timeoutSeconds: 2,
        },
      },
    });

    expect(res.changes).toContain("Moved routing.transcribeAudio → tools.media.audio.models.");
    expect(res.config?.tools?.media?.audio).toEqual(WHISPER_BASE_AUDIO_MODEL);
    expect((res.config as { routing?: unknown } | null)?.routing).toBeUndefined();
  });

  it("keeps existing tools media model and drops legacy routing value", () => {
    const res = migrateLegacyConfig({
      routing: {
        transcribeAudio: {
          command: ["whisper", "--model", "tiny"],
        },
      },
      tools: {
        media: {
          audio: {
            models: [{ command: "existing", type: "cli" }],
          },
        },
      },
    });

    expect(res.changes).toContain("Removed routing.transcribeAudio (tools.media.audio.models already set).");
    expect(res.config?.tools?.media?.audio?.models).toEqual([{ command: "existing", type: "cli" }]);
    expect((res.config as { routing?: unknown } | null)?.routing).toBeUndefined();
  });

  it("drops invalid audio.transcription payloads", () => {
    const res = migrateLegacyConfig({
      audio: {
        transcription: {
          command: [{}],
        },
      },
    });

    expect(res.changes).toContain("Removed audio.transcription (invalid or empty command).");
    expect(res.config?.audio).toBeUndefined();
    expect(res.config?.tools?.media?.audio).toBeUndefined();
  });
});

describe("legacy migrate retired memory flush", () => {
  it("removes the old compaction memory-flush configuration before validation", () => {
    const res = migrateLegacyConfig({
      agents: {
        defaults: {
          compaction: {
            mode: "safeguard",
            memoryFlush: {
              enabled: true,
              forceFlushTranscriptBytes: "2mb",
              prompt: "obsolete",
            },
          },
        },
      },
    });

    expect(res.changes).toContain("Removed retired agents.defaults.compaction.memoryFlush.");
    expect(res.config?.agents?.defaults?.compaction).toEqual({ mode: "safeguard" });
  });

  it("strips the removed contextPruning option an older build wrote as a default", () => {
    const res = migrateLegacyConfig({
      agents: {
        defaults: {
          contextPruning: { mode: "cache-ttl", ttl: "1h" },
          compaction: { mode: "safeguard" },
        },
      },
    });

    expect(res.changes).toContain("Removed agents.defaults.contextPruning, which no longer exists.");
    // Only what the migration changed: the boot writes this back, so no default is added.
    expect(res.config?.agents?.defaults).toEqual({ compaction: { mode: "safeguard" } });
  });

  it("adds none of the runtime's defaults to what the boot writes back", () => {
    const res = migrateLegacyConfig({
      agents: {
        defaults: {
          contextPruning: { mode: "cache-ttl", ttl: "1h" },
          model: { primary: "anthropic/claude-sonnet-5-5" },
        },
      },
    });

    expect(res.config?.agents?.defaults).toEqual({ model: { primary: "anthropic/claude-sonnet-5-5" } });
  });
});

describe("legacy migrate replaced compaction settings", () => {
  it("reports both replaced keys as legacy entries, so the boot migrates them", () => {
    const stored = {
      agents: { defaults: { compaction: { checkpointOutputAllowanceTokens: 6_000, triggerTokens: 70_000 } } },
    };

    expect(findLegacyConfigIssues(stored).map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "agents.defaults.compaction.checkpointOutputAllowanceTokens",
        "agents.defaults.compaction.triggerTokens",
      ]),
    );
  });

  it("moves the summary's fixed size to the tokens form of the summary setting", () => {
    const res = migrateLegacyConfig({
      agents: { defaults: { compaction: { mode: "safeguard", checkpointOutputAllowanceTokens: 6_000 } } },
    });

    expect(res.changes).toContain(
      "Moved agents.defaults.compaction.checkpointOutputAllowanceTokens → agents.defaults.compaction.summary.tokens (6000).",
    );
    expect(res.config?.agents?.defaults?.compaction).toEqual({ mode: "safeguard", summary: { tokens: 6_000 } });
  });

  it("keeps a summary setting already written, and drops the old key beside it", () => {
    const res = migrateLegacyConfig({
      agents: { defaults: { compaction: { summary: { percent: 20 }, checkpointOutputAllowanceTokens: 6_000 } } },
    });

    expect(res.config?.agents?.defaults?.compaction).toEqual({ summary: { percent: 20 } });
  });

  it("strips the fixed trigger without converting it, and says so", () => {
    const res = migrateLegacyConfig({
      agents: { defaults: { compaction: { mode: "safeguard", triggerTokens: 70_000 } } },
    });

    expect(res.changes).toContain(
      "Removed agents.defaults.compaction.triggerTokens, which no longer exists: agents.defaults.compaction.trigger takes a percentage instead.",
    );
    expect(res.config?.agents?.defaults?.compaction).toEqual({ mode: "safeguard" });
  });
});

describe("legacy migrate the retired memory index settings", () => {
  // Inert fixture values, never real keys.
  const STALE_KEY = "fixture-stale-memory-key"; // secret-scan-ok: inert fixture
  const VAULT_REF = { source: "vault", provider: "player-one", id: "fixture-item" } as const;
  const NOTE =
    "the per-agent memory index was removed; the embedding models are ordered on Admin > Routing & Models > Other Uses > Memory search";

  it("removes memorySearch whole, from the defaults, each agent and the top level, and the memory backend, by name", () => {
    const res = migrateLegacyConfig({
      memorySearch: { provider: "local" },
      memory: { backend: "qmd", qmd: { command: "qmd" }, citations: "auto" },
      agents: {
        defaults: {
          memorySearch: { provider: "gemini", remote: { apiKey: STALE_KEY, baseUrl: "https://proxy.example/v1" } },
        },
        list: [
          { id: "main", default: true, memorySearch: { provider: "openai", remote: { apiKey: VAULT_REF } } },
          { id: "other" },
        ],
      },
    });

    expect(JSON.stringify(res.config)).not.toContain("memorySearch");
    expect(res.config?.memory).toEqual({ citations: "auto" });
    expect(res.config?.agents?.list?.map((agent) => agent.id)).toEqual(["main", "other"]);
    expect(res.changes).toEqual(
      expect.arrayContaining([
        `Removed retired memorySearch: ${NOTE}.`,
        `Removed retired agents.defaults.memorySearch: ${NOTE}.`,
        `Removed retired agents.list.0.memorySearch: ${NOTE}.`,
        `Removed retired memory.backend: ${NOTE}.`,
        `Removed retired memory.qmd: ${NOTE}.`,
      ]),
    );
    // Names only: no value reaches the change log the boot prints.
    expect(res.changes.join("\n")).not.toContain(STALE_KEY);
    expect(res.changes.join("\n")).not.toContain("proxy.example");
    expect(JSON.stringify(res.config)).not.toContain("fixture-item");
  });

  it("is flagged on load, so the boot runs the migration, and not flagged once it has", () => {
    const stored = {
      memory: { backend: "builtin" },
      agents: {
        defaults: { memorySearch: { enabled: true } },
        list: [{ id: "main", memorySearch: { enabled: false } }],
      },
    };
    expect(findLegacyConfigIssues(stored).map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["agents.defaults.memorySearch", "agents.list", "memory"]),
    );
    expect(findLegacyConfigIssues(migrateLegacyConfig(stored).config)).toEqual([]);
  });

  it("changes nothing when no retired setting is there", () => {
    const res = migrateLegacyConfig({ memory: { citations: "on" }, agents: { list: [{ id: "main" }] } });
    expect(res.changes.filter((change) => change.includes("memory"))).toEqual([]);
  });
});

describe("legacy migrate retired web search provider settings", () => {
  // Inert fixture values, never real keys.
  const STALE_KEY = "fixture-stale-search-key"; // secret-scan-ok: inert fixture
  const VAULT_REF = { source: "vault", provider: "player-one", id: "fixture-search-item" } as const;
  const NOTE = "web search runs on its provider's connection (Accounts page)";

  it("removes the shared slot and a legacy block's key and endpoint, and keeps the settings that move to the plugin", () => {
    const res = migrateLegacyConfig({
      tools: {
        web: {
          search: {
            provider: "gemini",
            apiKey: STALE_KEY,
            gemini: { apiKey: VAULT_REF, baseUrl: "https://proxy.example/v1beta", model: "gemini-2.5-flash" },
            kimi: { apiKey: STALE_KEY, mode: "basic" },
            perplexity: { apiKey: STALE_KEY, baseUrl: "https://proxy.example", model: "sonar" },
          },
          fetch: { firecrawl: { apiKey: STALE_KEY, baseUrl: "https://proxy.example", onlyMainContent: false } },
        },
      },
    });

    expect(res.config?.tools?.web?.search).toEqual({ provider: "gemini" });
    expect(res.config?.tools?.web?.fetch).toEqual({ firecrawl: { onlyMainContent: false } });
    expect(res.config?.plugins?.entries?.google?.config).toEqual({ webSearch: { model: "gemini-2.5-flash" } });
    expect(res.config?.plugins?.entries?.moonshot?.config).toEqual({ webSearch: { mode: "basic" } });
    expect(res.config?.plugins?.entries?.perplexity).toBeUndefined();
    expect(res.changes).toEqual(
      expect.arrayContaining([
        `Removed retired tools.web.search.apiKey: ${NOTE}.`,
        `Removed retired tools.web.search.gemini.apiKey: ${NOTE}.`,
        `Removed retired tools.web.search.gemini.baseUrl: ${NOTE}.`,
        `Removed retired tools.web.search.kimi.apiKey: ${NOTE}.`,
        `Removed retired tools.web.search.perplexity.apiKey: ${NOTE}.`,
        `Removed retired tools.web.search.perplexity.baseUrl: ${NOTE}.`,
        `Removed retired tools.web.search.perplexity.model: ${NOTE}.`,
        `Removed retired tools.web.fetch.firecrawl.apiKey: ${NOTE}.`,
        `Removed retired tools.web.fetch.firecrawl.baseUrl: ${NOTE}.`,
      ]),
    );
    // Names only: no value reaches the change log the boot prints.
    const log = res.changes.join("\n");
    expect(log).not.toContain(STALE_KEY);
    expect(log).not.toContain("fixture-search-item");
    expect(log).not.toContain("proxy.example");
    expect(JSON.stringify(res.config)).not.toContain(STALE_KEY);
    expect(JSON.stringify(res.config)).not.toContain("fixture-search-item");
  });

  it("removes a search plugin's key, endpoint and Perplexity model, and the webSearch block they leave empty", () => {
    const res = migrateLegacyConfig({
      plugins: {
        entries: {
          brave: { enabled: true, config: { webSearch: { apiKey: VAULT_REF, mode: "llm-context" } } },
          tavily: { enabled: true, config: { webSearch: { apiKey: STALE_KEY, baseUrl: "https://proxy.example" } } },
          perplexity: { config: { webSearch: { apiKey: VAULT_REF, model: "perplexity/sonar-pro" } } },
          exa: { config: { webSearch: { apiKey: STALE_KEY } } },
        },
      },
    });

    expect(res.config?.plugins?.entries?.brave).toEqual({
      enabled: true,
      config: { webSearch: { mode: "llm-context" } },
    });
    expect(res.config?.plugins?.entries?.tavily).toEqual({ enabled: true, config: {} });
    expect(res.config?.plugins?.entries?.perplexity?.config).toEqual({});
    expect(res.changes).toEqual(
      expect.arrayContaining([
        `Removed retired plugins.entries.brave.config.webSearch.apiKey: ${NOTE}.`,
        `Removed retired plugins.entries.tavily.config.webSearch.apiKey: ${NOTE}.`,
        `Removed retired plugins.entries.tavily.config.webSearch.baseUrl: ${NOTE}.`,
        `Removed retired plugins.entries.perplexity.config.webSearch.apiKey: ${NOTE}.`,
        `Removed retired plugins.entries.perplexity.config.webSearch.model: ${NOTE}.`,
        `Removed retired plugins.entries.exa.config.webSearch.apiKey: ${NOTE}.`,
      ]),
    );
    expect(res.changes.join("\n")).not.toContain(STALE_KEY);
    expect(JSON.stringify(res.config)).not.toContain("fixture-search-item");
  });

  it("is flagged on load at each retired path, so the boot runs the migration, and not flagged once it has", () => {
    const stored = {
      tools: { web: { search: { gemini: { apiKey: STALE_KEY } }, fetch: { firecrawl: { baseUrl: "https://x" } } } },
      plugins: { entries: { xai: { config: { webSearch: { apiKey: VAULT_REF } } } } },
    };
    expect(findLegacyConfigIssues(stored).map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "tools.web.search.gemini.apiKey",
        "tools.web.fetch.firecrawl.baseUrl",
        "plugins.entries.xai.config.webSearch.apiKey",
      ]),
    );
    const migrated = migrateLegacyConfig(stored).config;
    expect(
      findLegacyConfigIssues(migrated).filter((issue) => RETIRED_WEB_SEARCH_KEY_PATHS.includes(issue.path)),
    ).toEqual([]);
  });

  it("changes nothing when no retired setting is there", () => {
    const res = migrateLegacyConfig({
      tools: { web: { search: { provider: "brave", maxResults: 5 }, fetch: { firecrawl: { enabled: false } } } },
      plugins: { entries: { brave: { config: { webSearch: { mode: "web" } } } } },
    });
    expect(res.changes.filter((change) => change.includes("retired"))).toEqual([]);
  });
});

describe("legacy migrate mention routing", () => {
  it("moves routing.groupChat.requireMention into channel group defaults", () => {
    const res = migrateLegacyConfig({
      routing: {
        groupChat: {
          requireMention: true,
        },
      },
    });

    expect(res.changes).toContain(
      'Moved routing.groupChat.requireMention → channels.telegram.groups."*".requireMention.',
    );
    expect(res.changes).toContain(
      'Moved routing.groupChat.requireMention → channels.imessage.groups."*".requireMention.',
    );
    expect(res.config?.channels?.telegram?.groups?.["*"]?.requireMention).toBe(true);
    expect(res.config?.channels?.imessage?.groups?.["*"]?.requireMention).toBe(true);
    expect((res.config as { routing?: unknown } | null)?.routing).toBeUndefined();
  });

  it("moves channels.telegram.requireMention into groups.*.requireMention", () => {
    const res = migrateLegacyConfig({
      channels: {
        telegram: {
          requireMention: false,
        },
      },
    });

    expect(res.changes).toContain('Moved telegram.requireMention → channels.telegram.groups."*".requireMention.');
    expect(res.config?.channels?.telegram?.groups?.["*"]?.requireMention).toBe(false);
    expect(
      (res.config?.channels?.telegram as { requireMention?: unknown } | undefined)?.requireMention,
    ).toBeUndefined();
  });
});

describe("legacy migrate heartbeat -> sentry config", () => {
  it("moves top-level heartbeat into agents.defaults.sentry", () => {
    const res = migrateLegacyConfig({
      heartbeat: {
        model: "anthropic/claude-haiku-4-5-20251001",
        every: "30m",
      },
    });

    expect(res.changes).toContain("Moved heartbeat → agents.defaults.heartbeat.");
    expect(res.changes).toContain("Renamed agents.defaults.heartbeat → agents.defaults.sentry.");
    expect(res.config?.agents?.defaults?.sentry).toEqual({
      model: "anthropic/claude-haiku-4-5-20251001",
      every: "30m",
    });
    expect((res.config as { heartbeat?: unknown } | null)?.heartbeat).toBeUndefined();
    expect((res.config?.agents?.defaults as { heartbeat?: unknown } | undefined)?.heartbeat).toBeUndefined();
  });

  it("moves top-level heartbeat visibility into channels.defaults.sentry", () => {
    const res = migrateLegacyConfig({
      heartbeat: {
        showOk: true,
        showAlerts: false,
        useIndicator: false,
      },
    });

    expect(res.config?.channels?.defaults?.sentry).toEqual({
      showOk: true,
      showAlerts: false,
      useIndicator: false,
    });
    expect((res.config as { heartbeat?: unknown } | null)?.heartbeat).toBeUndefined();
  });

  it("keeps explicit agents.defaults.sentry values when merging legacy heartbeat", () => {
    const res = migrateLegacyConfig({
      heartbeat: {
        model: "anthropic/claude-haiku-4-5-20251001",
        every: "30m",
      },
      agents: {
        defaults: {
          sentry: {
            every: "1h",
            target: "telegram",
          },
        },
      },
    });

    // Top-level heartbeat lands in agents.defaults.heartbeat, then merges into the
    // explicit agents.defaults.sentry, keeping the explicit sentry values.
    expect(res.config?.agents?.defaults?.sentry).toEqual({
      every: "1h",
      target: "telegram",
      model: "anthropic/claude-haiku-4-5-20251001",
    });
    expect((res.config as { heartbeat?: unknown } | null)?.heartbeat).toBeUndefined();
  });

  it("preserves agent.heartbeat precedence over top-level heartbeat legacy key", () => {
    const res = migrateLegacyConfig({
      agent: {
        heartbeat: {
          every: "1h",
          target: "telegram",
        },
      },
      heartbeat: {
        every: "30m",
        target: "discord",
        model: "anthropic/claude-haiku-4-5-20251001",
      },
    });

    expect(res.config?.agents?.defaults?.sentry).toEqual({
      every: "1h",
      target: "telegram",
      model: "anthropic/claude-haiku-4-5-20251001",
    });
    expect((res.config as { heartbeat?: unknown } | null)?.heartbeat).toBeUndefined();
    expect((res.config as { agent?: unknown } | null)?.agent).toBeUndefined();
  });

  it("renames an in-place agents.defaults.heartbeat to agents.defaults.sentry", () => {
    const res = migrateLegacyConfig({
      agents: {
        defaults: {
          heartbeat: { every: "45m", target: "telegram" },
        },
      },
    });

    expect(res.changes).toContain("Renamed agents.defaults.heartbeat → agents.defaults.sentry.");
    expect(res.config?.agents?.defaults?.sentry).toEqual({ every: "45m", target: "telegram" });
    expect((res.config?.agents?.defaults as { heartbeat?: unknown } | undefined)?.heartbeat).toBeUndefined();
  });

  it("renames a per-channel heartbeat to sentry", () => {
    const res = migrateLegacyConfig({
      channels: {
        defaults: { heartbeat: { showOk: false } },
        telegram: { heartbeat: { showAlerts: true } },
      },
    });

    expect(res.config?.channels?.defaults?.sentry).toEqual({ showOk: false });
    expect((res.config?.channels as { telegram?: { sentry?: unknown } } | undefined)?.telegram?.sentry).toEqual({
      showAlerts: true,
    });
  });

  it("drops blocked prototype keys when migrating top-level heartbeat", () => {
    const res = migrateLegacyConfig(
      JSON.parse('{"heartbeat":{"every":"30m","__proto__":{"polluted":true},"showOk":true}}') as Record<
        string,
        unknown
      >,
    );

    const sentry = res.config?.agents?.defaults?.sentry as Record<string, unknown> | undefined;
    expect(sentry?.every).toBe("30m");
    expect((sentry as { polluted?: unknown } | undefined)?.polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(sentry ?? {}, "__proto__")).toBe(false);
    expect(res.config?.channels?.defaults?.sentry).toEqual({ showOk: true });
  });

  it("records a migration change when removing empty top-level heartbeat", () => {
    const res = migrateLegacyConfig({
      heartbeat: {},
    });

    expect(res.changes).toContain("Removed empty top-level heartbeat.");
    expect(res.config).not.toBeNull();
    expect((res.config as { heartbeat?: unknown } | null)?.heartbeat).toBeUndefined();
  });
});

describe("legacy migrate controlUi.allowedOrigins seed (issue #29385)", () => {
  it("seeds allowedOrigins for bind=lan with no existing controlUi config", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        auth: { mode: "token", token: "tok" },
      },
    });
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
    expect(res.changes.some((c) => c.includes("gateway.controlUi.allowedOrigins"))).toBe(true);
    expect(res.changes.some((c) => c.includes("bind=lan"))).toBe(true);
  });

  it("seeds allowedOrigins using configured port", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        port: 9000,
        auth: { mode: "token", token: "tok" },
      },
    });
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toEqual(["http://localhost:9000", "http://127.0.0.1:9000"]);
  });

  it("seeds allowedOrigins including custom bind host for bind=custom", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "custom",
        customBindHost: "192.168.1.100",
        auth: { mode: "token", token: "tok" },
      },
    });
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toContain("http://192.168.1.100:18789");
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toContain("http://localhost:18789");
  });

  it("does not overwrite existing allowedOrigins — returns null (no migration needed)", () => {
    // When allowedOrigins already exists, the migration is a no-op.
    // applyLegacyMigrations returns next=null when changes.length===0, so config is null.
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        auth: { mode: "token", token: "tok" },
        controlUi: { allowedOrigins: ["https://control.example.com"] },
      },
    });
    expect(res.config).toBeNull();
    expect(res.changes).toHaveLength(0);
  });

  it("does not migrate when dangerouslyAllowHostHeaderOriginFallback is set — returns null", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        auth: { mode: "token", token: "tok" },
        controlUi: { dangerouslyAllowHostHeaderOriginFallback: true },
      },
    });
    expect(res.config).toBeNull();
    expect(res.changes).toHaveLength(0);
  });

  it("seeds allowedOrigins when existing entries are blank strings", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        auth: { mode: "token", token: "tok" },
        controlUi: { allowedOrigins: ["", "   "] },
      },
    });
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
    expect(res.changes.some((c) => c.includes("gateway.controlUi.allowedOrigins"))).toBe(true);
  });

  it("does not migrate loopback bind — returns null", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "loopback",
        auth: { mode: "token", token: "tok" },
      },
    });
    expect(res.config).toBeNull();
    expect(res.changes).toHaveLength(0);
  });

  it("preserves existing controlUi fields when seeding allowedOrigins", () => {
    const res = migrateLegacyConfig({
      gateway: {
        bind: "lan",
        auth: { mode: "token", token: "tok" },
        controlUi: { basePath: "/app" },
      },
    });
    expect(res.config?.gateway?.controlUi?.basePath).toBe("/app");
    expect(res.config?.gateway?.controlUi?.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
  });
});

describe("legacy migrate the deleted acpx plugin", () => {
  // instance.example.com, 21 Nov 2026: every start warned "plugins.entries.acpx: plugin removed" after acpx was deleted.
  const stored = {
    plugins: {
      allow: ["acpx", "telegram"],
      deny: ["acpx"],
      entries: { acpx: { enabled: true, config: { permissionMode: "approve-all" } }, telegram: { enabled: true } },
    },
  };

  it("is flagged on load, so the boot runs the migration, and not flagged once it has", () => {
    expect(findLegacyConfigIssues(stored).map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["plugins.entries.acpx", "plugins.allow", "plugins.deny"]),
    );
    expect(findLegacyConfigIssues(migrateLegacyConfig(stored).config)).toEqual([]);
  });

  it("drops its entry and its name in the allow and deny lists, and keeps every other plugin's", () => {
    const res = migrateLegacyConfig(structuredClone(stored));
    expect(res.config?.plugins?.entries).toEqual({ telegram: { enabled: true } });
    expect(res.config?.plugins?.allow).toEqual(["telegram"]);
    expect(res.config?.plugins?.deny).toEqual([]);
    expect(res.changes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Removed plugins.entries.acpx"),
        expect.stringContaining("Removed acpx from plugins.allow"),
        expect.stringContaining("Removed acpx from plugins.deny"),
      ]),
    );
  });

  it("loads with its name in the allow and deny lists as stored, so every write's diff sees a removal of it", () => {
    // instance.example.com and mai, 22 Nov 2026: a loaded list without the name hid it from every write, the boot's included.
    const { refused, checked } = legacyIssuesForValidation(structuredClone(stored));
    expect(refused).toEqual([]);
    const plugins = (checked as typeof stored).plugins;
    expect(plugins.allow).toEqual(["acpx", "telegram"]);
    expect(plugins.deny).toEqual(["acpx"]);
    // The entry is a key of its own: taken out on load, and unset by name by the boot's write.
    expect(plugins.entries).toEqual({ telegram: { enabled: true } });
    expect(migrateLegacyConfig(structuredClone(stored)).unsetPaths).toEqual([["plugins", "entries", "acpx"]]);
  });

  it("changes nothing for a config that never named it", () => {
    const res = migrateLegacyConfig({ plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } } });
    expect(res.changes.filter((change) => change.includes("acpx"))).toEqual([]);
  });
});

describe("pendingLegacyConfigMigration", () => {
  const contextPruningConfig = {
    agents: { defaults: { contextPruning: { mode: "cache-ttl", ttl: "1h" } } },
  };
  const contextPruningIssues = findLegacyConfigIssues(contextPruningConfig);

  it("returns pending changes when an auto-migrated legacy key is the only fault", () => {
    const pending = pendingLegacyConfigMigration({
      parsed: contextPruningConfig,
      resolved: contextPruningConfig,
      legacyIssues: contextPruningIssues,
      env: {},
    });
    expect(pending?.changes).toContain("Removed agents.defaults.contextPruning, which no longer exists.");
  });

  it("returns null in Nix mode, when no legacy issues exist, or for an unmigratable legacy key", () => {
    expect(
      pendingLegacyConfigMigration({
        parsed: contextPruningConfig,
        legacyIssues: contextPruningIssues,
        env: { PLAYER_ONE_NIX_MODE: "1" },
      }),
    ).toBeNull();
    expect(
      pendingLegacyConfigMigration({
        parsed: contextPruningConfig,
        legacyIssues: [],
        env: {},
      }),
    ).toBeNull();
    const unmigratableHeartbeat = { heartbeat: "30m" };
    expect(
      pendingLegacyConfigMigration({
        parsed: unmigratableHeartbeat,
        legacyIssues: findLegacyConfigIssues(unmigratableHeartbeat),
        env: {},
      }),
    ).toBeNull();
    expect(
      pendingLegacyConfigMigration({
        parsed: { $include: "./legacy.json" },
        resolved: contextPruningConfig,
        legacyIssues: contextPruningIssues,
        env: {},
      }),
    ).toBeNull();
  });

  it("returns null when another invalid key is present in parsed or resolved", () => {
    const mixedParsed = { ...contextPruningConfig, unknownUnmigratedKey: true };
    expect(
      pendingLegacyConfigMigration({
        parsed: mixedParsed,
        resolved: mixedParsed,
        legacyIssues: contextPruningIssues,
        env: {},
      }),
    ).toBeNull();
    expect(
      pendingLegacyConfigMigration({
        parsed: contextPruningConfig,
        resolved: { ...contextPruningConfig, unknownFromInclude: true },
        legacyIssues: contextPruningIssues,
        env: {},
      }),
    ).toBeNull();
  });
});
