import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";

/**
 * A prompt dry run assembles the request the real run would send, and sends
 * nothing.
 *
 * The Prompt tab used to show whatever the last captured turn of ANY chat of
 * the agent had carried: another session's tools, an older build, legacy tool
 * names the model never received. `prompt-config.assemble` replaced that with
 * a dry run of the runner itself. Here a real turn goes to the test-harness
 * provider (loopback, scripted, no gateway) and its request is read off the
 * wire; a dry run of the same turn must assemble the same system prompt and
 * the same tools, without a single request reaching the provider, and the
 * gateway's dry run must leave no session, transcript or file behind.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-dry-run-harness-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 18_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("./run.js");
const { runPromptDryRun } = await import("../prompt-config/assemble.runtime.js");
const { resolveManagedPlayerOneTmpDir } = await import("../../infra/managed-temp.js");
const { getDefaultConfig, writePromptConfig } = await import("../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../tools/policy/lean-tool-kernel.js");

const AGENT_ID = "dev";
const MODEL = "chat-128k";
const workspaceDir = path.join(tempHome, "workspace");
const agentDir = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const sessionsDir = path.join(agentDir, "sessions");
const CASE_BUDGET_MS = scaleTestTimeout(240_000);
const config = { agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } } as never;

type WireTool = { type?: string; function?: { name?: string; description?: string; parameters?: unknown } };
type WireBody = { messages?: Array<{ role?: string; content?: unknown }>; tools?: WireTool[] };

/** The system text and tools of the one request a session sent, as the provider received them. */
function sentRequest(sessionKey: string): { systemPrompt: string; tools: Array<Record<string, unknown>> } {
  const captures = testHarnessServerState()?.getCaptures(sessionKey) ?? [];
  expect(captures).toHaveLength(1);
  const body = captures[0]?.body as WireBody;
  const system = (body.messages ?? []).find((message) => message.role === "system" || message.role === "developer");
  return {
    systemPrompt: typeof system?.content === "string" ? system.content : "",
    tools: (body.tools ?? []).map((tool) => ({
      name: tool.function?.name,
      description: tool.function?.description,
      parameters: tool.function?.parameters,
    })),
  };
}

/** The identity `runPromptDryRun` gives its turn: the operator's own new web chat. */
const webChatTurn = {
  agentId: AGENT_ID,
  trigger: "user",
  messageChannel: "webchat",
  origin: { provider: "webchat" },
  senderIsOwner: true,
  ownerAuthoritySource: "connection",
  attended: true,
  inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
  workspaceDir,
  agentDir,
  config,
  provider: TEST_HARNESS_PROVIDER_ID,
  model: MODEL,
  prompt: "Hello",
  timeoutMs: scaleTestTimeout(120_000),
} as const;

describe("a prompt dry run", () => {
  let realRequest: ReturnType<typeof sentRequest>;

  beforeAll(async () => {
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    // An agent the turn decider can read, whose kernel names tools this
    // harness builds. With no 1p.json the policy read finds nothing and the
    // empty decision gives the lean kernel (run/turn-tools-filter.ts). Its
    // three tools are installed with the gateway (tools/core-tools-install.ts),
    // which this harness does not import, so the turn would send no tool and
    // the comparisons below would compare nothing.
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(config));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read", "exec"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
    // The real turn, whose request the dry runs are measured against.
    const sessionKey = `agent:${AGENT_ID}:aa:real-turn`;
    const result = await runEmbeddedPiAgent({
      ...webChatTurn,
      sessionId: "00000000-0000-4000-8000-00000000a001",
      sessionKey,
      sessionFile: path.join(sessionsDir, "real-turn.jsonl"),
      runId: "prompt-dry-run-real-turn",
    });
    expect(result.meta.error ?? null).toBeNull();
    realRequest = sentRequest(sessionKey);
    expect(realRequest.systemPrompt.length).toBeGreaterThan(0);
    expect(realRequest.tools.length).toBeGreaterThan(0);
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it(
    "assembles the system prompt and tools the real run sends, and sends nothing",
    async () => {
      const sessionKey = `agent:${AGENT_ID}:aa:dry-turn`;
      const result = await runEmbeddedPiAgent({
        ...webChatTurn,
        sessionId: "00000000-0000-4000-8000-00000000a002",
        sessionKey,
        sessionFile: path.join(sessionsDir, "dry-turn.jsonl"),
        runId: "prompt-dry-run-dry-turn",
        promptDryRun: true,
      });

      const assembled = result.promptDryRun;
      expect(assembled).toBeDefined();
      expect(assembled?.systemPrompt).toBe(realRequest.systemPrompt);
      expect(assembled?.tools).toEqual(realRequest.tools);
      expect(assembled).toMatchObject({ provider: TEST_HARNESS_PROVIDER_ID, model: MODEL, sessionKey });
      expect(testHarnessServerState()?.getCaptures(sessionKey) ?? []).toHaveLength(0);
      expect(result.payloads).toBeUndefined();
    },
    CASE_BUDGET_MS,
  );

  it(
    "through the gateway's runtime, on a fresh session, leaves no session or file behind",
    async () => {
      const sessionsBefore = fs.readdirSync(sessionsDir).toSorted();
      const managedTmp = resolveManagedPlayerOneTmpDir();
      const tempBefore = fs.existsSync(managedTmp) ? fs.readdirSync(managedTmp).toSorted() : [];

      const outcome = await runPromptDryRun({
        agentId: AGENT_ID,
        cfg: config,
        model: { provider: TEST_HARNESS_PROVIDER_ID, model: MODEL },
      });

      const { input } = outcome;
      expect(input.sessionKey).toMatch(/^agent:dev:aa:prompt-dry-run-[0-9a-f-]{36}$/);
      expect(input.systemPrompt).toBe(realRequest.systemPrompt);
      expect(input.tools).toEqual(realRequest.tools);
      expect(testHarnessServerState()?.getCaptures(input.sessionKey ?? "") ?? []).toHaveLength(0);
      expect(fs.readdirSync(sessionsDir).toSorted()).toEqual(sessionsBefore);
      expect(fs.existsSync(managedTmp) ? fs.readdirSync(managedTmp).toSorted() : []).toEqual(tempBefore);
      const store = path.join(sessionsDir, "sessions.json");
      expect(fs.existsSync(store) ? fs.readFileSync(store, "utf8") : "").not.toContain("prompt-dry-run-");
    },
    CASE_BUDGET_MS,
  );

  it(
    "refuses an agent the instance does not have",
    async () => {
      await expect(runPromptDryRun({ agentId: "../etc", cfg: config })).rejects.toMatchObject({
        code: "unknown_agent",
      });
      await expect(runPromptDryRun({ agentId: "ghost", cfg: config })).rejects.toMatchObject({
        code: "unknown_agent",
      });
    },
    CASE_BUDGET_MS,
  );
});
