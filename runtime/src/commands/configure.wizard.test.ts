import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const mocks = vi.hoisted(() => ({
  clackIntro: vi.fn(),
  clackOutro: vi.fn(),
  clackSelect: vi.fn(),
  clackText: vi.fn(),
  clackConfirm: vi.fn(),
  applySearchProviderSelection: vi.fn(),
  resolveSearchProviderOptions: vi.fn(),
  /** The providers whose connection can serve; any other is not connected. */
  connected: new Set<string>(),
  readConfigFileSnapshot: vi.fn(),
  writeConfigFile: vi.fn(),
  resolveGatewayPort: vi.fn(),
  createClackPrompter: vi.fn(),
  note: vi.fn(),
  printWizardHeader: vi.fn(),
  probeGatewayReachable: vi.fn(),
  waitForGatewayReachable: vi.fn(),
  resolveControlUiLinks: vi.fn(),
  summarizeExistingConfig: vi.fn(),
}));

vi.mock("@clack/prompts", () => ({
  intro: mocks.clackIntro,
  outro: mocks.clackOutro,
  select: mocks.clackSelect,
  text: mocks.clackText,
  confirm: mocks.clackConfirm,
}));

vi.mock("../config/config.js", () => ({
  CONFIG_PATH: "~/.1p/1p.json",
  readConfigFileSnapshot: mocks.readConfigFileSnapshot,
  writeConfigFile: mocks.writeConfigFile,
  resolveGatewayPort: mocks.resolveGatewayPort,
}));

vi.mock("../wizard/clack-prompter.js", () => ({
  createClackPrompter: mocks.createClackPrompter,
}));

vi.mock("../terminal/note.js", () => ({
  note: mocks.note,
}));

vi.mock("./onboard-helpers.js", () => ({
  DEFAULT_WORKSPACE: "~/.1p/workspace",
  applyWizardMetadata: (cfg: PlayerOneConfig) => cfg,
  ensureWorkspaceAndSessions: vi.fn(),
  guardCancel: <T>(value: T) => value,
  printWizardHeader: mocks.printWizardHeader,
  probeGatewayReachable: mocks.probeGatewayReachable,
  resolveControlUiLinks: mocks.resolveControlUiLinks,
  summarizeExistingConfig: mocks.summarizeExistingConfig,
  waitForGatewayReachable: mocks.waitForGatewayReachable,
}));

vi.mock("./health.js", () => ({
  healthCommand: vi.fn(),
}));

vi.mock("./health-format.js", () => ({
  formatHealthCheckFailure: vi.fn(),
}));

vi.mock("./configure.gateway.js", () => ({
  promptGatewayConfig: vi.fn(),
}));

vi.mock("./configure.gateway-auth.js", () => ({
  promptAuthConfig: vi.fn(),
}));

vi.mock("./configure.channels.js", () => ({
  removeChannelConfigWizard: vi.fn(),
}));

vi.mock("./configure.daemon.js", () => ({
  maybeInstallDaemon: vi.fn(),
}));

vi.mock("./onboard-remote.js", () => ({
  promptRemoteGatewayConfig: vi.fn(),
}));

vi.mock("./onboard-skills.js", () => ({
  setupSkills: vi.fn(),
}));

vi.mock("./onboard-channels.js", () => ({
  setupChannels: vi.fn(),
}));

// The wizard reads the connection wording through onboard-search; the wording
// is the real module's, over a seam each test connects.
vi.mock("./onboard-search.js", async () => {
  const connection = await vi.importActual<typeof import("./onboard-search-connection.js")>(
    "./onboard-search-connection.js",
  );
  return {
    resolveSearchProviderOptions: mocks.resolveSearchProviderOptions,
    resolveDefaultSearchProvider: (_cfg: PlayerOneConfig, options: Array<{ id: string }>) => options[0]?.id,
    applySearchProviderSelection: mocks.applySearchProviderSelection,
    describeSearchProviderConnection: connection.describeSearchProviderConnection,
    searchProviderHint: connection.searchProviderHint,
    searchProviderReady: connection.searchProviderReady,
  };
});

vi.mock("../web-search/runtime.js", () => ({
  webSearchProviderAccess: (entry: { connection?: string }) =>
    !entry.connection || mocks.connected.has(entry.connection)
      ? { usable: true }
      : { usable: false, reason: "not-connected" },
}));

vi.mock("../agents/providers/provider-access.js", () => ({
  productionProviderAccessDeps: {},
  resolveProviderAccess: vi.fn(),
  providerAccessStatus: vi.fn(),
}));

const FIRECRAWL_ENTRY = {
  id: "firecrawl",
  pluginId: "firecrawl",
  label: "Firecrawl Search",
  hint: "Structured results with optional result scraping",
  connection: "firecrawl",
  createTool: () => null,
};

