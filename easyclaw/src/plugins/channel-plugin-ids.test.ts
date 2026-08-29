import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";

const listPotentialConfiguredChannelIds = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistry = vi.hoisted(() => vi.fn());

vi.mock("../channels/config-presence.js", () => ({
  listPotentialConfiguredChannelIds,
}));

vi.mock("./manifest-registry.js", () => ({
  loadPluginManifestRegistry,
}));

import { resolveGatewayStartupPluginIds } from "./channel-plugin-ids.js";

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
    } as OpenClawConfig;

    expect(
      resolveGatewayStartupPluginIds({
        config,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["discord", "diagnostics-otel", "custom-sidecar", "email"]);
  });

  it("does not pull default-on bundled non-channel plugins into startup", () => {
    const config = {} as OpenClawConfig;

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
    } as OpenClawConfig;

    expect(
      resolveGatewayStartupPluginIds({
        config,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual(["discord", "custom-sidecar"]);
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
      allow: ["easy-models", "email", "team-orchestration"],
      entries: { email: { enabled: true } },
    },
  } as OpenClawConfig;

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
    loadPluginManifestRegistry.mockReturnValue(
      bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }),
    );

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
        config: {} as OpenClawConfig,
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
          plugins: { allow: ["easy-models", "email", "matrix", "team-orchestration"] },
        } as OpenClawConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });

  it("does not register a bundled email channel that the operator disabled", () => {
    listPotentialConfiguredChannelIds.mockReturnValue([]);
    loadPluginManifestRegistry.mockReturnValue(
      bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }),
    );

    expect(
      resolveGatewayStartupPluginIds({
        config: {
          plugins: {
            allow: ["easy-models", "email", "team-orchestration"],
            entries: { email: { enabled: false } },
          },
        } as OpenClawConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });

  it("does not register a bundled email channel that a denylist blocks", () => {
    loadPluginManifestRegistry.mockReturnValue(
      bundledEmailRegistry({ startupRegisterChannelBeforeConfigured: true }),
    );

    expect(
      resolveGatewayStartupPluginIds({
        config: {
          plugins: { deny: ["email"], entries: { email: { enabled: true } } },
        } as OpenClawConfig,
        workspaceDir: "/tmp",
        env: process.env,
      }),
    ).toEqual([]);
  });
});
