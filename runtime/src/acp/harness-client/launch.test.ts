import { describe, expect, it, vi } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS, GEMINI_HARNESS } from "../../canon/harnesses/index.js";
import { harnessAdapterCommand, harnessAdapterLaunch, prepareHarnessOwnLogin } from "./launch.js";

const SECRET = "sk-ant-gateway-credential-value"; // secret-scan-ok: a fixture, no real key

describe("harnessAdapterLaunch", () => {
  it("starts the adapter the definition pins", () => {
    expect(harnessAdapterCommand(CLAUDE_HARNESS)).toEqual({
      command: "npx",
      args: ["-y", "@agentclientprotocol/claude-agent-acp@0.109.0"],
    });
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

  it("adds the definition's compatibility flags", () => {
    expect(harnessAdapterLaunch({ definition: GEMINI_HARNESS, cwd: "/w", sourceEnv: {} }).env).toMatchObject({
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
  });
});

describe("prepareHarnessOwnLogin", () => {
  it("projects Arc's canonical account into Claude Code's home", async () => {
    const provisionCanonical = vi.fn(async () => ({ provisioned: true as const, reason: "ok" }));
    await prepareHarnessOwnLogin(CLAUDE_HARNESS, { provisionCanonical: provisionCanonical as never });
    expect(provisionCanonical).toHaveBeenCalledWith("claude");
  });

  it("fails plainly when neither a canonical account nor a native login is there", async () => {
    await expect(
      prepareHarnessOwnLogin(CLAUDE_HARNESS, {
        provisionCanonical: (async () => ({ provisioned: false, reason: "no account connected" })) as never,
        hasCanonicalCredential: () => false,
      }),
    ).rejects.toThrow(/sign-in could not be prepared \(no account connected\)/);
  });
});
