import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const listPotentialConfiguredChannelIds = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistry = vi.hoisted(() => vi.fn());

vi.mock("../channels/config-presence.js", () => ({
  listPotentialConfiguredChannelIds,
}));

vi.mock("./manifest-registry.js", () => ({
  loadPluginManifestRegistry,
}));

import { resolveChannelPluginGates, resolveGatewayStartupPluginIds } from "./channel-plugin-ids.js";

describe("resolveGatewayStartupPluginIds", () => {
  beforeEach(() => {
    listPotentialConfiguredChannelIds.mockReset().mockReturnValue(["discord"]);
    loadPluginManifestRegistry.mockReset().mockReturnValue({
      plugins: [
        {
          id: "discord",
          channels: ["discord"],
          origin: "bundled",
          enabledByDefault: undefined,
        },
        {
          id: "amazon-bedrock",
          channels: [],
          origin: "bundled",
          enabledByDefault: true,
        },
        {
          id: "diagnostics-otel",
          channels: [],
          origin: "bundled",
          enabledByDefault: undefined,
        },
        {
          id: "custom-sidecar",
          channels: [],
          origin: "global",
          enabledByDefault: undefined,
        },
        {
          id: "email",
          channels: ["email"],
          origin: "global",
          enabledByDefault: undefined,
        },
      ],
      diagnostics: [],
    });
  });

  it("includes configured channels, enabled external channels, explicit bundled sidecars, and enabled non-bundled sidecars", () => {
    const config = {
      plugins: {
        entries: {
          "diagnostics-otel": { enabled: true },
        },
      },
    } as PlayerOneConfig;

    expect(
      resolveGatewayStartupPluginIds({
        config,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["discord", "diagnostics-otel", "custom-sidecar", "email"]);
  });

  it("does not pull default-on bundled non-channel plugins into startup", () => {
    const config = {} as PlayerOneConfig;

    expect(
      resolveGatewayStartupPluginIds({
        config,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["discord", "custom-sidecar", "email"]);
  });

  it("does not load an explicitly disabled external channel", () => {
    const config = {
      plugins: {
        entries: {
          email: { enabled: false },
        },
      },
    } as PlayerOneConfig;

    expect(
      resolveGatewayStartupPluginIds({
        config,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["discord", "custom-sidecar"]);
  });
});

describe("resolveGatewayStartupPluginIds with an operator extension", () => {
  beforeEach(() => {
    listPotentialConfiguredChannelIds.mockReset().mockReturnValue([]);
    loadPluginManifestRegistry.mockReset().mockReturnValue({
      plugins: [
        { id: "player-one-cloud", channels: [], origin: "config", operatorExtension: true },
        { id: "custom-sidecar", channels: [], origin: "global" },
        { id: "allowed-sidecar", channels: [], origin: "global" },
        { id: "diagnostics-otel", channels: [], origin: "bundled" },
      ],
      diagnostics: [],
    });
  });

  it("keeps an operator extension in the startup scope when a non-empty allow list does not name it", () => {
    // Hosted containers write a non-empty `plugins.allow` (container bootstrap) that names no operator extension.
    const config = { plugins: { allow: ["allowed-sidecar"] } } as PlayerOneConfig;

    expect(resolveGatewayStartupPluginIds({ config, workspaceDir: "/tmp", env: process.env })).toEqual([
      "player-one-cloud",
      "allowed-sidecar",
    ]);
  });

  it("keeps an operator extension in scope whatever the tenant's plugin settings say", () => {
    for (const plugins of [
      { deny: ["player-one-cloud"] },
      { entries: { "player-one-cloud": { enabled: false } } },
      { enabled: false },
    ]) {
      const config = { plugins } as PlayerOneConfig;
      expect(resolveGatewayStartupPluginIds({ config, workspaceDir: "/tmp", env: process.env })).toContain(
        "player-one-cloud",
      );
    }
  });

  it("still applies the allow list to every ordinary plugin", () => {
    const config = { plugins: { allow: ["allowed-sidecar"] } } as PlayerOneConfig;
    const ids = resolveGatewayStartupPluginIds({ config, workspaceDir: "/tmp", env: process.env });

    expect(ids).not.toContain("custom-sidecar");
    expect(ids).not.toContain("diagnostics-otel");
    // With no allow list, the ordinary non-bundled sidecars load as before and the bundled one stays lazy.
    expect(resolveGatewayStartupPluginIds({ config: {} as PlayerOneConfig, workspaceDir: "/tmp", env: process.env })).toEqual([
      "player-one-cloud",
      "custom-sidecar",
      "allowed-sidecar",
    ]);
  });
});

describe("resolveGatewayStartupPluginIds with a bundled email channel", () => {
  // Side chunk R3 moves the email channel from an image-owned load path (origin
  // config) into dist/extensions (origin bundled). Its channel id is not one of
  // the built-in chat channels, so it has no static setup catalogue entry: the
  // Communications page lists it, and channels.email hot-reloads, only while
  // the plugin is registered. These rows pin what a tenant sees at boot.
  const allowListedConfig = {
    plugins: {
      allow: ["player-one-models", "email", "team-orchestration"],
      entries: { email: { enabled: true } },
    },
  } as PlayerOneConfig;

  function bundledEmailRegistry(extra: Record<string, unknown> = {}) {
    return {
      plugins: [
        {
          id: "email",
          channels: ["email"],
          origin: "bundled",
          enabledByDefault: undefined,
          ...extra,
        },
        {
          id: "matrix",
          channels: ["matrix"],
          origin: "bundled",
          enabledByDefault: undefined,
        },
      ],
      diagnostics: [],
    };
  }

  beforeEach(() => {
    listPotentialConfiguredChannelIds.mockReset().mockReturnValue([]);
    loadPluginManifestRegistry.mockReset().mockReturnValue(bundledEmailRegistry());
  });

  it("registers the bundled email channel at startup when it is configured", () => {
    listPotentialConfiguredChannelIds.mockReturnValue(["email"]);

    expect(
      resolveGatewayStartupPluginIds({
        config: allowListedConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["email"]);
  });

  it("registers a bundled channel that declares registerChannelBeforeConfigured when it is enabled and has no account", () => {
    // `email` is not a built-in chat channel, so it has no static setup
    // catalogue entry: the registration is what lists it on the Communications
    // page before the first account exists and gives channels.email its
    // hot-reload rule. The manifest opts in; nothing else changes.
    loadPluginManifestRegistry.mockReturnValue(bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }));

    expect(
      resolveGatewayStartupPluginIds({
        config: allowListedConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["email"]);
  });

  it("registers the flagged bundled channel from its manifest default alone, with no allowlist and no entry", () => {
    loadPluginManifestRegistry.mockReturnValue(
      bundledEmailRegistry({
        startupRegisterChannelBeforeConfigured: true,
        enabledByDefault: true,
      }),
    );

    expect(
      resolveGatewayStartupPluginIds({
        config: {} as PlayerOneConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["email"]);
  });

  it("keeps a bundled non-built-in channel lazy until configured when its manifest says nothing", () => {
    // Every other bundled channel (matrix here) keeps the built-in rule: no
    // flag, no registration until an account is configured.
    expect(
      resolveGatewayStartupPluginIds({
        config: {
          plugins: { allow: ["player-one-models", "email", "matrix", "team-orchestration"] },
        } as PlayerOneConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });

  it("does not register a bundled email channel that the operator disabled", () => {
    listPotentialConfiguredChannelIds.mockReturnValue([]);
    loadPluginManifestRegistry.mockReturnValue(bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }));

    expect(
      resolveGatewayStartupPluginIds({
        config: {
          plugins: {
            allow: ["player-one-models", "email", "team-orchestration"],
            entries: { email: { enabled: false } },
          },
        } as PlayerOneConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });

  it("does not register a bundled email channel that a denylist blocks", () => {
    loadPluginManifestRegistry.mockReturnValue(bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }));

    expect(
      resolveGatewayStartupPluginIds({
        config: {
          plugins: { deny: ["email"], entries: { email: { enabled: true } } },
        } as PlayerOneConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });
});

/**
 * #760, live on mai: the gateway loads only the plugins in its startup scope,
 * so a built-in channel nobody has set up, kept out by the allowlist, leaves no
 * record in the active registry. The card then read as an ordinary "not set up"
 * one although its Set up could never work -- the reported Telegram case.
 * These gates are read from the manifest registry with the same enable rule.
 */
describe("resolveChannelPluginGates", () => {
  const plugin = (id: string, origin: string, extra: Record<string, unknown> = {}) => ({
    id,
    channels: [id],
    origin,
    enabledByDefault: undefined,
    ...extra,
  });
  const gates = (config: PlayerOneConfig) =>
    Object.fromEntries(resolveChannelPluginGates({ config, workspaceDir: "/tmp", env: process.env }));

  beforeEach(() => {
    loadPluginManifestRegistry.mockReset();
  });

  it("names the allowlist, and the channel flag that lifts it, for a bundled channel nobody set up", () => {
    loadPluginManifestRegistry.mockReturnValue({
      plugins: [
        plugin("telegram", "bundled"),
        plugin("discord", "bundled"),
        plugin("player-one-models", "bundled", { channels: [] }),
      ],
      diagnostics: [],
    });

    expect(gates({ plugins: { allow: ["player-one-models", "discord"] } } as PlayerOneConfig)).toEqual({
      telegram: { code: "not_in_allowlist", enablePatch: { channels: { telegram: { enabled: true } } } },
    });
  });

  it("gives a gate setup cannot lift no patch", () => {
    loadPluginManifestRegistry.mockReturnValue({
      plugins: [
        plugin("telegram", "bundled"),
        plugin("signal", "bundled"),
        plugin("slack", "bundled"),
        plugin("mychat", "global"),
      ],
      diagnostics: [],
    });

    expect(
      gates({
        plugins: { allow: ["slack"], deny: ["telegram"], entries: { signal: { enabled: false } } },
      } as PlayerOneConfig),
    ).toEqual({
      telegram: { code: "denylist" },
      signal: { code: "disabled_in_config" },
      mychat: { code: "not_in_allowlist" },
    });
    expect(gates({ plugins: { enabled: false } } as PlayerOneConfig)).toEqual({
      telegram: { code: "plugins_disabled" },
      signal: { code: "plugins_disabled" },
      slack: { code: "plugins_disabled" },
      mychat: { code: "plugins_disabled" },
    });
  });

  it("reports no gate once the channel flag lets the plugin in, or when setup alone switches it on", () => {
    loadPluginManifestRegistry.mockReturnValue({
      plugins: [plugin("telegram", "bundled"), plugin("irc", "bundled")],
      diagnostics: [],
    });

    // Allowlisted out, but channels.telegram.enabled lets the bundled plugin through.
    expect(
      gates({ plugins: { allow: ["slack"] }, channels: { telegram: { enabled: true } } } as PlayerOneConfig),
    ).toEqual({
      irc: { code: "not_in_allowlist", enablePatch: { channels: { irc: { enabled: true } } } },
    });
    // No allowlist: bundled channels are disabled by default until configured, which is no gate.
    expect(gates({} as PlayerOneConfig)).toEqual({});
  });

  it("offers the patch only when it lifts every copy of the channel's plugin", () => {
    // mai's WhatsApp: a config-origin copy beside the bundled one. The channel
    // flag lets the bundled copy through, but the config copy takes precedence
    // and stays out, so the card must not promise that setup switches it on.
    loadPluginManifestRegistry.mockReturnValue({
      plugins: [plugin("whatsapp", "bundled"), plugin("whatsapp", "config")],
      diagnostics: [],
    });

    expect(gates({ plugins: { allow: ["slack"] } } as PlayerOneConfig)).toEqual({
      whatsapp: { code: "not_in_allowlist" },
    });
  });

  it("reports no gate while any copy of the channel's plugin would load", () => {
    // The channel flag lets the bundled copy through; a global copy stays out.
    loadPluginManifestRegistry.mockReturnValue({
      plugins: [plugin("telegram", "bundled"), plugin("telegram", "global")],
      diagnostics: [],
    });

    expect(
      gates({ plugins: { allow: ["slack"] }, channels: { telegram: { enabled: true } } } as PlayerOneConfig),
    ).toEqual({});
  });
});
