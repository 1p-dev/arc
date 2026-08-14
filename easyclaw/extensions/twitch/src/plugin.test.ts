import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectStopPendingUntilAbort,
  startAccountAndTrackLifecycle,
  waitForStartedMocks,
} from "../../../test/helpers/extensions/start-account-lifecycle.js";
import type { OpenClawConfig } from "../api.js";

const hoisted = vi.hoisted(() => ({
  monitorTwitchProvider: vi.fn(),
}));

vi.mock("./monitor.js", async () => {
  const actual = await vi.importActual<typeof import("./monitor.js")>("./monitor.js");
  return {
    ...actual,
    monitorTwitchProvider: hoisted.monitorTwitchProvider,
  };
});

import { twitchPlugin } from "./plugin.js";

describe("twitchPlugin pairing", () => {
  it("normalizes trimmed twitch user prefixes in allow entries", () => {
    expect(twitchPlugin.pairing?.normalizeAllowEntry?.("  twitch:user:123456  ")).toBe("123456");
    expect(twitchPlugin.pairing?.normalizeAllowEntry?.("  user789012  ")).toBe("789012");
  });
});

describe("twitchPlugin.status.buildAccountSnapshot", () => {
  it("uses the resolved account ID for multi-account configs", async () => {
    const secondary = {
      channel: "secondary-channel",
      username: "secondary",
      accessToken: "oauth:secondary-token",
      clientId: "secondary-client",
      enabled: true,
    };

    const cfg = {
      channels: {
        twitch: {
          accounts: {
            default: {
              channel: "default-channel",
              username: "default",
              accessToken: "oauth:default-token",
              clientId: "default-client",
              enabled: true,
            },
            secondary,
          },
        },
      },
    } as OpenClawConfig;

    const snapshot = await twitchPlugin.status?.buildAccountSnapshot?.({
      account: secondary,
      cfg,
    });

    expect(snapshot?.accountId).toBe("secondary");
  });
});

describe("twitchPlugin.config configured state", () => {
  it("uses a configured named account when no default account exists", async () => {
    const cfg = {
      channels: {
        twitch: {
          accounts: {
            secondary: {
              channel: "secondary-channel",
              username: "secondary",
              accessToken: "oauth:secondary-token",
              clientId: "secondary-client",
            },
          },
        },
      },
    } as OpenClawConfig;
    const account = twitchPlugin.config.resolveAccount(cfg, "secondary");

    await expect(Promise.resolve(twitchPlugin.config.isConfigured?.(account, cfg))).resolves.toBe(
      true,
    );
    expect(twitchPlugin.config.describeAccount?.(account, cfg)?.configured).toBe(true);
  });

  it("does not inherit the default account's configured state for a named account", async () => {
    const cfg = {
      channels: {
        twitch: {
          username: "default",
          accessToken: "oauth:default-token",
          clientId: "default-client",
          channel: "default-channel",
          accounts: {
            secondary: {
              channel: "secondary-channel",
              username: "secondary",
              accessToken: "",
              clientId: "secondary-client",
            },
          },
        },
      },
    } as OpenClawConfig;
    const account = twitchPlugin.config.resolveAccount(cfg, "secondary");

    await expect(Promise.resolve(twitchPlugin.config.isConfigured?.(account, cfg))).resolves.toBe(
      false,
    );
    expect(twitchPlugin.config.describeAccount?.(account, cfg)?.configured).toBe(false);
  });
});

describe("twitchPlugin gateway.startAccount", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps startAccount pending until abort, then stops the monitor", async () => {
    const stop = vi.fn();
    hoisted.monitorTwitchProvider.mockResolvedValue({ stop });

    const { abort, task, isSettled } = startAccountAndTrackLifecycle({
      startAccount: twitchPlugin.gateway!.startAccount!,
      account: {
        accountId: "default",
        channel: "example-channel",
        username: "example-user",
        accessToken: "oauth:example-token",
        clientId: "example-client",
      },
    });

    await expectStopPendingUntilAbort({
      waitForStarted: waitForStartedMocks(hoisted.monitorTwitchProvider),
      isSettled,
      abort,
      task,
      stop,
    });
  });
});
