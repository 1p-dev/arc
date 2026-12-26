import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";

/**
 * Which owner turns the real attempt marks as holding their session's stamp (`ownerBySessionStamp`,
 * `run/queue-handle.ts`). That mark decides whether a teammate's message may join the turn, so it is read off a real
 * turn on the test-harness provider, at the moment the run registers its handle. Nothing is mocked.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "owner-turn-mark-"));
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
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(23_000 + (process.pid % 900));
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer } = await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { getEmbeddedSteerOutlook, onActiveEmbeddedRunStarted } = await import("../runs.js");
const { teammateOwnerTurnRefusal } = await import("../../steering.js");
const { loadConfig } = await import("../../../config/config.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");

type RunParams = Parameters<typeof runEmbeddedPiAgent>[0];

const AGENT_ID = "dev";
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const TEAMMATE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: `agent:${AGENT_ID}:subagent:a2a-owner-turn-mark-lead`,
  sourceTool: "teammate",
  origin: "operator",
};

/** What a second teammate's message would meet as a turn a teammate started registers its run. */
async function outlookAtStart(index: number, authority: Pick<RunParams, "senderIsOwner" | "ownerAuthoritySource">) {
  const sessionId = `00000000-0000-4000-8000-0000000e${String(index).padStart(4, "0")}`;
  const sessionKey = `agent:${AGENT_ID}:aa:owner-turn-mark-${index}`;
  const seen: Array<ReturnType<typeof getEmbeddedSteerOutlook>> = [];
  const stopListening = onActiveEmbeddedRunStarted((info) => {
    if (info.sessionId === sessionId) {
      seen.push(
        getEmbeddedSteerOutlook(sessionId, {
          sessionKey,
          insideMessage: true,
          refuseOwnerTurn: teammateOwnerTurnRefusal(TEAMMATE),
        }),
      );
    }
  });
  try {
    const result = await runEmbeddedPiAgent({
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "internal",
      inputProvenance: TEAMMATE,
      workspaceDir,
      agentDir,
      config: loadConfig(),
      provider: TEST_HARNESS_PROVIDER_ID,
      model: "chat-128k",
      timeoutMs: scaleTestTimeout(120_000),
      sessionId,
      sessionKey,
      sessionFile: path.join(sessionsDir, `owner-turn-mark-${index}.jsonl`),
      runId: `owner-turn-mark-${index}`,
      prompt: "Please look into it.",
      ...authority,
    });
    expect(result.meta.error ?? null).toBeNull();
  } finally {
    stopListening();
  }
  return seen[0];
}

describe("the owner-turn mark a real attempt gives its run", () => {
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
    "is open to a teammate's message when the owner's authority is the session's stamp",
    async () => {
      // Not refused for who sent it: the run has only just registered and does not stream yet.
      expect(await outlookAtStart(1, { senderIsOwner: true, ownerAuthoritySource: "session-stamp" })).toEqual({
        state: "queued",
        reason: "busy",
        detail: "not_streaming",
      });
    },
    CASE_BUDGET_MS,
  );

  it.each([
    [2, "connection"],
    [3, "delegated"],
  ] as const)(
    "is closed to it when that authority came another way (case %i, %s)",
    async (index, ownerAuthoritySource) => {
      expect(await outlookAtStart(index, { senderIsOwner: true, ownerAuthoritySource })).toMatchObject({
        state: "queued",
        reason: "origin_mismatch",
      });
    },
    CASE_BUDGET_MS,
  );
});
