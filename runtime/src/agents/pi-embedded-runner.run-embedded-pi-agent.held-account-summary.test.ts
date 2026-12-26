/**
 * A summary made while a turn is held to one account (`RunEmbeddedPiAgentParams.onlyAccountId`): the runner's own
 * settings for it, handed to the real account rotation, let no other account of the provider be asked.
 */
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  withAgentWorkspace,
  writeAuthStore,
} from "./test-helpers/embedded-rotation-harness.js";

const HELD = "openai:p1";
const asked: Array<string | undefined> = [];
const contexts: Array<Record<string, unknown>> = [];

let refusal = "";

/** The summary as the built-in compactor makes it: every account it may use is asked, and each is at its limit. */
async function summarize({ runtimeContext }: { runtimeContext: Record<string, unknown> }) {
  contexts.push(runtimeContext);
  const { runWithAuthProfileRotation } = await import("./auth-profile-rotation.js");
  await runWithAuthProfileRotation({
    model: { provider: "openai", id: "mock-1", api: "openai-responses" } as never,
    agentDir: runtimeContext.agentDir as string,
    preferredProfileId: runtimeContext.authProfileId as string,
    ...(runtimeContext.poolId ? { poolId: runtimeContext.poolId as string } : {}),
    ...(runtimeContext.allowedProfileIds
      ? { allowedProfiles: runtimeContext.allowedProfileIds as readonly string[] }
      : {}),
    fallback: { apiKey: "inherited" }, // secret-scan-ok: test fixture
    attempt: async (binding) => {
      asked.push(binding.profileId);
      throw new Error("429 rate limit exceeded");
    },
  }).catch((error: unknown) => {
    refusal = String(error);
  });
  return { ok: false, compacted: false, reason: refusal };
}

const OVERFLOW = makeAttempt({
  promptError: new Error("400 prompt is too long: 277403 tokens > 200000 maximum"),
});
const AT_THE_TRIGGER = makeAttempt({
  playerOneCompactionPaused: true,
  playerOneCompactionRequest: {
    mechanism: "local_player_one",
    cause: "measured_threshold",
    measuredPromptTokens: 112_000,
    boundaries: {
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 105_000,
      compactionTriggerTokens: 110_000,
      reasons: [],
    },
  },
});

describe("a summary during a turn held to one account", () => {
  beforeAll(async () => {
    await loadEmbeddedRunner();
    const { resolveContextEngine } = await import("../context-engine/index.js");
    vi.mocked(resolveContextEngine).mockResolvedValue({
      info: { ownsCompaction: false },
      compact: summarize,
      dispose: async () => undefined,
    } as never);
  });

  beforeEach(() => {
    resetHarnessMocks();
    asked.length = 0;
    contexts.length = 0;
  });

  it.each([
    ["overflow", OVERFLOW],
    ["local_player_one", AT_THE_TRIGGER],
  ])("ends with that account's refusal and asks no other (%s)", async (trigger, first) => {
    runEmbeddedAttemptMock.mockReset();
    runEmbeddedAttemptMock.mockResolvedValueOnce(first).mockResolvedValue(
      makeAttempt({
        assistantTexts: ["ok"],
        lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
      }),
    );
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      const turn = runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: `agent:test:held-${trigger}`,
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: HELD,
        authProfileIdSource: "user",
        allowedProfileIds: [HELD],
        onlyAccountId: HELD,
        keepSessionAccount: true,
        resumeFailedTurn: true,
        timeoutMs: 5_000,
        runId: `run:held-${trigger}`,
      });
      await expect(turn).rejects.toMatchObject({ name: "FailoverError", reason: "rate_limit", profileId: HELD });
    });

    expect(contexts[0]).toMatchObject({ trigger, allowedProfileIds: [HELD], keepSessionAccount: true });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set([HELD]));
    expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
  });
});
