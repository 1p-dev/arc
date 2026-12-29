import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../../src/plugins/runtime/types.js";
import { discordPlugin } from "./channel.js";
import { setDiscordRuntime } from "./runtime.js";

describe("disconnecting a Discord account", () => {
  const writeConfigFile = vi.fn(async () => undefined);
  const saved = process.env.DISCORD_BOT_TOKEN;
  const logout = async (cfg: Record<string, unknown>, accountId = "default") =>
    await discordPlugin.gateway!.logoutAccount!({ cfg, accountId, account: {}, runtime: {} } as never);

  beforeEach(() => {
    writeConfigFile.mockClear();
    delete process.env.DISCORD_BOT_TOKEN;
    setDiscordRuntime({ config: { writeConfigFile } } as unknown as PluginRuntime);
  });
  afterEach(() => {
    if (saved !== undefined) process.env.DISCORD_BOT_TOKEN = saved;
  });

  it("takes the token out of the config and keeps its other settings", async () => {
    const cfg = { channels: { discord: { token: "abc", dmPolicy: "pairing" } } }; // secret-scan-ok: a test fixture
    await expect(logout(cfg)).resolves.toMatchObject({ cleared: true, loggedOut: true, envToken: false });
    expect(writeConfigFile).toHaveBeenCalledWith(
      { channels: { discord: { dmPolicy: "pairing" } } },
      { writerLabel: "extension/discord.logout" },
    );
  });

  it("says when a token in the environment keeps it connected", async () => {
    process.env.DISCORD_BOT_TOKEN = "env-token"; // secret-scan-ok: a test fixture
    await expect(logout({ channels: { discord: {} } })).resolves.toMatchObject({ envToken: true, loggedOut: false });
    expect(writeConfigFile).not.toHaveBeenCalled();
  });
});
