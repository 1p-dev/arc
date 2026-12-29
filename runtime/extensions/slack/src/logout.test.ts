import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../../src/plugins/runtime/types.js";
import { slackPlugin } from "./channel.js";
import { setSlackRuntime } from "./runtime.js";

describe("disconnecting a Slack account", () => {
  const writeConfigFile = vi.fn(async () => undefined);
  const saved = { bot: process.env.SLACK_BOT_TOKEN, app: process.env.SLACK_APP_TOKEN };
  const logout = async (cfg: Record<string, unknown>, accountId = "default") =>
    await slackPlugin.gateway!.logoutAccount!({ cfg, accountId, account: {}, runtime: {} } as never);

  beforeEach(() => {
    writeConfigFile.mockClear();
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_APP_TOKEN;
    setSlackRuntime({ config: { writeConfigFile } } as unknown as PluginRuntime);
  });
  afterEach(() => {
    if (saved.bot !== undefined) process.env.SLACK_BOT_TOKEN = saved.bot;
    if (saved.app !== undefined) process.env.SLACK_APP_TOKEN = saved.app;
  });

  it("takes the tokens out of the config and keeps its other settings", async () => {
    const cfg = {
      channels: {
        slack: { botToken: "xoxb-a", appToken: "xapp-a", dmPolicy: "pairing" }, // secret-scan-ok: a test fixture
      },
    };
    await expect(logout(cfg)).resolves.toMatchObject({ cleared: true, loggedOut: true, envToken: false });
    expect(writeConfigFile).toHaveBeenCalledWith(
      { channels: { slack: { dmPolicy: "pairing" } } },
      { writerLabel: "extension/slack.logout" },
    );
  });

  it("clears one account and leaves the others", async () => {
    const cfg = {
      channels: {
        slack: {
          accounts: {
            work: { botToken: "xoxb-w", appToken: "xapp-w" }, // secret-scan-ok: a test fixture
            home: { botToken: "xoxb-h", appToken: "xapp-h" }, // secret-scan-ok: a test fixture
          },
        },
      },
    };
    await expect(logout(cfg, "work")).resolves.toMatchObject({ cleared: true, loggedOut: true });
    const written = writeConfigFile.mock.calls[0]?.[0 as never] as any;
    expect(written.channels.slack.accounts.home).toEqual(cfg.channels.slack.accounts.home);
    expect(written.channels.slack.accounts.work?.botToken).toBeUndefined();
  });

  it("says when a token in the environment keeps it connected", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-env"; // secret-scan-ok: a test fixture
    process.env.SLACK_APP_TOKEN = "xapp-env"; // secret-scan-ok: a test fixture
    await expect(logout({ channels: { slack: {} } })).resolves.toMatchObject({ envToken: true, loggedOut: false });
    expect(writeConfigFile).not.toHaveBeenCalled();
  });
});
