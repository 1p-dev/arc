import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * The line a chat gets when its agent's type changed, read off real turns on the test-harness provider: what the
 * transcript holds, in which order, and the type the run hands back for the chat's row. Nothing is mocked. The row
 * itself is written by the run's caller, so each case writes it as that caller does.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-type-line-"));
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
const { mutateSessionStoreEntry, resolveStorePath } = await import("../../../config/sessions.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { recordChosenAgentProfile } = await import("../../agent-profiles/store.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");

type RunResult = Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
type PromptReport = NonNullable<RunResult["meta"]["systemPromptReport"]>;
type StoredMessage = {
  role?: string;
  content?: unknown;
  playerOneSystem?: { type?: string; data?: { source?: string } };
};

const AGENT_ID = "dev";
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const LINE = "This agent's type was changed from Worker to Coding. Its tools and skills are different from here on.";
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");

function chat(index: number) {
  const sessionId = `00000000-0000-4000-8000-0000000f${String(index).padStart(4, "0")}`;
  const sessionKey = `agent:${AGENT_ID}:aa:agent-type-line-${index}`;
  const sessionFile = path.join(sessionsDir, `agent-type-line-${index}.jsonl`);
  return {
    turn: async (prompt: string, runId: string): Promise<PromptReport | undefined> => {
      const result = await runEmbeddedPiAgent({
        agentId: AGENT_ID,
        trigger: "user",
        messageChannel: "internal",
        workspaceDir,
        agentDir,
        config: loadConfig(),
        provider: TEST_HARNESS_PROVIDER_ID,
        model: "chat-128k",
        timeoutMs: scaleTestTimeout(120_000),
        sessionId,
        sessionKey,
        sessionFile,
        runId: `agent-type-line-${index}-${runId}`,
        prompt,
      });
      expect(result.meta.error ?? null).toBeNull();
      return result.meta.systemPromptReport;
    },
    save: async (report: PromptReport | undefined) => {
      await mutateSessionStoreEntry({
        storePath: resolveStorePath(loadConfig().session?.store, { agentId: AGENT_ID }),
        sessionKey,
        mutate: (existing) => ({ ...existing, sessionId, updatedAt: Date.now(), systemPromptReport: report }),
      });
    },
    messages: (): StoredMessage[] =>
      fs
        .readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((row) => (JSON.parse(row) as { message?: StoredMessage }).message)
        .filter((message): message is StoredMessage => message !== undefined),
  };
}

const isLine = (message: StoredMessage) => message.playerOneSystem?.data?.source === "agent-type";
const says = (message: StoredMessage, text: string) => JSON.stringify(message.content ?? "").includes(text);

describe("the line a chat gets when its agent's type changed", () => {
  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"),
      JSON.stringify({ agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } }),
    );
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read"] },
    });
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
    "is written once, above the first message after the change",
    async () => {
      const { turn, save, messages } = chat(1);
      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "worker" });
      const first = await turn("First message.", "first");
      expect(first?.agentType).toBe("worker");
      await save(first);
      expect(messages().filter(isLine)).toHaveLength(0);

      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "coding" });
      const second = await turn("Second message.", "second");
      expect(second?.agentType).toBe("coding");
      await save(second);
      const afterChange = messages();
      const at = afterChange.findIndex(isLine);
      expect(says(afterChange[at] ?? {}, LINE)).toBe(true);
      expect(at).toBeGreaterThan(afterChange.findIndex((message) => says(message, "First message.")));
      expect(at).toBeLessThan(afterChange.findIndex((message) => says(message, "Second message.")));

      await turn("Third message.", "third");
      expect(messages().filter(isLine)).toHaveLength(1);
    },
    CASE_BUDGET_MS,
  );

  it(
    "is not written for a change taken back before the next message",
    async () => {
      const { turn, save, messages } = chat(2);
      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "worker" });
      await save(await turn("First message.", "first"));

      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "coding" });
      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "worker" });
      await turn("Second message.", "second");

      expect(messages().filter(isLine)).toHaveLength(0);
    },
    CASE_BUDGET_MS,
  );

  it(
    "is not repeated when the run that wrote it ended before its record was saved",
    async () => {
      const { turn, save, messages } = chat(3);
      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "worker" });
      await save(await turn("First message.", "first"));

      await recordChosenAgentProfile({ agentId: AGENT_ID, profile: "coding" });
      await turn("Second message.", "second");
      const third = await turn("Third message.", "third");

      expect(messages().filter(isLine)).toHaveLength(1);
      expect(third?.agentType).toBe("coding");
    },
    CASE_BUDGET_MS,
  );
});
