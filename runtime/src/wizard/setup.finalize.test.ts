import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWizardPrompter as buildWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import type { RuntimeEnv } from "../runtime.js";

const runTui = vi.hoisted(() => vi.fn(async () => {}));
const probeGatewayReachable = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const setupWizardShellCompletion = vi.hoisted(() => vi.fn(async () => {}));
const buildGatewayInstallPlan = vi.hoisted(() =>
  vi.fn(async () => ({
    programArguments: [],
    workingDirectory: "/tmp",
    environment: {},
  })),
);
const gatewayServiceInstall = vi.hoisted(() => vi.fn(async () => {}));
const gatewayServiceRestart = vi.hoisted(() =>
  vi.fn<() => Promise<{ outcome: "completed" } | { outcome: "scheduled" }>>(async () => ({
    outcome: "completed",
  })),
);
const gatewayServiceUninstall = vi.hoisted(() => vi.fn(async () => {}));
const gatewayServiceIsLoaded = vi.hoisted(() => vi.fn(async () => false));
const resolveGatewayInstallToken = vi.hoisted(() =>
  vi.fn(async () => ({
    token: undefined,
    tokenRefConfigured: true,
    warnings: [],
  })),
);
const isSystemdUserServiceAvailable = vi.hoisted(() => vi.fn(async () => true));
const readSystemdUserLingerStatus = vi.hoisted(() =>
  vi.fn(async () => ({ user: "test-user", linger: "yes" as const })),
);
const resolveSetupSecretInputString = vi.hoisted(() => vi.fn<() => Promise<string | undefined>>(async () => undefined));
/** The providers whose connection can serve; any other is not connected. */
const connected = vi.hoisted(() => new Set<string>());
/** The provider "auto" picks, as web-search/runtime decides it (tested there). */
const resolveWebSearchProviderId = vi.hoisted(() => vi.fn<() => string>(() => ""));
const listConfiguredWebSearchProviders = vi.hoisted(() =>
  vi.fn<(params?: { config?: PlayerOneConfig }) => PluginWebSearchProviderEntry[]>(() => []),
);

vi.mock("../commands/onboard-helpers.js", () => ({
  detectBrowserOpenSupport: vi.fn(async () => ({ ok: false })),
  formatControlUiSshHint: vi.fn(() => "ssh hint"),
  openUrl: vi.fn(async () => false),
  probeGatewayReachable,
  resolveControlUiLinks: vi.fn(() => ({
    httpUrl: "http://127.0.0.1:18789",
    wsUrl: "ws://127.0.0.1:18789",
  })),
  waitForGatewayReachable: vi.fn(async () => {}),
}));

vi.mock("../commands/daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint: vi.fn(() => "hint"),
}));

vi.mock("../commands/gateway-install-token.js", () => ({
  resolveGatewayInstallToken,
}));

vi.mock("../commands/daemon-runtime.js", () => ({
  DEFAULT_GATEWAY_DAEMON_RUNTIME: "node",
  GATEWAY_DAEMON_RUNTIME_OPTIONS: [{ value: "node", label: "Node" }],
}));

vi.mock("../commands/health-format.js", () => ({
  formatHealthCheckFailure: vi.fn(() => "health failed"),
}));

vi.mock("../commands/health.js", () => ({
  healthCommand: vi.fn(async () => {}),
}));

vi.mock("../web-search/runtime.js", () => ({
  listConfiguredWebSearchProviders,
  resolveWebSearchProviderId,
  webSearchProviderAccess: (entry: { connection?: string }) =>
    !entry.connection || connected.has(entry.connection)
      ? { usable: true }
      : { usable: false, reason: "not-connected" },
}));

vi.mock("../agents/providers/provider-access.js", () => ({
  productionProviderAccessDeps: {},
  resolveProviderAccess: vi.fn(),
  providerAccessStatus: vi.fn(),
}));

vi.mock("../daemon/service.js", () => ({
  describeGatewayServiceRestart: vi.fn((serviceNoun: string, result: { outcome: string }) =>
    result.outcome === "scheduled"
      ? {
          scheduled: true,
          daemonActionResult: "scheduled",
          message: `restart scheduled, ${serviceNoun.toLowerCase()} will restart momentarily`,
          progressMessage: `${serviceNoun} service restart scheduled.`,
        }
      : {
          scheduled: false,
          daemonActionResult: "restarted",
          message: `${serviceNoun} service restarted.`,
          progressMessage: `${serviceNoun} service restarted.`,
        },
  ),
  resolveGatewayService: vi.fn(() => ({
    isLoaded: gatewayServiceIsLoaded,
    restart: gatewayServiceRestart,
    uninstall: gatewayServiceUninstall,
    install: gatewayServiceInstall,
  })),
}));

