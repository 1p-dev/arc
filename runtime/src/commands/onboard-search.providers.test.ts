import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";

const mocks = vi.hoisted(() => ({
  resolvePluginWebSearchProviders: vi.fn<(params?: { config?: PlayerOneConfig }) => PluginWebSearchProviderEntry[]>(
    () => [],
  ),
  listBundledWebSearchProviders: vi.fn<() => PluginWebSearchProviderEntry[]>(() => []),
  resolveBundledWebSearchPluginId: vi.fn<(providerId?: string) => string | undefined>(() => undefined),
}));

vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: mocks.resolvePluginWebSearchProviders,
  resolveRuntimeWebSearchProviders: vi.fn(() => []),
}));

vi.mock("../plugins/bundled-web-search.js", () => ({
  listBundledWebSearchProviders: mocks.listBundledWebSearchProviders,
  resolveBundledWebSearchPluginId: mocks.resolveBundledWebSearchPluginId,
  resolveBundledWebSearchPluginIds: vi.fn(() => []),
}));

// No provider is connected in these tests: the seam answers so without reading
// the machine's credential store.
vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) => ({ ok: false, provider, reason: "not-connected" }),
  };
});

function createCustomProviderEntry(): PluginWebSearchProviderEntry {
  return {
    id: "custom-search" as never,
    pluginId: "custom-plugin",
    label: "Custom Search",
    hint: "Custom provider",
    connection: "custom-provider",
    createTool: () => null,
  };
}

function createBundledFirecrawlEntry(): PluginWebSearchProviderEntry {
  return {
    id: "firecrawl",
    pluginId: "firecrawl",
    label: "Firecrawl Search",
    hint: "Structured results",
    connection: "firecrawl",
    createTool: () => null,
  };
}

function createBundledDuckDuckGoEntry(): PluginWebSearchProviderEntry {
  return {
    id: "duckduckgo",
    pluginId: "duckduckgo",
    label: "DuckDuckGo Search (experimental)",
    hint: "Free fallback",
    createTool: () => null,
  };
}

function createPrompter(selectValue: string) {
  const notes: string[] = [];
  const prompter = {
    intro: vi.fn(async () => {}),
    outro: vi.fn(async () => {}),
    note: vi.fn(async (message: string) => {
      notes.push(message);
    }),
    select: vi.fn(async () => selectValue),
    multiselect: vi.fn(async () => []),
    text: vi.fn(async () => {
      throw new Error("web search setup must never ask for text (a key)");
    }),
    confirm: vi.fn(async () => true),
    progress: vi.fn(() => ({ update: vi.fn(), stop: vi.fn() })),
  };
  return { prompter, notes };
}

describe("onboard-search provider resolution", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("selects a config-aware non-bundled provider without a key, and says to connect its provider", async () => {
    const customEntry = createCustomProviderEntry();
    mocks.resolvePluginWebSearchProviders.mockImplementation((params) => (params?.config ? [customEntry] : []));

    const mod = await import("./onboard-search.js");
    const cfg: PlayerOneConfig = {
      plugins: { installs: { "custom-plugin": { installPath: "/tmp/custom-plugin", source: "path" } } },
    };
    const { prompter, notes } = createPrompter("custom-search");

    const result = await mod.setupSearch(cfg, {} as never, prompter as never);

    expect(result.tools?.web?.search?.provider).toBe("custom-search");
    expect(result.tools?.web?.search?.enabled).toBe(true);
    expect(result.plugins?.entries?.["custom-plugin"]?.enabled).toBe(true);
    expect(result.plugins?.entries?.["custom-plugin"]?.config).toBeUndefined();
    expect(prompter.text).not.toHaveBeenCalled();
    expect(notes.at(-1)).toContain("Custom Search runs on your custom-provider connection.");
    expect(notes.at(-1)).toContain("Connect custom-provider on the Providers page");
  });

  it("does not select a bundled provider the plugin policy switches off", async () => {
    mocks.resolvePluginWebSearchProviders.mockReturnValue([]);
    mocks.listBundledWebSearchProviders.mockReturnValue([createBundledFirecrawlEntry()]);
    mocks.resolveBundledWebSearchPluginId.mockReturnValue("firecrawl");

    const mod = await import("./onboard-search.js");
    const cfg: PlayerOneConfig = {
      tools: { web: { search: { provider: "firecrawl" } } },
      plugins: { enabled: false },
    };

    expect(mod.resolveSearchProviderOptions(cfg)).toEqual([]);
    expect(mod.applySearchProviderSelection(cfg, "firecrawl")).toBe(cfg);
  });

  it("offers the keyless provider first when no search provider is connected", async () => {
    const duckduckgoEntry = createBundledDuckDuckGoEntry();
    mocks.resolvePluginWebSearchProviders.mockReturnValue([createBundledFirecrawlEntry(), duckduckgoEntry]);

    const mod = await import("./onboard-search.js");
    const { prompter, notes } = createPrompter("duckduckgo");

    const result = await mod.setupSearch({} as PlayerOneConfig, {} as never, prompter as never);

    expect(prompter.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "duckduckgo" }));
    expect(result.tools?.web?.search?.provider).toBe("duckduckgo");
    expect(result.plugins?.entries?.duckduckgo?.enabled).toBe(true);
    expect(notes.some((message) => message.includes("works without an API key"))).toBe(true);
  });
});
