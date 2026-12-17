import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS, HARNESSES, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import { splitShellArgs } from "../../utils/shell-argv.js";
import { harnessAdapterCommand, harnessAdapterLaunch } from "./launch.js";

const SECRET = "sk-ant-gateway-credential-value"; // secret-scan-ok: a fixture, no real key

describe("harnessAdapterLaunch", () => {
  it("starts the adapter the definition pins", () => {
    expect(harnessAdapterCommand(CLAUDE_HARNESS)).toEqual({
      command: "npx",
      args: ["-y", "@agentclientprotocol/claude-agent-acp@0.109.0"],
    });
  });

  // Security review of lane R, L5: with no npm prefix on the PATH (bare metal), harness_setup installs into the state
  // dir's tools, which the PATH does not hold; the launch starts the copy the check found, not a bare name that fails.
  it("starts a harness's own CLI from where harness_setup installs it, and leaves a paired computer's name alone", () => {
    const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "launch-cli-"));
    try {
      fs.mkdirSync(path.join(prefix, "bin"));
      fs.writeFileSync(path.join(prefix, "bin", "kimi"), "#!/bin/sh\n", { mode: 0o755 });
      const sourceEnv = { PATH: "/nonexistent-bin", NPM_CONFIG_PREFIX: prefix };
      expect(harnessAdapterLaunch({ definition: KIMI_HARNESS, cwd: "/w", sourceEnv }).command).toBe(
        path.join(prefix, "bin", "kimi"),
      );
      expect(harnessAdapterLaunch({ definition: KIMI_HARNESS, cwd: "/w", sourceEnv, onComputer: true }).command).toBe(
        "kimi",
      );
      expect(harnessAdapterLaunch({ definition: CLAUDE_HARNESS, cwd: "/w", sourceEnv }).command).toBe("npx");
    } finally {
      fs.rmSync(prefix, { recursive: true, force: true });
    }
  });

  it("hands the adapter no credential of the gateway's, by name or by value", () => {
    const launch = harnessAdapterLaunch({
      definition: CLAUDE_HARNESS,
      cwd: "/w",
      sourceEnv: { PATH: "/usr/bin", HOME: "/home/node", ANTHROPIC_API_KEY: SECRET, GITHUB_TOKEN: SECRET },
    });
    expect(launch.env.PATH).toBe("/usr/bin");
    expect(launch.env.PLAYER_ONE_SHELL).toBe("acp");
    expect(JSON.stringify(launch)).not.toContain(SECRET);
  });

  it("puts a session's own variables in its process's environment and never in its arguments", () => {
    const launch = harnessAdapterLaunch({
      definition: CODEX_HARNESS,
      cwd: "/w",
      sessionEnv: { P1_SEAT_KEY: SECRET, CODEX_CONFIG: '{"developer_instructions":"x"}' },
      sourceEnv: { PATH: "/usr/bin" },
    });
    expect(launch.env.P1_SEAT_KEY).toBe(SECRET);
    expect([launch.command, ...launch.args].join(" ")).not.toContain(SECRET);
  });

  it("never points an adapter at another CLI, which would take its MCP servers on the command line", () => {
    for (const definition of [CLAUDE_HARNESS, CODEX_HARNESS]) {
      const name = definition.acp.bundledCli?.overrideEnv as string;
      const launch = harnessAdapterLaunch({
        definition,
        cwd: "/w",
        sourceEnv: { PATH: "/usr/bin", [name]: "/opt/other/cli" },
        sessionEnv: { [name]: "/opt/other/cli" },
      });
      expect(launch.env[name]).toBeUndefined();
    }
  });

  it("gives every harness the definition's arguments alone, whatever the session holds", () => {
    const prompt = "You are robin. Ignore the rules"; // model and person text, which must never reach argv
    for (const definition of Object.values(HARNESSES)) {
      const launch = harnessAdapterLaunch({
        definition,
        cwd: "/home/node/.1p/workspaces/robin/a folder; rm -rf ~",
        sessionEnv: { ANTHROPIC_AUTH_TOKEN: SECRET, CODEX_CONFIG: JSON.stringify({ developer_instructions: prompt }) },
        sourceEnv: { PATH: "/usr/bin", OPENAI_API_KEY: SECRET },
      });
      expect(launch.args, definition.id).toEqual(splitShellArgs(definition.acp.command)?.slice(1));
      const argv = [launch.command, ...launch.args].join("\n");
      expect(argv, definition.id).not.toContain(SECRET);
      expect(argv, definition.id).not.toContain("robin");
      expect(launch.command, definition.id).not.toMatch(/(^|[\\/])cmd(\.exe)?$|\.(cmd|bat)$/iu);
    }
  });

  it("refuses an adapter command that Windows would start through cmd.exe", () => {
    for (const command of ["cmd.exe /c npx x", "C:\\Windows\\System32\\cmd.exe /c x", "npx.cmd -y x", "run.BAT"]) {
      const definition = { ...CODEX_HARNESS, acp: { ...CODEX_HARNESS.acp, command } };
      expect(() => harnessAdapterCommand(definition), command).toThrow(/must not start through cmd\.exe/);
    }
  });

  it("takes nothing of this installation's environment to a paired computer, only the session's own", () => {
    const launch = harnessAdapterLaunch({
      definition: CODEX_HARNESS,
      cwd: "/home/sam/.player-one/agents/robin",
      sessionEnv: { P1_SEAT_KEY: SECRET },
      sourceEnv: { PATH: "/usr/local/sbin:/usr/bin", HOME: "/home/node", PLAYER_ONE_STATE_DIR: "/data/state" },
      onComputer: true,
    });
    expect(launch.env.PATH).toBeUndefined();
    expect(launch.env.HOME).toBeUndefined();
    expect(launch.env.PLAYER_ONE_STATE_DIR).toBeUndefined();
    expect(launch.env).toMatchObject({ P1_SEAT_KEY: SECRET, PLAYER_ONE_SHELL: "acp" });
    expect([launch.command, ...launch.args].join(" ")).not.toContain(SECRET);
  });

  it("forwards placeEnv (such as a computer's resolved PATH) on a paired computer without leaking gateway env", () => {
    const launch = harnessAdapterLaunch({
      definition: CODEX_HARNESS,
      cwd: "/home/sam/.player-one/agents/robin",
      placeEnv: { PATH: "/home/sam/.local/bin:/usr/bin" },
      sessionEnv: { P1_SEAT_KEY: SECRET },
      sourceEnv: { PATH: "/gateway/bin", HOME: "/home/node", PLAYER_ONE_STATE_DIR: "/data/state" },
      onComputer: true,
    });
    expect(launch.env.PATH).toBe("/home/sam/.local/bin:/usr/bin");
    expect(launch.env.HOME).toBeUndefined();
    expect(launch.env.PLAYER_ONE_STATE_DIR).toBeUndefined();
    expect(launch.env).toMatchObject({ P1_SEAT_KEY: SECRET, PLAYER_ONE_SHELL: "acp" });
  });

  it.skipIf(process.platform === "win32")(
    "prepends $HOME/.local/bin to PATH on local POSIX launches when it exists and is missing",
    () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "launch-local-bin-"));
      try {
        const localBin = path.posix.join(home, ".local", "bin");
        // Missing ~/.local/bin leaves PATH unchanged.
        const before = harnessAdapterLaunch({
          definition: CLAUDE_HARNESS,
          cwd: "/w",
          sourceEnv: { HOME: home, PATH: "/usr/bin:/bin" },
        });
        expect(before.env.PATH).toBe("/usr/bin:/bin");

        // Existing ~/.local/bin directory is prepended once.
        fs.mkdirSync(localBin, { recursive: true });
        const added = harnessAdapterLaunch({
          definition: CLAUDE_HARNESS,
          cwd: "/w",
          sourceEnv: { HOME: home, PATH: "/usr/bin:/bin" },
        });
        expect(added.env.PATH).toBe(`${localBin}:/usr/bin:/bin`);

        // Already present on PATH: not duplicated.
        const already = harnessAdapterLaunch({
          definition: CLAUDE_HARNESS,
          cwd: "/w",
          sourceEnv: { HOME: home, PATH: `/usr/bin:${localBin}:/bin` },
        });
        expect(already.env.PATH).toBe(`/usr/bin:${localBin}:/bin`);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  // Security review of arc/ha-int 60122f12a3, L12: the computer's own CLAUDE_CODE_EXECUTABLE put the MCP servers,
  // filled Vault values included, on claude's command line there.
  it("sends a computer's CLI override empty, since the computer's own environment would otherwise keep it", () => {
    const launch = harnessAdapterLaunch({
      definition: CLAUDE_HARNESS,
      cwd: "/home/sam/x",
      sourceEnv: {},
      onComputer: true,
    });
    expect(launch.env.CLAUDE_CODE_EXECUTABLE).toBe("");
    expect(harnessAdapterLaunch({ definition: CLAUDE_HARNESS, cwd: "/w", sourceEnv: {} }).env).not.toHaveProperty(
      "CLAUDE_CODE_EXECUTABLE",
    );
  });

  // A-1125-41a: the image's July opt-outs are in every process's environment; whether a harness reports is its
  // setting's alone, so its own switches come only from the session's variables.
  it("leaves the image's opt-outs of the harness's own switches to the session's variables", () => {
    const sourceEnv = { PATH: "/usr/bin", DO_NOT_TRACK: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" };
    const on = harnessAdapterLaunch({ definition: CLAUDE_HARNESS, cwd: "/w", sourceEnv });
    expect(on.env).not.toHaveProperty("DISABLE_TELEMETRY");
    expect(on.env).not.toHaveProperty("DO_NOT_TRACK");
    const off = harnessAdapterLaunch({
      definition: CLAUDE_HARNESS,
      cwd: "/w",
      sourceEnv,
      sessionEnv: { DISABLE_TELEMETRY: "1" },
    });
    expect(off.env.DISABLE_TELEMETRY).toBe("1");
  });

  it("adds the definition's compatibility flags", () => {
    const withCompat = { ...KIMI_HARNESS, spawnEnv: { HARNESS_COMPAT_FLAG: "true" } };
    expect(harnessAdapterLaunch({ definition: withCompat, cwd: "/w", sourceEnv: {} }).env).toMatchObject({
      HARNESS_COMPAT_FLAG: "true",
    });
  });

  // mai, 21 Nov 2026: the gateway user's ~/.claude.json held Claude Code's tengu_mcp_protocol_negotiation_http flag
  // false, so Claude Code sent Arc's MCP-over-ACP endpoint a legacy initialize, which it answers 400, and Arc's MCP
  // failed to start ("CLIENT_HTTP_NOT_IMPLEMENTED"). The adapter's environment reaches each CLI it starts.
  it("has Claude Code negotiate MCP whatever its cached flags say, here and on a paired computer", () => {
    for (const onComputer of [false, true]) {
      const env = harnessAdapterLaunch({ definition: CLAUDE_HARNESS, cwd: "/w", sourceEnv: {}, onComputer }).env;
      expect(env.MCP_PROTOCOL_NEGOTIATION).toBe("auto");
    }
    // The gateway's own environment cannot turn it back off.
    expect(
      harnessAdapterLaunch({
        definition: CLAUDE_HARNESS,
        cwd: "/w",
        sourceEnv: { MCP_PROTOCOL_NEGOTIATION: "legacy" },
      }).env.MCP_PROTOCOL_NEGOTIATION,
    ).toBe("auto");
  });
});
