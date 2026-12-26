import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { RecordSessionCompactionPolicyParams } from "../../../sessions/context-usage.js";

/**
 * Where a real turn sets its compaction point for the configured sizes. The turn runs through the real run loop,
 * attempt and Pi session on the test-harness provider; the point is read as the attempt publishes it for the session.
 */

const published = vi.hoisted(() => ({ policies: [] as RecordSessionCompactionPolicyParams[] }));

vi.mock("../../../sessions/context-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../sessions/context-usage.js")>();
  return {
    ...actual,
    recordSessionCompactionPolicy: (params: RecordSessionCompactionPolicyParams) => {
      published.policies.push(params);
      actual.recordSessionCompactionPolicy(params);
    },
  };
});

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-sizes-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(24_000 + (process.pid % 900));
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer } = await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { loadConfig } = await import("../../../config/config.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");

type CompactionConfig = NonNullable<NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>["compaction"]>;

const AGENT_ID = "dev";
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");

/** The compaction point a turn starts with, and the window it is on. */
async function pointOfTurn(index: number, compaction: CompactionConfig): Promise<{ trigger: number; window: number }> {
  const config = loadConfig();
  const sessionKey = `agent:${AGENT_ID}:aa:compaction-sizes-${index}`;
  const result = await runEmbeddedPiAgent({
    agentId: AGENT_ID,
    trigger: "user",
    messageChannel: "internal",
    workspaceDir,
    agentDir,
    config: { ...config, agents: { ...config.agents, defaults: { ...config.agents?.defaults, compaction } } },
    provider: TEST_HARNESS_PROVIDER_ID,
    model: "chat-128k",
    timeoutMs: scaleTestTimeout(120_000),
    sessionId: `00000000-0000-4000-8000-0000000a${String(index).padStart(4, "0")}`,
    sessionKey,
    sessionFile: path.join(sessionsDir, `compaction-sizes-${index}.jsonl`),
    runId: `compaction-sizes-${index}`,
    prompt: "hello",
  });
  expect(result.meta.error ?? null).toBeNull();
  const first = published.policies.find((policy) => policy.sessionKey === sessionKey);
  return { trigger: first?.compactionTriggerTokens ?? Number.NaN, window: first?.contextWindowTokens ?? Number.NaN };
}

describe("the compaction point of a real turn", () => {
  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    for (const dir of [workspaceDir, agentDir, sessionsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"),
      JSON.stringify({ agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } }),
    );
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    setSessionsDbPathForTests(null);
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
    "leaves the configured reserve free in default mode",
    async () => {
      const { trigger, window } = await pointOfTurn(1, { mode: "default", reserveTokens: 40_000 });
      expect(window - trigger).toBe(40_000);
    },
    CASE_BUDGET_MS,
  );

  it(
    "moves the earliest point with the configured kept part in safeguard mode",
    async () => {
      // A trigger of 1% is raised to the earliest point that still frees something, which counts the kept part.
      const smaller = await pointOfTurn(2, { mode: "safeguard", trigger: { percent: 1 }, keepRecentTokens: 30_000 });
      const larger = await pointOfTurn(3, { mode: "safeguard", trigger: { percent: 1 }, keepRecentTokens: 40_000 });
      // The two prompts can differ by a few tokens.
      expect(Math.abs(larger.trigger - smaller.trigger - 10_000)).toBeLessThan(200);
    },
    CASE_BUDGET_MS,
  );
});
