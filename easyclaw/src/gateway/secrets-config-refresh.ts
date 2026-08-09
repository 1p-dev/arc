import type { OpenClawConfig } from "../config/config.js";
import type { SecretsRuntimeConfigRefreshHandler } from "../secrets/runtime.js";
import type { GatewayConfigReloader } from "./config-reload.js";

type ApplyChannelSourceConfig = GatewayConfigReloader["applyChannelSourceConfig"];

/**
 * Keep config writes safe while the gateway is still starting.
 *
 * Plugin boot can write config before the channel reloader exists. Secret
 * resolution may activate that source immediately, but channels still start
 * from the earlier startup snapshot. Attaching the reloader flushes that
 * channel delta before later writes can overtake it.
 */
export function createGatewaySecretsConfigRefreshCoordinator(params: {
  activateSourceConfig: (sourceConfig: OpenClawConfig) => Promise<void>;
  getActiveSourceConfig: () => OpenClawConfig | undefined;
}) {
  let applyChannelSourceConfig: ApplyChannelSourceConfig | undefined;
  let earlyRefreshTail: Promise<void> = Promise.resolve();
  let earlyRefreshError: unknown;
  let handoff: Promise<void> | undefined;

  const handleConfigRefresh: SecretsRuntimeConfigRefreshHandler = async (refresh) => {
    const pendingHandoff = handoff;
    if (pendingHandoff) {
      await pendingHandoff;
    }

    const applyChannels = applyChannelSourceConfig;
    const activeSourceConfig = pendingHandoff ? params.getActiveSourceConfig() : undefined;
    const refreshToApply = activeSourceConfig
      ? {
          previousSourceConfig: {
            ...refresh.sourceConfig,
            channels: activeSourceConfig.channels,
          },
          sourceConfig: refresh.sourceConfig,
        }
      : refresh;
    if (applyChannels && (await applyChannels(refreshToApply))) {
      return true;
    }

    const activation = params.activateSourceConfig(refresh.sourceConfig);
    if (!applyChannels) {
      earlyRefreshTail = activation.then(
        () => {
          earlyRefreshError = undefined;
        },
        (error: unknown) => {
          earlyRefreshError = error;
        },
      );
    }
    await activation;
    return true;
  };

  const attachChannelReloader = async (attachParams: {
    applyChannelSourceConfig: ApplyChannelSourceConfig;
    channelStartupSourceConfig: OpenClawConfig;
  }): Promise<void> => {
    applyChannelSourceConfig = attachParams.applyChannelSourceConfig;
    const ready = (async () => {
      await earlyRefreshTail;
      if (earlyRefreshError) {
        throw earlyRefreshError;
      }

      const sourceConfig =
        params.getActiveSourceConfig() ?? attachParams.channelStartupSourceConfig;
      const previousSourceConfig = { ...sourceConfig };
      if (attachParams.channelStartupSourceConfig.channels === undefined) {
        delete previousSourceConfig.channels;
      } else {
        previousSourceConfig.channels = attachParams.channelStartupSourceConfig.channels;
      }
      await attachParams.applyChannelSourceConfig({ previousSourceConfig, sourceConfig });
    })();
    handoff = ready;
    try {
      await ready;
    } finally {
      if (handoff === ready) {
        handoff = undefined;
      }
    }
  };

  return { handleConfigRefresh, attachChannelReloader };
}
