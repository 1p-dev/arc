import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { createExecTool } from "./bash-tools.exec.js";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// The real runtime, not a mock: mocking it would bypass the env projection this
// suite exists to check. The command runs as the test user, exactly as a
// tenant's command runs as the gateway user, so the pin holds everywhere.

// The strict allowlist only applies under the vault-native profile; with no
// marker in the (fresh) state dir the profile falls back to legacy-compatible,
// whose deliberate contract is to forward everything except platform
// credentials. Pin the profile this suite asserts. Same reasoning as
// mcp-stdio.test.ts.
process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";

describe("exec agent runtime environment", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-runtime-env-"));
    envSnapshot = captureEnv([
      "OPENAI_API_KEY",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "HTTPS_PROXY",
      "SSH_AUTH_SOCK",
      "DEPLOYMENT_SECRET",
    ]);
    process.env.OPENAI_API_KEY = "gateway-openai-key";
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "gateway-token";
    process.env.HTTPS_PROXY = "http://name:password@proxy.invalid";
    process.env.SSH_AUTH_SOCK = "/tmp/gateway-agent.sock";
    process.env.DEPLOYMENT_SECRET = "gateway-deployment-secret";
  });

  afterEach(() => {
    envSnapshot.restore();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("does not copy gateway secrets into an ordinary agent command", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      allowBackground: false,
      cwd: workspaceDir,
    });
    const command =
      'node -e "process.stdout.write(JSON.stringify([' +
      "process.env.OPENAI_API_KEY || ''," +
      "process.env.PLAYER_ONE_GATEWAY_TOKEN || ''," +
      "process.env.HTTPS_PROXY || ''," +
      "process.env.SSH_AUTH_SOCK || ''," +
      "process.env.DEPLOYMENT_SECRET || ''" +
      ']))"';
    const result = await tool.execute("runtime-env", { command });
    const text = result.content.find((item) => item.type === "text")?.text ?? "";

    expect(text).toContain('["","","","",""]');
  });

  it.each([
    ["no host named", {}],
    ["the gateway host named", { host: "gateway" as const }],
  ])("gives the command the variables of the call's env, with %s", async (_name, named) => {
    const tool = createExecTool({ security: "full", ask: "off", allowBackground: false, cwd: workspaceDir });
    const result = await tool.execute("call-env", {
      command: 'printf "%s|%s" "$FIRST_VALUE" "$SECOND_VALUE"',
      env: { FIRST_VALUE: "one", SECOND_VALUE: "two words" },
      ...named,
    });
    const text = result.content.find((item) => item.type === "text")?.text ?? "";

    expect(text).toContain("one|two words");
  });

  it("refuses a blocked variable in the call's env when no host is named", async () => {
    const tool = createExecTool({ security: "full", ask: "off", allowBackground: false, cwd: workspaceDir });

    await expect(tool.execute("call-env-path", { command: "true", env: { PATH: "/explicit/bin" } })).rejects.toThrow(
      /Custom 'PATH' variable is forbidden/,
    );
  });

  // Rulings 45 and 46: workspace scripts and shell startup files on both hosts
  // were written against the names the old build set (the exec marker and the
  // cron job id under both old spellings, and the tool tree passed on from the
  // gateway's environment). A script carries no build version, so exec sets the
  // old names beside the new ones, always.
  it("sets the names an older build gave a shell command beside the new ones", async () => {
    const tools = captureEnv(["PLAYER_ONE_TOOLS"]);
    process.env.PLAYER_ONE_TOOLS = "/opt/player-one-tools";
    try {
      const tool = createExecTool({
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "worker-a",
        allowBackground: false,
        cwd: workspaceDir,
        sessionKey: "agent:worker-a:cron:job-42",
      });
      const names = [
        "PLAYER_ONE_SHELL",
        "EASY_SHELL",
        "OPENCLAW_SHELL",
        "PLAYER_ONE_CRON_JOB_ID",
        "EASY_CRON_JOB_ID",
        "OPENCLAW_CRON_JOB_ID",
        "PLAYER_ONE_TOOLS",
        "EASY_TOOLS",
      ];
      const command = `node -e "process.stdout.write(JSON.stringify(${JSON.stringify(names).replaceAll('"', "'")}.map((name) => process.env[name] || '')))"`;
      const result = await tool.execute("legacy-env-names", { command });
      const text = result.content.find((item) => item.type === "text")?.text ?? "";

      expect(JSON.parse(text.trim())).toEqual([
        "exec",
        "exec",
        "exec",
        "job-42",
        "job-42",
        "job-42",
        "/opt/player-one-tools",
        "/opt/player-one-tools",
      ]);
    } finally {
      tools.restore();
    }
  });

  it("passes XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS to vault-native children while scrubbing secrets", async () => {
    const bus = captureEnv(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]);
    process.env.XDG_RUNTIME_DIR = "/run/user/1000";
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
    try {
      const tool = createExecTool({
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "worker-a",
        allowBackground: false,
        cwd: workspaceDir,
      });
      const command =
        'node -e "process.stdout.write(JSON.stringify([' +
        "process.env.XDG_RUNTIME_DIR || ''," +
        "process.env.DBUS_SESSION_BUS_ADDRESS || ''," +
        "process.env.OPENAI_API_KEY || ''," +
        "process.env.SSH_AUTH_SOCK || ''" +
        ']))"';
      const result = await tool.execute("session-bus-env", { command });
      const text = result.content.find((item) => item.type === "text")?.text ?? "";

      expect(JSON.parse(text.trim())).toEqual(["/run/user/1000", "unix:path=/run/user/1000/bus", "", ""]);
    } finally {
      bus.restore();
    }
  });
});
