import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../../runtime/assets/flowdown/runtime/cli/flowdown.mjs");

type RecordedCall = { method: string; params: Record<string, unknown> };

describe("flowdown CLI --reason flag and descriptors (N-08 P2-3)", () => {
  let server: http.Server;
  let endpoint: string;
  let calls: RecordedCall[];

  beforeEach(async () => {
    calls = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedCall;
        calls.push(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, payload: { recorded: parsed.method } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function runCli(args: string[], withEndpoint = true) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.FLOWDOWN_RUNTIME_ENDPOINT;
    delete env.PLAYER_ONE_GATEWAY_URL;
    if (withEndpoint) {
      env.FLOWDOWN_RUNTIME_ENDPOINT = endpoint;
      env.PLAYER_ONE_RUN_ID = "run-cli-test";
    }
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], { env });
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  it("forwards --reason in operator-notify, operator-ask, notify-human, and ask-human", async () => {
    await runCli([
      "operator-notify",
      "--message",
      "DB disk full",
      "--urgency",
      "urgent",
      "--reason",
      "Writes failing on primary",
    ]);
    expect(calls[0]).toMatchObject({
      method: "flow.runtime.tools.call",
      params: {
        name: "operator_notify",
        input: {
          message: "DB disk full",
          urgency: "urgent",
          reason: "Writes failing on primary",
        },
      },
    });

    await runCli([
      "operator-ask",
      "--message",
      "Fail over to standby?",
      "--urgency",
      "urgent",
      "--reason",
      "Primary unreachable for 2 minutes",
    ]);
    expect(calls[1]).toMatchObject({
      method: "flow.runtime.tools.call",
      params: {
        name: "operator_ask",
        input: {
          message: "Fail over to standby?",
          urgency: "urgent",
          reason: "Primary unreachable for 2 minutes",
        },
      },
    });

    await runCli([
      "notify-human",
      "--target-json",
      '{"kind":"operator"}',
      "--message",
      "Queue backed up",
      "--urgency",
      "critical",
      "--reason",
      "Over 500 pending jobs",
    ]);
    expect(calls[2]).toMatchObject({
      method: "flow.runtime.notifyHuman",
      params: {
        target: { kind: "operator" },
        message: "Queue backed up",
        urgency: "critical",
        reason: "Over 500 pending jobs",
      },
    });

    await runCli([
      "ask-human",
      "--target-json",
      '{"kind":"operator"}',
      "--goal",
      "Pause outbound emails?",
      "--urgency",
      "urgent",
      "--reason",
      "Bounce rate above 15%",
    ]);
    expect(calls[3]).toMatchObject({
      method: "flow.runtime.askHuman",
      params: {
        target: { kind: "operator" },
        goal: "Pause outbound emails?",
        urgency: "urgent",
        reason: "Bounce rate above 15%",
      },
    });
  });

  it("advertises canonical levels and reason in local tool descriptors", async () => {
    const notifyDesc = await runCli(["tool", "describe", "operator_notify"], false);
    const notifyProps = (notifyDesc.tool as { parameters: { properties: Record<string, any> } }).parameters.properties;
    expect(notifyProps.urgency.enum).toEqual(["urgent", "normal", "low", "critical", "fyi"]);
    expect(notifyProps.reason).toMatchObject({ type: "string" });

    const askDesc = await runCli(["tool", "describe", "operator_ask"], false);
    const askProps = (askDesc.tool as { parameters: { properties: Record<string, any> } }).parameters.properties;
    expect(askProps.urgency.enum).toEqual(["urgent", "normal", "low", "critical", "fyi"]);
    expect(askProps.reason).toMatchObject({ type: "string" });
  });
});
