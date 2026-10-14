import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveSentryVisibility } from "./sentry-visibility.js";

describe("resolveSentryVisibility", () => {
  function createChannelDefaultsHeartbeatConfig(sentry: {
    showOk?: boolean;
    showAlerts?: boolean;
    useIndicator?: boolean;
  }): PlayerOneConfig {
    return {
      channels: {
        defaults: {
          sentry,
        },
      },
    } as PlayerOneConfig;
  }

  function createTelegramAccountHeartbeatConfig(): PlayerOneConfig {
    return {
      channels: {
        telegram: {
          sentry: {
            showOk: true,
          },
          accounts: {
            primary: {
              sentry: {
                showOk: false,
              },
            },
          },
        },
      },
    } as PlayerOneConfig;
  }

  it("returns default values when no config is provided", () => {
    const cfg = {} as PlayerOneConfig;
    const result = resolveSentryVisibility({ cfg, channel: "telegram" });

    expect(result).toEqual({
      showOk: false,
      showAlerts: true,
      useIndicator: true,
    });
  });

  it("uses channel defaults when provided", () => {
    const cfg = createChannelDefaultsHeartbeatConfig({
      showOk: true,
      showAlerts: false,
      useIndicator: false,
    });

    const result = resolveSentryVisibility({ cfg, channel: "telegram" });

    expect(result).toEqual({
      showOk: true,
      showAlerts: false,
      useIndicator: false,
    });
  });

  it("per-channel config overrides channel defaults", () => {
    const cfg = {
      channels: {
        defaults: {
          sentry: {
            showOk: false,
            showAlerts: true,
            useIndicator: true,
          },
        },
        telegram: {
          sentry: {
            showOk: true,
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({ cfg, channel: "telegram" });

    expect(result).toEqual({
      showOk: true,
      showAlerts: true,
      useIndicator: true,
    });
  });

  it("per-account config overrides per-channel config", () => {
    const cfg = {
      channels: {
        defaults: {
          sentry: {
            showOk: false,
            showAlerts: true,
            useIndicator: true,
          },
        },
        telegram: {
          sentry: {
            showOk: false,
            showAlerts: false,
          },
          accounts: {
            primary: {
              sentry: {
                showOk: true,
                showAlerts: true,
              },
            },
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({
      cfg,
      channel: "telegram",
      accountId: "primary",
    });

    expect(result).toEqual({
      showOk: true,
      showAlerts: true,
      useIndicator: true,
    });
  });

  it("falls through to defaults when account has no sentry config", () => {
    const cfg = {
      channels: {
        defaults: {
          sentry: {
            showOk: false,
          },
        },
        telegram: {
          sentry: {
            showAlerts: false,
          },
          accounts: {
            primary: {},
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({
      cfg,
      channel: "telegram",
      accountId: "primary",
    });

    expect(result).toEqual({
      showOk: false,
      showAlerts: false,
      useIndicator: true,
    });
  });

  it("handles missing accountId gracefully", () => {
    const cfg = createTelegramAccountHeartbeatConfig();
    const result = resolveSentryVisibility({ cfg, channel: "telegram" });

    expect(result.showOk).toBe(true);
  });

  it("handles non-existent account gracefully", () => {
    const cfg = createTelegramAccountHeartbeatConfig();
    const result = resolveSentryVisibility({
      cfg,
      channel: "telegram",
      accountId: "nonexistent",
    });

    expect(result.showOk).toBe(true);
  });

  it("works with whatsapp channel", () => {
    const cfg = {
      channels: {
        whatsapp: {
          sentry: {
            showOk: true,
            showAlerts: false,
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({ cfg, channel: "whatsapp" });

    expect(result).toEqual({
      showOk: true,
      showAlerts: false,
      useIndicator: true,
    });
  });

  it("works with discord channel", () => {
    const cfg = {
      channels: {
        discord: {
          sentry: {
            useIndicator: false,
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({ cfg, channel: "discord" });

    expect(result).toEqual({
      showOk: false,
      showAlerts: true,
      useIndicator: false,
    });
  });

  it("works with slack channel", () => {
    const cfg = {
      channels: {
        slack: {
          sentry: {
            showOk: true,
            showAlerts: true,
            useIndicator: true,
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({ cfg, channel: "slack" });

    expect(result).toEqual({
      showOk: true,
      showAlerts: true,
      useIndicator: true,
    });
  });

  it("webchat uses channel defaults only (no per-channel config)", () => {
    const cfg = createChannelDefaultsHeartbeatConfig({
      showOk: true,
      showAlerts: false,
      useIndicator: false,
    });

    const result = resolveSentryVisibility({ cfg, channel: "webchat" });

    expect(result).toEqual({
      showOk: true,
      showAlerts: false,
      useIndicator: false,
    });
  });

  it("webchat returns defaults when no channel defaults configured", () => {
    const cfg = {} as PlayerOneConfig;

    const result = resolveSentryVisibility({ cfg, channel: "webchat" });

    expect(result).toEqual({
      showOk: false,
      showAlerts: true,
      useIndicator: true,
    });
  });

  it("webchat ignores accountId (only uses defaults)", () => {
    const cfg = {
      channels: {
        defaults: {
          sentry: {
            showOk: true,
          },
        },
      },
    } as PlayerOneConfig;

    const result = resolveSentryVisibility({
      cfg,
      channel: "webchat",
      accountId: "some-account",
    });

    expect(result.showOk).toBe(true);
  });
});
