import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { createExecTool } from "./bash-tools.exec.js";

describe("exec agent runtime environment", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeEach(() => {
    envSnapshot = captureEnv([
      "OPENAI_API_KEY",
      "OPENCLAW_GATEWAY_TOKEN",
      "HTTPS_PROXY",
      "SSH_AUTH_SOCK",
      "DEPLOYMENT_SECRET",
    ]);
    process.env.OPENAI_API_KEY = "gateway-openai-key";
    process.env.OPENCLAW_GATEWAY_TOKEN = "gateway-token";
    process.env.HTTPS_PROXY = "http://name:password@proxy.invalid";
    process.env.SSH_AUTH_SOCK = "/tmp/gateway-agent.sock";
    process.env.DEPLOYMENT_SECRET = "gateway-deployment-secret";
  });

  afterEach(() => {
    envSnapshot.restore();
  });

  it("does not copy gateway secrets into an ordinary agent command", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      allowBackground: false,
    });
    const command =
      'node -e "process.stdout.write(JSON.stringify([' +
      "process.env.OPENAI_API_KEY || ''," +
      "process.env.OPENCLAW_GATEWAY_TOKEN || ''," +
      "process.env.HTTPS_PROXY || ''," +
      "process.env.SSH_AUTH_SOCK || ''," +
      "process.env.DEPLOYMENT_SECRET || ''" +
      ']))"';
    const result = await tool.execute("runtime-env", { command });
    const text = result.content.find((item) => item.type === "text")?.text ?? "";

    expect(text).toContain('["","","","",""]');
  });
});
