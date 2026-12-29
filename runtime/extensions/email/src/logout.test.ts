import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { emailChannelPlugin as emailPlugin } from "./channel.js";
import { setEmailRuntime } from "./runtime.js";

describe("disconnecting an inbox", () => {
  const writeConfigFile = vi.fn(async () => undefined);
  const logout = async (cfg: Record<string, unknown>, accountId: string) =>
    await emailPlugin.gateway!.logoutAccount!({ cfg, accountId, account: {}, runtime: {} } as never);

  beforeEach(() => {
    writeConfigFile.mockClear();
    setEmailRuntime({ config: { writeConfigFile } } as unknown as PluginRuntime);
  });

  it("removes that inbox, and only that one", async () => {
    const cfg = { channels: { email: { defaultAccount: "work", accounts: { work: { a: 1 }, home: { b: 2 } } } } };
    await expect(logout(cfg, "work")).resolves.toEqual({ cleared: true, loggedOut: true });
    expect(writeConfigFile).toHaveBeenCalledWith(
      { channels: { email: { accounts: { home: { b: 2 } } } } },
      { writerLabel: "extension/email.logout" },
    );
  });

  it("changes nothing for an inbox it does not have", async () => {
    await expect(logout({ channels: { email: { accounts: {} } } }, "gone")).resolves.toEqual({
      cleared: false,
      loggedOut: true,
    });
    expect(writeConfigFile).not.toHaveBeenCalled();
  });
});