import { WizardCancelledError } from "../wizard/prompts.js";
import { runConfigureWizard } from "./configure.wizard.js";

describe("runConfigureWizard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connected.clear();
    vi.unstubAllEnvs();
    mocks.resolveSearchProviderOptions.mockReturnValue([FIRECRAWL_ENTRY]);
    mocks.applySearchProviderSelection.mockReset();
    mocks.applySearchProviderSelection.mockImplementation((cfg: PlayerOneConfig) => cfg);
  });

  it("persists gateway.mode=local when only the run mode is selected", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: false,
      valid: true,
      config: {},
      issues: [],
    });
    mocks.resolveGatewayPort.mockReturnValue(18789);
    mocks.probeGatewayReachable.mockResolvedValue({ ok: false });
    mocks.resolveControlUiLinks.mockReturnValue({ wsUrl: "ws://127.0.0.1:18789" });
    mocks.summarizeExistingConfig.mockReturnValue("");
    mocks.createClackPrompter.mockReturnValue({});

    const selectQueue = ["local", "__continue"];
    mocks.clackSelect.mockImplementation(async () => selectQueue.shift());
    mocks.clackIntro.mockResolvedValue(undefined);
    mocks.clackOutro.mockResolvedValue(undefined);
    mocks.clackText.mockResolvedValue("");
    mocks.clackConfirm.mockResolvedValue(false);

    await runConfigureWizard(
      { command: "configure" },
      {
        log: vi.fn(),
        error: vi.fn(),
        exit: vi.fn(),
      },
    );

    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.objectContaining({
        gateway: expect.objectContaining({ mode: "local" }),
      }),
    );
  });

  it("exits with code 1 when configure wizard is cancelled", async () => {
    const runtime = {
      log: vi.fn(),
      error: vi.fn(),
      exit: vi.fn(),
    };

    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: false,
      valid: true,
      config: {},
      issues: [],
    });
    mocks.probeGatewayReachable.mockResolvedValue({ ok: false });
    mocks.resolveControlUiLinks.mockReturnValue({ wsUrl: "ws://127.0.0.1:18789" });
    mocks.summarizeExistingConfig.mockReturnValue("");
    mocks.createClackPrompter.mockReturnValue({});
    mocks.clackSelect.mockRejectedValueOnce(new WizardCancelledError());

    await runConfigureWizard({ command: "configure" }, runtime);

    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  function startWebSection() {
    mocks.readConfigFileSnapshot.mockResolvedValue({ exists: false, valid: true, config: {}, issues: [] });
    mocks.resolveGatewayPort.mockReturnValue(18789);
    mocks.probeGatewayReachable.mockResolvedValue({ ok: false });
    mocks.resolveControlUiLinks.mockReturnValue({ wsUrl: "ws://127.0.0.1:18789" });
    mocks.summarizeExistingConfig.mockReturnValue("");
    mocks.createClackPrompter.mockReturnValue({});
    mocks.applySearchProviderSelection.mockImplementation((cfg: PlayerOneConfig, provider: string) => ({
      ...cfg,
      tools: { ...cfg.tools, web: { ...cfg.tools?.web, search: { provider, enabled: true } } },
      plugins: { ...cfg.plugins, entries: { ...cfg.plugins?.entries, firecrawl: { enabled: true } } },
    }));
    const selectQueue = ["local", "firecrawl"];
    const confirmQueue = [true, false];
    mocks.clackSelect.mockImplementation(async () => selectQueue.shift());
    mocks.clackConfirm.mockImplementation(async () => confirmQueue.shift());
    mocks.clackIntro.mockResolvedValue(undefined);
    mocks.clackOutro.mockResolvedValue(undefined);
    return runConfigureWizard(
      { command: "configure", sections: ["web"] },
      { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    );
  }

  function webSearchNotes(): string[] {
    return mocks.note.mock.calls.filter(([, title]) => title === "Web search").map(([message]) => String(message));
  }

  it("selects a search provider without asking for a key, and says to connect it on the Accounts page", async () => {
    await startWebSection();

    expect(mocks.clackText).not.toHaveBeenCalled();
    expect(mocks.applySearchProviderSelection).toHaveBeenCalledWith(
      expect.objectContaining({ gateway: expect.objectContaining({ mode: "local" }) }),
      "firecrawl",
    );
    const written = mocks.writeConfigFile.mock.calls.at(-1)?.[0] as PlayerOneConfig;
    expect(written.tools?.web?.search).toEqual(expect.objectContaining({ provider: "firecrawl", enabled: true }));
    expect(written.plugins?.entries?.firecrawl).toEqual({ enabled: true });
    const note = webSearchNotes().at(-1) ?? "";
    expect(note).toContain("Firecrawl Search runs on your Firecrawl connection.");
    expect(note).toContain(
      "Firecrawl is not connected. Connect Firecrawl on the Accounts page (Admin → Accounts & Pools).",
    );
  });

  it("says a connected search provider runs on its connection, and marks it connected in the list", async () => {
    mocks.connected.add("firecrawl");
    await startWebSection();

    // The prompt styles its message and hints, so look the list up by its option.
    const providerSelect = mocks.clackSelect.mock.calls
      .map(([params]) => params as { options: Array<{ value: string; hint?: string }> })
      .find((params) => params.options.some((option) => option.value === "firecrawl"));
    expect(providerSelect?.options[0]?.hint).toContain("· connected");
    const note = webSearchNotes().at(-1) ?? "";
    expect(note).toContain("Firecrawl Search runs on your Firecrawl connection.");
    expect(note).not.toContain("not connected");
  });

  it("an environment key changes nothing: no key prompt, no key written, still told to connect", async () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "fc-env-fixture"); // secret-scan-ok: inert fixture
    await startWebSection();

    expect(mocks.clackText).not.toHaveBeenCalled();
    const written = mocks.writeConfigFile.mock.calls.at(-1)?.[0] as PlayerOneConfig;
    expect(JSON.stringify(written)).not.toContain("fc-env-fixture");
    expect(webSearchNotes().at(-1)).toContain("Firecrawl is not connected.");
  });

  it("does not crash when web search providers are unavailable under plugin policy", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: false,
      valid: true,
      config: {},
      issues: [],
    });
    mocks.resolveGatewayPort.mockReturnValue(18789);
    mocks.probeGatewayReachable.mockResolvedValue({ ok: false });
    mocks.resolveControlUiLinks.mockReturnValue({ wsUrl: "ws://127.0.0.1:18789" });
    mocks.summarizeExistingConfig.mockReturnValue("");
    mocks.createClackPrompter.mockReturnValue({});
    mocks.resolveSearchProviderOptions.mockReturnValue([]);

    const selectQueue = ["local"];
    const confirmQueue = [true, false];
    mocks.clackSelect.mockImplementation(async () => selectQueue.shift());
    mocks.clackConfirm.mockImplementation(async () => confirmQueue.shift());
    mocks.clackText.mockResolvedValue("");
    mocks.clackIntro.mockResolvedValue(undefined);
    mocks.clackOutro.mockResolvedValue(undefined);

    await expect(
      runConfigureWizard(
        { command: "configure", sections: ["web"] },
        {
          log: vi.fn(),
          error: vi.fn(),
          exit: vi.fn(),
        },
      ),
    ).resolves.toBeUndefined();

    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("No web search providers are currently available under this plugin policy."),
      "Web search",
    );
    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: expect.objectContaining({
          web: expect.objectContaining({
            search: expect.objectContaining({
              enabled: false,
            }),
          }),
        }),
      }),
    );
  });

  it("says a keyless web search provider works without an API key", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: false,
      valid: true,
      config: {},
      issues: [],
    });
    mocks.resolveGatewayPort.mockReturnValue(18789);
    mocks.probeGatewayReachable.mockResolvedValue({ ok: false });
    mocks.resolveControlUiLinks.mockReturnValue({ wsUrl: "ws://127.0.0.1:18789" });
    mocks.summarizeExistingConfig.mockReturnValue("");
    mocks.createClackPrompter.mockReturnValue({});
    mocks.resolveSearchProviderOptions.mockReturnValue([
      {
        id: "duckduckgo",
        pluginId: "duckduckgo",
        label: "DuckDuckGo Search (experimental)",
        hint: "Free fallback",
        createTool: () => null,
      },
    ]);
    mocks.applySearchProviderSelection.mockImplementation((cfg: PlayerOneConfig, provider: string) => ({
      ...cfg,
      tools: {
        ...cfg.tools,
        web: {
          ...cfg.tools?.web,
          search: {
            provider,
            enabled: true,
          },
        },
      },
      plugins: {
        ...cfg.plugins,
        entries: {
          ...cfg.plugins?.entries,
          duckduckgo: {
            enabled: true,
          },
        },
      },
    }));

    const selectQueue = ["local", "duckduckgo"];
    const confirmQueue = [true, false];
    mocks.clackSelect.mockImplementation(async () => selectQueue.shift());
    mocks.clackConfirm.mockImplementation(async () => confirmQueue.shift());
    mocks.clackIntro.mockResolvedValue(undefined);
    mocks.clackOutro.mockResolvedValue(undefined);

    await runConfigureWizard(
      { command: "configure", sections: ["web"] },
      {
        log: vi.fn(),
        error: vi.fn(),
        exit: vi.fn(),
      },
    );

    expect(mocks.clackText).not.toHaveBeenCalled();
    expect(mocks.applySearchProviderSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        gateway: expect.objectContaining({ mode: "local" }),
      }),
      "duckduckgo",
    );
    expect(mocks.note).toHaveBeenCalledWith(expect.stringContaining("works without an API key"), "Web search");
  });
});
