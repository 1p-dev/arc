import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { createExecTool } from "./bash-tools.exec.js";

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
});
