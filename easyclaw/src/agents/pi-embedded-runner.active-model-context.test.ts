import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-events.js";
import {
  installRefusingFetch,
  loadEmbeddedRunner,
  mockSingleSuccessfulAttempt,
  resetHarnessMocks,
  runAutoPinnedOpenAiTurn,
  runEmbeddedAttemptMock,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * #489: the OpenAI-compatible surfaces label each streamed chunk with the model
 * producing it, and by first-delta time nothing observable said which model that
 * was. The runner now records the pair on the run context at its DISPATCH point,
 * agreed in writing with {563} (2026-08-21).
 *
 * The site matters more than the field. Recording at attempt or candidate start
 * would name a model that never produces a delta: a candidate passed over on
 * context fit is never dispatched (the 0.3.166 card shape), and ruling-27 account
 * fan-out can try several accounts inside ONE model attempt. So the claims below
 * are about when the value is NOT written, as much as when it is.
 */

const SESSION_KEY = "agent:test:active-model-context";
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await loadEmbeddedRunner();
});

beforeEach(() => {
  vi.useRealTimers();
  resetHarnessMocks();
  globalThis.fetch = installRefusingFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const writeUsableStore = async (agentDir: string, opts?: { allDead?: boolean }) => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const usable = { type: "api_key", provider: "openai", key: "sk-one" };
  // A profile whose credential cannot resolve at all: selection excludes it and
  // nothing is ever dispatched for it.
  const unusable = { type: "oauth", provider: "openai", access: "dead", refresh: "", expires: 1 };
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "openai:p1": opts?.allDead ? unusable : usable,
        "openai:p2": opts?.allDead
          ? unusable
          : { type: "api_key", provider: "openai", key: "sk-2" },
      },
      usageStats: { "openai:p1": { lastUsed: 1 }, "openai:p2": { lastUsed: 2 } },
    }),
  );
};

describe("the runner records the dispatching model on the run context (#489)", () => {
  it("writes the pair that is about to produce output", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeUsableStore(agentDir);
      const runId = "run:active-model-writes";
      registerAgentRunContext(runId, { sessionKey: SESSION_KEY });
      mockSingleSuccessfulAttempt();

      await runAutoPinnedOpenAiTurn({ agentDir, workspaceDir, sessionKey: SESSION_KEY, runId });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(getAgentRunContext(runId)).toMatchObject({
        activeProvider: "openai",
        activeModel: "mock-1",
        // The write mutates the caller's context; it must not replace it.
        sessionKey: SESSION_KEY,
      });
      clearAgentRunContext(runId);
    });
  });

  it("leaves the context untouched when nothing dispatches", async () => {
    // The runner-level analogue of a fit-first deferral: no dispatch happens, so
    // no model is named. A reader seeing nothing falls back to the requested id,
    // which is exactly right -- nothing has produced output yet.
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeUsableStore(agentDir, { allDead: true });
      const runId = "run:active-model-no-dispatch";
      registerAgentRunContext(runId, { sessionKey: SESSION_KEY });
      mockSingleSuccessfulAttempt();

      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: SESSION_KEY,
        runId,
      }).catch(() => undefined);

      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      const context = getAgentRunContext(runId);
      expect(context?.activeProvider).toBeUndefined();
      expect(context?.activeModel).toBeUndefined();
      clearAgentRunContext(runId);
    });
  });

  it("a mid-run model change leaves the SECOND model's pair, not the first", async () => {
    // What the walk does when a candidate fails and the next one serves: the
    // runner is invoked again under the same run, and the last dispatch is the
    // one whose output the client is receiving.
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeUsableStore(agentDir);
      const runId = "run:active-model-hop";
      registerAgentRunContext(runId, { sessionKey: SESSION_KEY });

      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({ agentDir, workspaceDir, sessionKey: SESSION_KEY, runId });
      expect(getAgentRunContext(runId)?.activeModel).toBe("mock-1");

      runEmbeddedAttemptMock.mockReset();
      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: SESSION_KEY,
        runId,
        model: "mock-2",
      });

      expect(getAgentRunContext(runId)).toMatchObject({
        activeProvider: "openai",
        activeModel: "mock-2",
      });
      clearAgentRunContext(runId);
    });
  });

  it("does not create a context for a run that has none", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeUsableStore(agentDir);
      const runId = "run:active-model-unregistered";
      mockSingleSuccessfulAttempt();

      await runAutoPinnedOpenAiTurn({ agentDir, workspaceDir, sessionKey: SESSION_KEY, runId });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(getAgentRunContext(runId)).toBeUndefined();
    });
  });
});
