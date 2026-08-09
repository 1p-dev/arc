import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createGatewaySecretsConfigRefreshCoordinator } from "./secrets-config-refresh.js";

describe("createGatewaySecretsConfigRefreshCoordinator", () => {
  it("flushes an early channel write before later writes use the attached reloader", async () => {
    const channelStartupSourceConfig: OpenClawConfig = {
      gateway: { reload: { debounceMs: 0 } },
      channels: {},
      models: { mode: "merge" },
    };
    const earlySourceConfig: OpenClawConfig = {
      gateway: { reload: { debounceMs: 0 } },
      channels: { slack: { enabled: true } },
      models: { mode: "replace" },
    };
    const laterSourceConfig: OpenClawConfig = {
      ...earlySourceConfig,
      channels: { slack: { enabled: false } },
    };
    let releaseActivation!: () => void;
    const activationHeld = new Promise<void>((resolve) => {
      releaseActivation = resolve;
    });
    const activateSourceConfig = vi.fn().mockReturnValueOnce(activationHeld);
    let activeSourceConfig = channelStartupSourceConfig;
    const coordinator = createGatewaySecretsConfigRefreshCoordinator({
      activateSourceConfig,
      getActiveSourceConfig: () => activeSourceConfig,
    });

    const earlyRefresh = coordinator.handleConfigRefresh({
      previousSourceConfig: channelStartupSourceConfig,
      sourceConfig: earlySourceConfig,
    });
    const applyChannelSourceConfig = vi.fn().mockImplementation(async (refresh) => {
      if (refresh.previousSourceConfig.models?.mode !== refresh.sourceConfig.models?.mode) {
        return false;
      }
      activeSourceConfig = refresh.sourceConfig;
      return true;
    });
    const attach = coordinator.attachChannelReloader({
      applyChannelSourceConfig,
      channelStartupSourceConfig,
    });
    const laterRefresh = coordinator.handleConfigRefresh({
      previousSourceConfig: channelStartupSourceConfig,
      sourceConfig: laterSourceConfig,
    });

    await Promise.resolve();
    expect(applyChannelSourceConfig).not.toHaveBeenCalled();

    activeSourceConfig = earlySourceConfig;
    releaseActivation();
    await Promise.all([earlyRefresh, attach, laterRefresh]);

    expect(applyChannelSourceConfig).toHaveBeenCalledTimes(2);
    expect(applyChannelSourceConfig.mock.calls[0]?.[0]).toEqual({
      previousSourceConfig: {
        ...earlySourceConfig,
        channels: channelStartupSourceConfig.channels,
      },
      sourceConfig: earlySourceConfig,
    });
    expect(applyChannelSourceConfig.mock.calls[1]?.[0]).toEqual({
      previousSourceConfig: {
        ...laterSourceConfig,
        channels: earlySourceConfig.channels,
      },
      sourceConfig: laterSourceConfig,
    });
  });

  it("keeps generic secret activation for writes the channel reloader declines", async () => {
    const sourceConfig: OpenClawConfig = { models: { mode: "replace" } };
    const activateSourceConfig = vi.fn().mockResolvedValue(undefined);
    const applyChannelSourceConfig = vi.fn().mockResolvedValue(false);
    const coordinator = createGatewaySecretsConfigRefreshCoordinator({
      activateSourceConfig,
      getActiveSourceConfig: () => undefined,
    });
    await coordinator.attachChannelReloader({
      applyChannelSourceConfig,
      channelStartupSourceConfig: {},
    });

    await expect(
      coordinator.handleConfigRefresh({ previousSourceConfig: {}, sourceConfig }),
    ).resolves.toBe(true);
    expect(activateSourceConfig).toHaveBeenCalledWith(sourceConfig);
  });

  it("does not complete the handoff after an early activation failure", async () => {
    const error = new Error("early activation failed");
    const activateSourceConfig = vi.fn().mockRejectedValue(error);
    const applyChannelSourceConfig = vi.fn().mockResolvedValue(true);
    const coordinator = createGatewaySecretsConfigRefreshCoordinator({
      activateSourceConfig,
      getActiveSourceConfig: () => undefined,
    });

    await expect(
      coordinator.handleConfigRefresh({ previousSourceConfig: {}, sourceConfig: { channels: {} } }),
    ).rejects.toThrow(error);
    await expect(
      coordinator.attachChannelReloader({
        applyChannelSourceConfig,
        channelStartupSourceConfig: {},
      }),
    ).rejects.toThrow(error);
    expect(applyChannelSourceConfig).not.toHaveBeenCalled();
  });
});
