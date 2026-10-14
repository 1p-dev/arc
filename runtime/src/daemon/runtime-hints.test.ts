import { describe, expect, it } from "vitest";
import { buildPlatformRuntimeLogHints, buildPlatformServiceStartHints } from "./runtime-hints.js";

describe("buildPlatformRuntimeLogHints", () => {
  it("renders launchd log hints on darwin", () => {
    expect(
      buildPlatformRuntimeLogHints({
        platform: "darwin",
        env: {
          PLAYER_ONE_STATE_DIR: "/tmp/player-one-state",
          PLAYER_ONE_LOG_PREFIX: "gateway",
        },
        systemdServiceName: "player-one-gateway",
        windowsTaskName: "Player One Gateway",
      }),
    ).toEqual([
      "Launchd stdout (if installed): /tmp/player-one-state/logs/gateway.log",
      "Launchd stderr (if installed): /tmp/player-one-state/logs/gateway.err.log",
    ]);
  });

  it("renders systemd and windows hints by platform", () => {
    expect(
      buildPlatformRuntimeLogHints({
        platform: "linux",
        systemdServiceName: "player-one-gateway",
        windowsTaskName: "Player One Gateway",
      }),
    ).toEqual(["Logs: journalctl --user -u player-one-gateway.service -n 200 --no-pager"]);
    expect(
      buildPlatformRuntimeLogHints({
        platform: "win32",
        systemdServiceName: "player-one-gateway",
        windowsTaskName: "Player One Gateway",
      }),
    ).toEqual(['Logs: schtasks /Query /TN "Player One Gateway" /V /FO LIST']);
  });
});

describe("buildPlatformServiceStartHints", () => {
  it("builds platform-specific service start hints", () => {
    expect(
      buildPlatformServiceStartHints({
        platform: "darwin",
        installCommand: "1p gateway install",
        startCommand: "1p gateway",
        launchAgentPlistPath: "~/Library/LaunchAgents/com.player-one.gateway.plist",
        systemdServiceName: "player-one-gateway",
        windowsTaskName: "Player One Gateway",
      }),
    ).toEqual([
      "1p gateway install",
      "1p gateway",
      "launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.player-one.gateway.plist",
    ]);
    expect(
      buildPlatformServiceStartHints({
        platform: "linux",
        installCommand: "1p gateway install",
        startCommand: "1p gateway",
        launchAgentPlistPath: "~/Library/LaunchAgents/com.player-one.gateway.plist",
        systemdServiceName: "player-one-gateway",
        windowsTaskName: "Player One Gateway",
      }),
    ).toEqual(["1p gateway install", "1p gateway", "systemctl --user start player-one-gateway.service"]);
  });
});