vi.mock("../daemon/systemd.js", () => ({
  isSystemdUserServiceAvailable,
  readSystemdUserLingerStatus,
}));

vi.mock("../terminal/restore.js", () => ({
  restoreTerminalState: vi.fn(),
}));

vi.mock("../tui/tui.js", () => ({
  runTui,
}));

vi.mock("./setup.secret-input.js", () => ({
  resolveSetupSecretInputString,
}));

vi.mock("./setup.completion.js", () => ({
  setupWizardShellCompletion,
}));

import { finalizeSetupWizard } from "./setup.finalize.js";

function createRuntime(): RuntimeEnv {
  return {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
  };
}

function createWebSearchProviderEntry(
  provider: Pick<PluginWebSearchProviderEntry, "id" | "label" | "hint" | "connection">,
): PluginWebSearchProviderEntry {
  return {
    pluginId: `plugin-${provider.id}`,
    createTool: () => null,
    ...provider,
  };
}

function expectFirstOnboardingInstallPlanCallOmitsToken() {
  const [firstArg] = (buildGatewayInstallPlan.mock.calls.at(0) as [Record<string, unknown>] | undefined) ?? [];
  expect(firstArg).toBeDefined();
  expect(firstArg && "token" in firstArg).toBe(false);
}

describe("finalizeSetupWizard", () => {
  beforeEach(() => {
    runTui.mockClear();
    probeGatewayReachable.mockClear();
    setupWizardShellCompletion.mockClear();
    buildGatewayInstallPlan.mockClear();
    gatewayServiceInstall.mockClear();
    gatewayServiceIsLoaded.mockReset();
    gatewayServiceIsLoaded.mockResolvedValue(false);
    gatewayServiceRestart.mockReset();
    gatewayServiceRestart.mockResolvedValue({ outcome: "completed" });
    gatewayServiceUninstall.mockReset();
    resolveGatewayInstallToken.mockClear();
    isSystemdUserServiceAvailable.mockReset();
    isSystemdUserServiceAvailable.mockResolvedValue(true);
    readSystemdUserLingerStatus.mockReset();
    readSystemdUserLingerStatus.mockResolvedValue({ user: "test-user", linger: "yes" });
    resolveSetupSecretInputString.mockReset();
    resolveSetupSecretInputString.mockResolvedValue(undefined);
    connected.clear();
    resolveWebSearchProviderId.mockReset();
    resolveWebSearchProviderId.mockReturnValue("");
    listConfiguredWebSearchProviders.mockReset();
    listConfiguredWebSearchProviders.mockReturnValue([]);
  });

  it("resolves gateway password SecretRef for probe and TUI", async () => {
    const previous = process.env.PLAYER_ONE_GATEWAY_PASSWORD;
    process.env.PLAYER_ONE_GATEWAY_PASSWORD = "resolved-gateway-password"; // pragma: allowlist secret
    resolveSetupSecretInputString.mockResolvedValueOnce("resolved-gateway-password");
    const select = vi.fn(async (params: { message: string }) => {
      if (params.message === "How do you want to hatch your bot?") {
        return "tui";
      }
      return "later";
    });
    const prompter = buildWizardPrompter({
      select: select as never,
      confirm: vi.fn(async () => false),
    });
    const runtime = createRuntime();

    try {
      await finalizeSetupWizard({
        flow: "quickstart",
        opts: {
          acceptRisk: true,
          authChoice: "skip",
          installDaemon: false,
          skipHealth: true,
          skipUi: false,
        },
        baseConfig: {},
        nextConfig: {
          gateway: {
            auth: {
              mode: "password",
              password: {
                source: "env",
                provider: "default",
                id: "PLAYER_ONE_GATEWAY_PASSWORD",
              },
            },
          },
        },
        workspaceDir: "/tmp",
        settings: {
          port: 18789,
          bind: "loopback",
          authMode: "password",
          gatewayToken: undefined,
          tailscaleMode: "off",
          tailscaleResetOnExit: false,
        },
        prompter,
        runtime,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_PASSWORD;
      } else {
        process.env.PLAYER_ONE_GATEWAY_PASSWORD = previous;
      }
    }

    expect(probeGatewayReachable).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "ws://127.0.0.1:18789",
        password: "resolved-gateway-password", // pragma: allowlist secret
      }),
    );
    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "ws://127.0.0.1:18789",
        password: "resolved-gateway-password", // pragma: allowlist secret
      }),
    );
  });

  it("does not persist resolved SecretRef token in daemon install plan", async () => {
    const prompter = buildWizardPrompter({
      select: vi.fn(async () => "later") as never,
      confirm: vi.fn(async () => false),
    });
    const runtime = createRuntime();

    await finalizeSetupWizard({
      flow: "advanced",
      opts: {
        acceptRisk: true,
        authChoice: "skip",
        installDaemon: true,
        skipHealth: true,
        skipUi: true,
      },
      baseConfig: {},
      nextConfig: {
        gateway: {
          auth: {
            mode: "token",
            token: {
              source: "env",
              provider: "default",
              id: "PLAYER_ONE_GATEWAY_TOKEN",
            },
          },
        },
      },
      workspaceDir: "/tmp",
      settings: {
        port: 18789,
        bind: "loopback",
        authMode: "token",
        gatewayToken: "session-token",
        tailscaleMode: "off",
        tailscaleResetOnExit: false,
      },
      prompter,
      runtime,
    });

    expect(resolveGatewayInstallToken).toHaveBeenCalledTimes(1);
    expect(buildGatewayInstallPlan).toHaveBeenCalledTimes(1);
    expectFirstOnboardingInstallPlanCallOmitsToken();
    expect(gatewayServiceInstall).toHaveBeenCalledTimes(1);
  });

  it("stops after a scheduled restart instead of reinstalling the service", async () => {
    const progressUpdate = vi.fn();
    const progressStop = vi.fn();
    gatewayServiceIsLoaded.mockResolvedValue(true);
    gatewayServiceRestart.mockResolvedValueOnce({ outcome: "scheduled" });
    const prompter = buildWizardPrompter({
      select: vi.fn(async (params: { message: string }) => {
        if (params.message === "Gateway service already installed") {
          return "restart";
        }
        return "later";
      }) as never,
      confirm: vi.fn(async () => false),
      progress: vi.fn(() => ({ update: progressUpdate, stop: progressStop })),
    });

    await finalizeSetupWizard({
      flow: "advanced",
      opts: {
        acceptRisk: true,
        authChoice: "skip",
        installDaemon: true,
        skipHealth: true,
        skipUi: true,
      },
      baseConfig: {},
      nextConfig: {},
      workspaceDir: "/tmp",
      settings: {
        port: 18789,
        bind: "loopback",
        authMode: "token",
        gatewayToken: undefined,
        tailscaleMode: "off",
        tailscaleResetOnExit: false,
      },
      prompter,
      runtime: createRuntime(),
    });

    expect(gatewayServiceRestart).toHaveBeenCalledTimes(1);
    expect(gatewayServiceInstall).not.toHaveBeenCalled();
    expect(gatewayServiceUninstall).not.toHaveBeenCalled();
    expect(progressUpdate).toHaveBeenCalledWith("Restarting Gateway service…");
    expect(progressStop).toHaveBeenCalledWith("Gateway service restart scheduled.");
  });

  it("reports selected providers blocked by plugin policy as unavailable", async () => {
    const prompter = buildWizardPrompter({
      select: vi.fn(async () => "later") as never,
      confirm: vi.fn(async () => false),
    });

    await finalizeSetupWizard({
      flow: "advanced",
      opts: {
        acceptRisk: true,
        authChoice: "skip",
        installDaemon: false,
        skipHealth: true,
        skipUi: true,
      },
      baseConfig: {},
      nextConfig: {
        tools: {
          web: {
            search: {
              provider: "firecrawl",
              enabled: true,
            },
          },
        },
      },
      workspaceDir: "/tmp",
      settings: {
        port: 18789,
        bind: "loopback",
        authMode: "token",
        gatewayToken: undefined,
        tailscaleMode: "off",
        tailscaleResetOnExit: false,
      },
      prompter,
      runtime: createRuntime(),
    });

    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("selected but unavailable under the current plugin policy"),
      "Web search",
    );
  });

  const PERPLEXITY = {
    id: "perplexity",
    label: "Perplexity Search",
    hint: "Fast web answers",
    connection: "perplexity",
  } as const;
  const FIRECRAWL = {
    id: "firecrawl",
    label: "Firecrawl Search",
    hint: "Structured results",
    connection: "firecrawl",
  } as const;

  async function finalizeWith(nextConfig: PlayerOneConfig) {
    const prompter = buildWizardPrompter({
      select: vi.fn(async () => "later") as never,
      confirm: vi.fn(async () => false),
    });
    await finalizeSetupWizard({
      flow: "advanced",
      opts: {
        acceptRisk: true,
        authChoice: "skip",
        installDaemon: false,
        skipHealth: true,
        skipUi: true,
      },
      baseConfig: {},
      nextConfig,
      workspaceDir: "/tmp",
      settings: {
        port: 18789,
        bind: "loopback",
        authMode: "token",
        gatewayToken: undefined,
        tailscaleMode: "off",
        tailscaleResetOnExit: false,
      },
      prompter,
      runtime: createRuntime(),
    });
    return (prompter.note as unknown as { mock: { calls: Array<[string, string?]> } }).mock.calls
      .filter(([, title]) => title === "Web search")
      .map(([message]) => message);
  }

  const searchConfig = (provider: string): PlayerOneConfig => ({
    tools: { web: { search: { provider, enabled: true } } },
  });

  it("says a chosen provider that is connected runs on its connection", async () => {
    listConfiguredWebSearchProviders.mockReturnValue([createWebSearchProviderEntry(FIRECRAWL)]);
    connected.add("firecrawl");

    const [note] = await finalizeWith(searchConfig("firecrawl"));

    expect(note).toContain("Web search is enabled, so your agent can look things up online when needed.");
    expect(note).toContain("Firecrawl Search runs on your Firecrawl connection.");
  });

  it("says a chosen provider that is not connected will not search until it is connected on the Accounts page", async () => {
    listConfiguredWebSearchProviders.mockReturnValue([createWebSearchProviderEntry(FIRECRAWL)]);

    const [note] = await finalizeWith(searchConfig("firecrawl"));

    expect(note).toContain("web_search will not work until it can serve");
    expect(note).toContain(
      "Firecrawl is not connected. Connect Firecrawl on the Accounts page (Admin → Accounts & Pools).",
    );
    expect(note).not.toMatch(/API key: |env var|Get your key/);
  });

  it("an environment key changes nothing: a provider that is not connected is still reported as not connected", async () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "fc-env-fixture"); // secret-scan-ok: inert fixture
    listConfiguredWebSearchProviders.mockReturnValue([createWebSearchProviderEntry(FIRECRAWL)]);
    try {
      const [note] = await finalizeWith(searchConfig("firecrawl"));
      expect(note).toContain("Firecrawl is not connected.");
      expect(note).not.toContain("FIRECRAWL_API_KEY");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names the provider auto found from its connection when none is chosen", async () => {
    listConfiguredWebSearchProviders.mockReturnValue([createWebSearchProviderEntry(PERPLEXITY)]);
    connected.add("perplexity");
    resolveWebSearchProviderId.mockReturnValue("perplexity");

    const [note] = await finalizeWith({});

    expect(note).toContain("Web search is available via Perplexity Search (auto-detected).");
    expect(note).toContain("Perplexity Search runs on your Perplexity connection.");
  });

  it("says auto searches on the keyless provider until a search provider is connected", async () => {
    listConfiguredWebSearchProviders.mockReturnValue([
      createWebSearchProviderEntry(PERPLEXITY),
      createWebSearchProviderEntry({ id: "duckduckgo", label: "DuckDuckGo Search", hint: "Free fallback" }),
    ]);
    resolveWebSearchProviderId.mockReturnValue("duckduckgo");

    const [note] = await finalizeWith({});

    expect(note).toContain(
      "Web search will use DuckDuckGo Search, which needs no key, until a search provider is connected.",
    );
    expect(note).toContain("Connect one on the Accounts page (Admin → Accounts & Pools)");
  });

  it("says search was skipped when auto finds nothing that can search", async () => {
    listConfiguredWebSearchProviders.mockReturnValue([createWebSearchProviderEntry(PERPLEXITY)]);
    resolveWebSearchProviderId.mockReturnValue("perplexity");

    const [note] = await finalizeWith({});

    expect(note).toContain("Web search was skipped. You can enable it later:");
  });
});
